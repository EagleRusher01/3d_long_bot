//src/utils/monitor.js
import dotenv from "dotenv";
import crypto from "crypto";
import fetch from "node-fetch";
import tradeStore from "./tradeStore.js";
import chalk from "chalk";

dotenv.config();

/* ====== CONFIG ====== */
const BAL_BASE = process.env.BINANCE_BAL || "https://fapi.binance.com";
const API_KEY = process.env.API_KEY || "";
const API_SECRET = process.env.API_SECRET || "";
const DRY_RUN = (process.env.DRY_RUN || "true").toLowerCase() === "true";
const MONITOR = (process.env.MONITOR || "true").toLowerCase() === "true";
const SHIFT_TIME = parseInt(process.env.SHIFT_TIME || "0", 10); // #candles to wait before first check
const TIMEFRAME = process.env.TIMEFRAME || "8h";
const DEFAULT_INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS || 60_000);
const REQUEST_TIMEOUT_MS = Number(process.env.BALANCE_REQUEST_TIMEOUT_MS || 10_000);
const VERBOSE = (process.env.MONITOR_VERBOSE || "false").toLowerCase() === "true";

/* ====== UTILS ====== */
function parseTimeframeToMs(tf = "8h") {
  const s = String(tf).trim().toLowerCase();
  if (s.endsWith("m")) return parseInt(s.slice(0, -1), 10) * 60_000;
  if (s.endsWith("h")) return parseInt(s.slice(0, -1), 10) * 60 * 60_000;
  if (s.endsWith("d")) return parseInt(s.slice(0, -1), 10) * 24 * 60 * 60_000;
  return parseInt(s, 10) * 60_000;
}
const CANDLE_MS = parseTimeframeToMs(TIMEFRAME);
function fmt(n) { return n == null ? "-" : Number(n).toFixed(4); }
function logDebug(...args) { if (VERBOSE) console.debug("[monitor:debug]", ...args); }

function signQueryString(params = {}) {
  const pObj = { ...(params || {}), timestamp: Date.now() };
  const p = new URLSearchParams();
  Object.entries(pObj).forEach(([k, v]) => p.append(k, String(v)));
  const qs = p.toString();
  const sig = crypto.createHmac("sha256", API_SECRET).update(qs).digest("hex");
  return { qs, sig };
}

/* ====== HTTP / SIGNED REQUEST HELPERS ====== */
async function fetchWithTimeout(url, opts = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (DRY_RUN) return null;
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const txt = await res.text();
    clearTimeout(id);
    try { return JSON.parse(txt); } catch { return { raw: txt } }
  } catch (err) {
    clearTimeout(id);
    throw err;
  }
}

async function signedBalanceRequest(method, path, params = {}) {
  if (DRY_RUN) return null;
  if (!API_KEY || !API_SECRET) throw new Error("API_KEY / API_SECRET not set");

  const pObj = { ...(params || {}), timestamp: Date.now() };
  const p = new URLSearchParams();
  Object.entries(pObj).forEach(([k, v]) => p.append(k, String(v)));
  const qsNoSig = p.toString();
  const signature = crypto.createHmac("sha256", API_SECRET).update(qsNoSig).digest("hex");
  const url = `${BAL_BASE}${path}?${qsNoSig}&signature=${signature}`;
  const headers = { "X-MBX-APIKEY": API_KEY, "Content-Type": "application/json" };
  try {
    return await fetchWithTimeout(url, { method, headers }, REQUEST_TIMEOUT_MS);
  } catch (err) {
    console.warn("signedBalanceRequest error:", err && err.message ? err.message : err);
    throw err;
  }
}

/* ====== MARKET DATA HELPERS ====== */
async function fetchMarkPrice(symbol) {
  if (DRY_RUN) return null;
  try {
    const url = `${BAL_BASE}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`;
    const res = await fetchWithTimeout(url, { method: "GET" }, REQUEST_TIMEOUT_MS);
    if (!res) return null;
    return Number(res.markPrice || res.lastPrice || 0) || null;
  } catch (e) {
    console.warn("fetchMarkPrice failed:", e && e.message ? e.message : e);
    return null;
  }
}

/* ====== POSITION HELPERS ====== */
async function fetchPositionForSymbol(symbol) {
  if (DRY_RUN) return null;
  try {
    const data = await signedBalanceRequest("GET", "/fapi/v2/positionRisk", {});
    if (!Array.isArray(data)) {
      logDebug("fetchPositionForSymbol: unexpected positionRisk response:", data);
      return null;
    }
    const sym = String(symbol).toUpperCase();
    const pos = data.find(p => String(p.symbol).toUpperCase() === sym);
    if (!pos) return null;

    return {
      symbol: sym,
      positionAmt: Number(pos.positionAmt ?? 0),
      entryPrice: Number(pos.entryPrice ?? 0),
      unrealizedProfit: Number(pos.unRealizedProfit ?? pos.unrealizedProfit ?? 0),
      leverage: Number(pos.leverage ?? 1),
      positionInitialMargin: Number(pos.positionInitialMargin ?? 0),
      initialMargin: Number(pos.initialMargin ?? 0),
      isolatedWallet: Number(pos.isolatedWallet ?? 0),
      notional: Number(pos.notional ?? 0),
      raw: pos
    };
  } catch (e) {
    logDebug("fetchPositionForSymbol error:", e && e.message ? e.message : e);
    return null;
  }
}

async function fetchPositionROI(symbol) {
  if (DRY_RUN) return { roi: null, reason: "DRY_RUN" };
  try {
    const pos = await fetchPositionForSymbol(symbol);
    if (!pos) return { roi: null, reason: "no_position" };

    const upnl = Number(pos.unrealizedProfit || 0);

    const baseCandidates = [
      { key: "positionInitialMargin", v: pos.positionInitialMargin },
      { key: "initialMargin", v: pos.initialMargin },
      { key: "isolatedWallet", v: pos.isolatedWallet },
      { key: "notional", v: pos.notional }
    ];
    const chosen = baseCandidates.find(x => Number(x.v) > 0);

    if (chosen) {
      const base = Number(chosen.v);
      const roi = base === 0 ? null : (upnl / base) * 100;
      return { roi, unrealizedProfit: upnl, base, baseKey: chosen.key, pos };
    }

    // fallback: manual calculation using mark price
    const entry = Number(pos.entryPrice || 0);
    let mark = Number(pos.raw?.markPrice || 0);
    if (!mark) mark = await fetchMarkPrice(pos.symbol) || 0;
    const qty = Math.abs(Number(pos.positionAmt || 0));
    const lev = Number(pos.leverage || 1);

    if (entry > 0 && mark > 0 && qty > 0) {
      const side = Number(pos.positionAmt) > 0 ? "LONG" : "SHORT";
      const pnl = side === "LONG" ? (mark - entry) * qty : (entry - mark) * qty;
      const margin = (entry * qty) / lev; // approximate
      const roi = margin === 0 ? null : (pnl / margin) * 100;
      return { roi, unrealizedProfit: pnl, base: margin, baseKey: "calc_margin", reason: "calculated_fallback", pos };
    }

    return { roi: null, unrealizedProfit: upnl, base: null, baseKey: null, reason: "no_valid_fields", pos };
  } catch (e) {
    console.warn("fetchPositionROI error:", e && e.message ? e.message : e);
    return { roi: null, error: String(e) };
  }
}

/* ====== ORDER PLACEMENT HELPERS (we do not cancel any existing orders) ====== */
async function placeMarketClose({ pair, side, quantity }) {
  if (DRY_RUN) return { dry: true };
  try {
    return await signedBalanceRequest("POST", "/fapi/v1/order", {
      symbol: pair,
      side: side.toUpperCase(),
      type: "MARKET",
      reduceOnly: true,
      quantity
    });
  } catch (e) {
    console.warn(`placeMarketClose failed for ${pair}:`, e && e.message ? e.message : e);
    return { raw: String(e) };
  }
}

async function placeStopMarket({ pair, side, stopPrice, quantity }) {
  if (DRY_RUN) return { dry: true };
  try {
    return await signedBalanceRequest("POST", "/fapi/v1/order", {
      symbol: pair,
      side: side.toUpperCase(),
      type: "STOP_MARKET",
      stopPrice,
      quantity,
      reduceOnly: true
    });
  } catch (e) {
    console.warn(`placeStopMarket failed for ${pair}:`, e && e.message ? e.message : e);
    return { raw: String(e) };
  }
}

/* ====== SCHEDULER / MONITOR CORE ====== */
const scheduled = new Map(); // trade.id -> { initialTimer, intervalId }
let monitorSweepInterval = null;

/** Schedule monitoring for a single trade. This monitor will not cancel exchange orders. */
function scheduleMonitorForTrade(trade, intervalMs = DEFAULT_INTERVAL_MS) {
  if (!MONITOR || !trade || !trade.id) return;
  if (scheduled.has(trade.id)) return; // already scheduled

  const entry = trade.createdAt || trade.entryTime || Date.now();
  const candleStart = Math.floor(entry / CANDLE_MS) * CANDLE_MS;
  const candleEnd = candleStart + CANDLE_MS;
  const targetShiftTime = candleEnd + (SHIFT_TIME * CANDLE_MS);

  const tDate = new Date(targetShiftTime);
  const dateStr = tDate.toLocaleDateString("en-IN", { day: "2-digit", month: "2-digit", year: "2-digit" });
  const timeStr = tDate.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false });
  console.log(chalk.greenBright(`Next action for ${trade.pair} → ${dateStr} ${timeStr}`));

  const doCheck = async (currentTrade) => {
    try {
      const fresh = tradeStore.getTrade(currentTrade.id) || currentTrade;
      if (!fresh) return { acted: false, reason: "not_in_store" };

      const roiInfo = await fetchPositionROI(fresh.pair);
      if (!roiInfo || roiInfo.roi == null) {
        console.warn(`Could not determine ROI for ${fresh.pair} → skipping.`);
        return { acted: false };
      }

      const pos = roiInfo.pos;

      // If the exchange shows no position, remove from memory and stop scheduling.
      if (pos && Number(pos.positionAmt) === 0) {
        console.log(`Position for ${fresh.pair} closed on exchange. Removing from memory (no orders will be cancelled).`);
        tradeStore.removeTrade(fresh.id);
        cleanupSchedule(fresh.id);
        return { acted: true, action: "removed_no_cancel" };
      }

      const roi = Number(roiInfo.roi);
      console.log(chalk.cyan(`[${new Date().toLocaleTimeString()}] ${fresh.pair} | ROI(API)=${roi.toFixed(4)}% | uPnL=${fmt(roiInfo.unrealizedProfit)}`));

      if (roi == null || roi <= 0) {
        // non-positive ROI -> close the position using a MARKET reduceOnly order
        console.log(chalk.red(`ROI non-positive — placing market close for ${fresh.pair}`));
        const closeSide = fresh.side === "buy" ? "SELL" : "BUY";
        const qtyToClose = Math.abs(Number(pos?.positionAmt || fresh.qty || 0));
        if (qtyToClose > 0) {
          await placeMarketClose({ pair: fresh.pair, side: closeSide, quantity: qtyToClose });
        } else {
          logDebug("No quantity to close for", fresh.pair);
        }

        // NOTE: intentionally do NOT cancel any existing exchange orders here.
        tradeStore.removeTrade(fresh.id);
        cleanupSchedule(fresh.id);
        return { acted: true, action: "closed_market_no_cancel" };
      }

      // Positive ROI -> place an additional STOP_MARKET (reduceOnly) at entry price.
      console.log(chalk.green(`ROI positive — placing SL (STOP_MARKET) at entry for ${fresh.pair}`));
      const entryPriceLive = pos?.entryPrice || fresh.entryPrice;
      const qtyToCover = Math.abs(Number(pos?.positionAmt || fresh.qty || 0));

      if (entryPriceLive && qtyToCover > 0) {
        const res = await placeStopMarket({
          pair: fresh.pair,
          side: fresh.side === "buy" ? "SELL" : "BUY",
          stopPrice: entryPriceLive,
          quantity: qtyToCover
        });
        console.log(chalk.green(`🛡 New SL placed @ ${entryPriceLive} (${fresh.pair})`));
        logDebug("placeStopMarket response:", res);
      } else {
        logDebug("Skipping SL placement (missing entryPrice or qty)", fresh.pair, entryPriceLive, qtyToCover);
      }

      console.log(chalk.blueBright(`${fresh.pair} monitoring complete — SL placed (if possible), removing from memory.`));
      // We remove from in-memory store so monitor doesn't operate on it again. Existing orders remain on the exchange.
      tradeStore.removeTrade(fresh.id);
      cleanupSchedule(fresh.id);
      return { acted: true, action: "sl_placed_no_cancel" };
    } catch (err) {
      console.error("doCheck error:", err && err.message ? err.message : err);
      return { acted: false };
    }
  };

  // schedule single-time check only at next action time
  const initialTimer = setTimeout(async () => {
    try {
      console.log(chalk.magentaBright(`⏱ Countdown finished — checking ${trade.pair} at scheduled time...`));
      await doCheck(trade);

      // cleanup immediately after single run
      cleanupSchedule(trade.id);
    } catch (e) {
      console.error("scheduleMonitorForTrade timer error:", e?.message || e);
      cleanupSchedule(trade.id);
    }
  }, Math.max(0, targetShiftTime - Date.now()));

  scheduled.set(trade.id, { initialTimer, intervalId: null });


  scheduled.set(trade.id, { initialTimer, intervalId: null });
}

function cleanupSchedule(tradeId) {
  if (!scheduled.has(tradeId)) return;
  const s = scheduled.get(tradeId);
  try { if (s.initialTimer) clearTimeout(s.initialTimer); } catch (e) {}
  try { if (s.intervalId) clearInterval(s.intervalId); } catch (e) {}
  scheduled.delete(tradeId);
}

/* ====== tradeStore events ====== */
console.log("Monitor (ROI-driven, NO-CANCEL mode) started... (using BAL_BASE:", BAL_BASE, ")");

tradeStore.on("trade_added", (trade) => {
  if (!MONITOR) return;
  console.log(`NEW TRADE ${trade.side?.toUpperCase()} ${trade.pair} @ ${trade.entryPrice} (id=${trade.id})`);
  try { scheduleMonitorForTrade(trade); } catch (e) { console.error("scheduleMonitorForTrade failed:", e && e.message ? e.message : e); }
});

tradeStore.on("trade_removed", (trade) => {
  console.log(`REMOVED ${trade.pair} (ID: ${trade.id})`);
  try { cleanupSchedule(trade.id); tradeStore.clearTimer?.(trade.id); } catch (e) {}
});

/* ====== Public API ====== */
export async function runMonitorOnce() {
  if (!MONITOR) { console.log("Monitor disabled (MONITOR=false)"); return; }
  const trades = tradeStore.getTrades();
  if (!trades || trades.length === 0) return;

  for (const t of trades) {
    try {
      const roiInfo = await fetchPositionROI(t.pair);
      if (!roiInfo || roiInfo.roi == null) continue;
      const pos = roiInfo.pos;

      if (pos && Number(pos.positionAmt) === 0) {
        console.log(`Position for ${t.pair} closed on exchange. Removing from memory (no orders will be cancelled).`);
        tradeStore.removeTrade(t.id);
        continue;
      }

      const roi = Number(roiInfo.roi);
      if (roi == null || roi <= 0) {
        console.log(`Closing ${t.pair} (ROI ${fmt(roi)}%) — placing market close (no cancellations).`);
        const closeSide = t.side === "buy" ? "SELL" : "BUY";
        const qtyToClose = Math.abs(Number(pos?.positionAmt || t.qty || 0));
        if (qtyToClose > 0) await placeMarketClose({ pair: t.pair, side: closeSide, quantity: qtyToClose });
        tradeStore.removeTrade(t.id);
      } else {
        console.log(`Shifting SL for ${t.pair} (ROI ${fmt(roi)}%) — placing SL at entry (no cancellations).`);
        const entryPriceLive = pos && pos.entryPrice > 0 ? pos.entryPrice : (t.entryPrice || null);
        const qtyToCover = Math.abs(Number(pos?.positionAmt || t.qty || 0));
        if (entryPriceLive && qtyToCover > 0) {
          await placeStopMarket({ pair: t.pair, side: t.side === "buy" ? "SELL" : "BUY", stopPrice: entryPriceLive, quantity: qtyToCover });
        }
        tradeStore.removeTrade(t.id);
      }
    } catch (e) {
      console.error("runMonitorOnce error:", e && e.message ? e.message : e);
    }
  }
}

export function startMonitor({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  if (!MONITOR) { console.log("Monitor disabled."); return; }
  console.log(`Starting monitor (NO-CANCEL mode). SHIFT_TIME=${SHIFT_TIME} candle(s). TIMEFRAME=${TIMEFRAME}`);

  const existing = tradeStore.getTrades();
  for (const t of existing) scheduleMonitorForTrade(t, intervalMs);

  if (!monitorSweepInterval) {
    monitorSweepInterval = setInterval(() => {
      try {
        const trs = tradeStore.getTrades();
        for (const t of trs) scheduleMonitorForTrade(t, intervalMs);
      } catch (e) { console.error("monitor sweep error", e && e.message ? e.message : e); }
    }, intervalMs);
  }
}

export function stopMonitor() {
  if (monitorSweepInterval) { clearInterval(monitorSweepInterval); monitorSweepInterval = null; }
  for (const id of Array.from(scheduled.keys())) cleanupSchedule(id);
  console.log("Monitor stopped and cleaned up.");
}
