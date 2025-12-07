// src/binance.js
import fetch from "node-fetch";
import dotenv from "dotenv";
import chalk from "chalk";
dotenv.config();
import { notify } from "./utils/notifier-telegram.js";

import { executeSignals, attachBracketOrders } from "./utils/orders.js";
import { waitUntilNextTrade, getNextCandleClose, getNextAlignedClose } from "./utils/tradetime.js";

/* ===== config ===== */
export const CATEGORY = (process.env.CATEGORY || "").trim().toUpperCase();
export const SCHEDULE_INTERVAL = process.env.SCHEDULE_INTERVAL || "1d"; // <--- NEW
export const TIMEFRAME = process.env.TIMEFRAME || "5m";
const LIMIT = parseInt(process.env.LIMIT || "5", 10);
const VOLUME_LIMIT = parseInt(process.env.VOLUME_LIMIT || "11", 10);
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || "50", 10);

const MIN_VOL_R = parseFloat(process.env.MIN_VOL_R ?? "2");
const MAX_VOL_R = parseFloat(process.env.MAX_VOL_R ?? "3");

// interpret MIN_PTC/MAX_PTC as positive percent bounds (user friendly)
const MIN_PTC = Math.abs(parseFloat(process.env.MIN_PTC ?? "0"));
const MAX_PTC = Math.abs(parseFloat(process.env.MAX_PTC ?? "100"));
const SPIKE_RATIO_ABOVE = parseFloat(process.env.SPIKE_RATIO_ABOVE ?? "0");

const TRADE_BEFORE = parseInt(process.env.TRADE_BEFORE || "0", 10); // minutes
const TRADE_TYPE = (process.env.TRADE_TYPE || "both").toLowerCase(); // long | short | both
const MAX_ORDERS_PER_RUN = parseInt(process.env.MAX_ORDERS_PER_RUN || "5", 10);

const DRY_RUN = (process.env.DRY_RUN || "false").toLowerCase() === "true";

const BASE_REST = process.env.BINANCE_API || "https://fapi.binance.com/fapi/v1";

/* ===== runtime caches ===== */
export const klinesStore = new Map();
export const detailsMap = new Map();
export let prioritizedSymbols = [];

/* ===== main ===== */
export async function startBot({ verbose = false } = {}) {
  console.log(chalk.green(`Scanning only CATEGORY=${CATEGORY || "ALL"}`));
  console.log(chalk.green(`\nStarting bot — TF=${TIMEFRAME} | TRADE_BEFORE=${TRADE_BEFORE}m | TRADE_TYPE=${TRADE_TYPE} | DRY_RUN=${DRY_RUN}\n`));

  // initial preload
  await initSymbolsAndKlines({ verbose });

  // single-run mode
  if (!TRADE_BEFORE || TRADE_BEFORE === 0) {
    console.log("⚡ TRADE_BEFORE=0 -> single run mode (runs once, keeps process alive)");
    await doScanAndTrade({ verbose });
    // keep process alive so you can inspect logs
    setInterval(() => {}, 1 << 30);
    return;
  }

  // continuous mode: wake at (candle_close - TRADE_BEFORE)
    // continuous mode: wake at (SCHEDULE_INTERVAL close - TRADE_BEFORE)
  let lastScheduleCloseTime = 0;
  while (true) {
    // wait until next scheduled trade time (scheduleInterval = SCHEDULE_INTERVAL)
    await waitUntilNextTrade(SCHEDULE_INTERVAL, `${TRADE_BEFORE}m`);

    // get the schedule-aligned close time (ms)
    const currentScheduleClose = getNextAlignedClose(SCHEDULE_INTERVAL).getTime();

    // avoid running twice for the same schedule tick
    if (lastScheduleCloseTime !== currentScheduleClose) {
      console.log(chalk.cyan(`\n🔔 Trade window hit for schedule close ${new Date(currentScheduleClose).toLocaleString()} (schedule=${SCHEDULE_INTERVAL})`));
      await refreshKlinesForPrioritized({ verbose });
      await doScanAndTrade({ verbose });
      lastScheduleCloseTime = currentScheduleClose;
    }

    // small sleep to avoid busy-looping
    await new Promise(r => setTimeout(r, 1000));
  }
}

/* ===== core flow ===== */
async function doScanAndTrade({ verbose = false } = {}) {
  const all = await scanCandidates({ verbose });

  // 1) Volume filter (candidate pool)
  const volFiltered = all.filter(c => {
  // basic volume ratio filter
  const passVolRatio = c.volRatio >= MIN_VOL_R && c.volRatio <= MAX_VOL_R;

  // ensure latest candle has the highest volume in last VOLUME_LIMIT candles
  const klines = klinesStore.get(c.binanceSymbol) || [];
  const vols = klines.slice(-VOLUME_LIMIT).map(k => +k[5]);
  const lastVol = vols[vols.length - 1];
  const maxVol = Math.max(...vols);

  const passPeakVol = lastVol === maxVol;

  return passVolRatio && passPeakVol;
});
  console.log(`✅ Found ${volFiltered.length} candidates (volume filter: volRatio between ${MIN_VOL_R} and ${MAX_VOL_R})`);
    if (verbose) {
    volFiltered.forEach(c => {
      const closeDate = getCloseDateIST(c);
      console.log(
        ` - ${c.binanceSymbol} | price=${fmtNumber(c.currentPrice)} | volRatio=${c.volRatio.toFixed(2)} | ALMP=${c.almp.toFixed(2)}% | lastPct=${c.lastPct.toFixed(2)} | close = ${closeDate}`
      );
    });
  }

  // 2) PCT filter depending on TRADE_TYPE (reversed mapping per your spec)
  let pctFiltered = [];

  if (TRADE_TYPE === "long") {
    // LONG → only positive changes
    pctFiltered = volFiltered.filter(c =>
      c.lastPct > 0 &&
      c.lastPct >= MIN_PTC &&
      c.lastPct <= MAX_PTC
    );
    // biggest positive first
    pctFiltered.sort((a, b) => b.lastPct - a.lastPct);

  } else if (TRADE_TYPE === "short") {
    // SHORT → only negative changes
    pctFiltered = volFiltered.filter(c =>
      c.lastPct < 0 &&
      Math.abs(c.lastPct) >= MIN_PTC &&
      Math.abs(c.lastPct) <= MAX_PTC
    );
    // strongest negative first
    pctFiltered.sort((a, b) => a.lastPct - b.lastPct);

  } else {
    // BOTH → accept both positive & negative changes
    pctFiltered = volFiltered.filter(c =>
      Math.abs(c.lastPct) >= MIN_PTC &&
      Math.abs(c.lastPct) <= MAX_PTC
    );
    pctFiltered.sort((a, b) => Math.abs(b.lastPct) - Math.abs(a.lastPct));
  }

    // --- apply SPIKE_RATIO_ABOVE filter ---
    let finalFiltered = pctFiltered;
    if (SPIKE_RATIO_ABOVE > 0) {
      finalFiltered = pctFiltered.filter(c => {
        const almp_R = Math.abs(c.almp / c.lastPct); // almp/change ratio
        c.almp_R = almp_R; // add for logging
        return almp_R >= SPIKE_RATIO_ABOVE;
      });
    }

  console.log(chalk.magentaBright(`TRADE_TYPE=${TRADE_TYPE.toUpperCase()} | MIN_PTC=${MIN_PTC} | MAX_PTC=${MAX_PTC}`));

  if (pctFiltered.length > 0) {
    console.log(chalk.yellowBright(`\n🎯 Final ${pctFiltered.length} candidates after PCT filter:`));
    pctFiltered.forEach(c => {
      const pctColored = c.lastPct < 0
        ? chalk.red(c.lastPct.toFixed(2) + "%")
        : chalk.green(c.lastPct.toFixed(2) + "%");
      const almpRStr = c.almp_R != null ? ` | almp_R=${c.almp_R.toFixed(2)}` : "";
      console.log(`- ${chalk.cyanBright(c.binanceSymbol)} | price=${fmtNumber(c.currentPrice)} | volRatio=${c.volRatio.toFixed(2)} | lastPct=${pctColored}${almpRStr}`);
    });
  } else {
    console.log(chalk.redBright("\n⚠️ No candidates after PCT filter"));
  }

    // ------------------------
  // Notify Telegram about the final candidates (even if no signals get built)
  // ------------------------
  try {
    const MAX_NOTIF = 10; // limit to avoid very long messages
    const candidatesToNotify = (finalFiltered && finalFiltered.length ? finalFiltered : pctFiltered).slice(0, MAX_NOTIF);

    const notifyPayload = candidatesToNotify.map(c => {
      const kl = klinesStore.get(c.binanceSymbol) || [];
      const k0 = kl[kl.length - 1] || [];

      return {
        symbol: c.pair,
        openTime: k0[0] || Date.now(),
        open: k0[1] ? Number(k0[1]) : (c.candleOpen || null),
        high: k0[2] ? Number(k0[2]) : null,
        low: k0[3] ? Number(k0[3]) : null,
        close: k0[4] ? Number(k0[4]) : (c.currentPrice || null),
        changePercent: Number(c.lastPct ?? 0),
        spikeRatio: Number(c.almp_R ?? c.almp ?? 0),
        category: c.category || "N/A",
        reason: "Final candidate after PCT filter"
      };
    });

    if (notifyPayload.length > 0) {
      console.log(chalk.green(`🔔 Sending Telegram notification for ${notifyPayload.length} final candidate(s)`));
      await notify(notifyPayload); // notify is imported at top
    }
  } catch (err) {
    console.warn("Telegram notify failed (pre-signal):", err?.message ?? err);
  }


  // 3) Build signals from these final candidates
  const signals = buildSignalsFromCandidates(pctFiltered).slice(0, MAX_ORDERS_PER_RUN);
  if (signals.length === 0) {
    console.log("[run] no signals built from candidates");
    return { placed: 0, reason: "no_signals_built" };
  }

  // Debug: show payload
  console.log(chalk.blueBright(`\n📦 Signals payload (${signals.length}):`));
  signals.forEach(s => {
  const pctColored = s.lastPct < 0
    ? chalk.red(s.lastPct.toFixed(2) + "%")
    : chalk.green(s.lastPct.toFixed(2) + "%");
  console.log(` - ${s.pair} | side=${s.side.toUpperCase()} | price=${fmtNumber(s.currentPrice)} | ALMP=${s.almp.toFixed(2)}% | lastPct=${pctColored} | volRatio=${s.volRatio.toFixed(2)}`);
});


  // 4) Filter out symbols with open positions
  const filteredSignals = [];
  for (const sig of signals) {
    const openPos = await fetchOpenPosition(sig.pair);
    if (openPos) {
      console.log(`⚠️ Skipping ${sig.pair} — already has open position.`);
      continue;
    }
    filteredSignals.push(sig);
  }

  if (!filteredSignals.length) {
    console.log("[run] no signals to execute after open position check");
    return { placed: 0, reason: "no_signals_after_position_check" };
  }

  // 5) Execute or dry-run
  if (DRY_RUN) {
  console.log(chalk.yellowBright("\nDRY_RUN=true — skipping order execution. Preview TP/SL:"));

  for (const sig of signals) {
    try {
      const qty = sig.tradeAmount || 10; // fallback DRY_RUN amount
      const brackets = await attachBracketOrders({
        pair: sig.pair,
        side: sig.side,
        qty,
        candleOpen: sig.candleOpen,
        lastPct: sig.candlePct,
        stepSize: sig.stepSize || 1,
        tickSize: sig.tickSize || 0.00001
      });

      const tpStr = brackets.tps.map(t => `${t.kind}=${fmtNumber(t.price)}@${t.quantity}`).join(" ");
      const slStr = brackets.sl ? fmtNumber(brackets.sl.price) : "?";

      console.log(`- ${sig.pair} | side=${sig.side.toUpperCase()} | price=${fmtNumber(sig.currentPrice)} | lastPct=${sig.lastPct.toFixed(2)}% | volRatio=${sig.volRatio.toFixed(2)} | ${tpStr} | SL=${slStr}`);
    } catch (e) {
      console.log(`- ${sig.pair} | ERROR generating TP/SL preview: ${e.message}`);
    }
  }

  return { placed: 0, reason: "dry_run_preview" };
}

  return await executeSignals(filteredSignals, { verbose });
}

/* ===== http helpers ===== */
import crypto from "crypto";

async function fetchOpenPosition(symbol) {
  if (!process.env.API_KEY || !process.env.API_SECRET) return null;

  const base = process.env.BINANCE_BAL || "https://fapi.binance.com";
  const timestamp = Date.now();
  const qs = new URLSearchParams({ timestamp }).toString();
  const signature = crypto.createHmac("sha256", process.env.API_SECRET)
                          .update(qs)
                          .digest("hex");

  const url = `${base}/fapi/v2/positionRisk?${qs}&signature=${signature}`;
  const res = await fetch(url, {
    headers: { "X-MBX-APIKEY": process.env.API_KEY }
  });
  const data = await res.json();
  if (!Array.isArray(data)) return null;

  const pos = data.find(p => p.symbol === symbol);
  if (!pos) return null;

  return Number(pos.positionAmt) !== 0 ? pos : null; // return pos only if open
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${res.statusText} - ${url} ${txt ? `| ${txt}` : ""}`);
  }
  return res.json();
}

async function fetch24hTickers() {
  try {
    const url = `${BASE_REST}/ticker/24hr`;
    return await fetchJson(url);
  } catch (e) {
    console.warn("[init] failed to fetch 24h tickers:", e?.message);
    return [];
  }
}

function getCloseDateIST(c) {
  const klines = klinesStore.get(c.binanceSymbol);
  if (!klines) return "N/A";

  const k0 = klines[klines.length - 1]; // last candle
  const closeMs = Number(k0[6]);

  const ist = new Date(closeMs + 5.5 * 60 * 60 * 1000);

  const dd = String(ist.getUTCDate()).padStart(2, "0");
  const mm = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const yy = String(ist.getUTCFullYear()).slice(-2);

  return `${dd} | ${mm} | ${yy}`;
}


/* ===== util functions ===== */
function pctChange(open, close) {
  if (!open || open === 0) return 0;
  return ((close - open) / open) * 100;
}

function fmtNumber(v) {
  if (v == null || Number.isNaN(Number(v))) return "-";
  const n = Number(v);
  if (n === 0) return "0";
  if (Math.abs(n) >= 1) return n.toFixed(4).replace(/\.?0+$/, "");
  if (Math.abs(n) >= 0.0001) return n.toFixed(6).replace(/\.?0+$/, "");
  return n.toPrecision(8);
}

/* ===== binance rest helpers ===== */
export async function fetchAllInstrumentDetails() {
  const url = `${BASE_REST}/exchangeInfo`;
  const data = await fetchJson(url);
  const map = new Map();
  for (const s of data.symbols || []) {
    if (!s.symbol.endsWith("USDT") || s.status !== "TRADING" || s.contractType !== "PERPETUAL") continue;
    let stepSize = 1, tickSize = 0.00001, minNotional = 1;
    for (const f of s.filters || []) {
      if (f.filterType === "LOT_SIZE") stepSize = parseFloat(f.stepSize);
      if (f.filterType === "PRICE_FILTER") tickSize = parseFloat(f.tickSize);
      if (f.filterType === "MIN_NOTIONAL") minNotional = parseFloat(f.minNotional);
    }
    map.set(s.symbol, { symbol: s.symbol, stepSize, tickSize, minNotional });
  }
  return map;
}

export async function fetchKlinesForBinance(symbol, limit = Math.max(LIMIT, VOLUME_LIMIT) + 1, interval = TIMEFRAME) {
  const url = `${BASE_REST}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
  return fetchJson(url);
}

/* ===== init + preload ===== */
export async function initSymbolsAndKlines({ verbose = false } = {}) {
  console.log("[init] fetching perpetual USDT symbols and details...");
  const detailsFetched = await fetchAllInstrumentDetails();
  const symbols = Array.from(detailsFetched.keys());
  detailsMap.clear();
  for (const [k, v] of detailsFetched) detailsMap.set(k, v);
  console.log(`[init] got ${symbols.length} symbols`);

  const PRELOAD_COUNT = parseInt(process.env.PRELOAD_COUNT || "200", 10);
  let prioritized = symbols;

  try {
    const tickers = await fetch24hTickers();
    const volMap = new Map();
    for (const t of tickers || []) volMap.set(t.symbol, Number(t.quoteVolume || 0));
    prioritized = symbols
      .map(s => ({ symbol: s, vol: volMap.get(s) || 0 }))
      .sort((a, b) => b.vol - a.vol)
      .slice(0, PRELOAD_COUNT)
      .map(x => x.symbol);
  } catch {
    prioritized = symbols.slice(0, PRELOAD_COUNT);
  }

  prioritizedSymbols = prioritized;
  const required = Math.max(LIMIT, VOLUME_LIMIT) + 1;
  console.log(`[init] preloading ${prioritized.length} klines...`);

  for (let i = 0; i < prioritized.length; i += BATCH_SIZE) {
    const batch = prioritized.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (sym) => {
      try {
        const kl = await fetchKlinesForBinance(sym, required, TIMEFRAME);
        klinesStore.set(sym, kl || []);
      } catch (e) {
        klinesStore.set(sym, []);
      }
    }));
  }

  console.log("[init] preload complete ✅");
  return symbols;
}

/* ===== refresh helper used before each trade window ===== */
export async function refreshKlinesForPrioritized({ verbose = false } = {}) {
  if (!prioritizedSymbols || prioritizedSymbols.length === 0) return;
  const required = Math.max(LIMIT, VOLUME_LIMIT) + 1;
  if (verbose) console.log(`[refresh] fetching latest klines for ${prioritizedSymbols.length} symbols`);

  for (let i = 0; i < prioritizedSymbols.length; i += BATCH_SIZE) {
    const batch = prioritizedSymbols.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (sym) => {
      try {
        const kl = await fetchKlinesForBinance(sym, required, TIMEFRAME);
        klinesStore.set(sym, kl || []);
      } catch (err) {
        if (!klinesStore.has(sym)) klinesStore.set(sym, []);
      }
    }));
  }
}

/* ===== scan ===== */
export async function scanCandidates({ verbose = false } = {}) {
  const symbols = Array.from(klinesStore.keys());
  if (verbose) console.log(`[scan] total symbols: ${symbols.length}`);

  const results = [];
  for (const sym of symbols) {
    const klines = klinesStore.get(sym) || [];
    // need atleast 2 candles
    if (klines.length < 2) continue;

    // candle 0 & 1
    const k0 = klines[klines.length - 1]; // current
    const k1 = klines[klines.length - 2]; // previous

    const open0 = +k0[1];
    const close0 = +k0[4];
    const vol0 = +k0[5];
    const high0 = +k0[2];
    const low0  = +k0[3];

    let almp = 0;
    if (low0 > 0) {
      almp = ((high0 - low0) / low0) * 100;
    }

    // --- CATEGORY LOGIC USING 3D TIMEFRAME (IST-based) ---

    const closeTimeMs = Number(k0[6]);          // candle0 closing timestamp (ms)
    const istOffset = 5.5 * 60 * 60 * 1000;     // IST = UTC+5:30
    const istClose = new Date(closeTimeMs + istOffset);

    // Extract ONLY the date part in IST
    const year  = istClose.getUTCFullYear();
    const month = istClose.getUTCMonth();
    const date  = istClose.getUTCDate();

    // Make a clean date at 00:00 IST
    const istMidnight = new Date(Date.UTC(year, month, date));

    // Convert back to ms (IST midnight)
    const istMs = istMidnight.getTime();

    // 3-day bucket logic → 0,1,2 bucket
    const bucket = Math.floor((istMs / (1000 * 60 * 60 * 24)) % 3);

    // Map bucket → category
    let category = "C";
    if (bucket === 0) category = "A";
    else if (bucket === 1) category = "B";
    else category = "C";

    // ----- APPLY ENV CATEGORY FILTER -----
    if (CATEGORY && CATEGORY.length > 0) {
      if (category !== CATEGORY) continue;
    }

    const open1 = +k1[1];
    const close1 = +k1[4];
    const vol1 = +k1[5];

    if (vol1 === 0) continue;

    // new logic:
    const volRatio = vol0 / vol1;
    const lastPct = ((close0 - close1) / close1) * 100;

    const currentPrice = close0;
    const candleOpen = open0;
    const candlePct = lastPct;

    const details = detailsMap.get(sym) || {};

    results.push({
      pair: sym,
      binanceSymbol: sym,
      currentPrice,
      volRatio,
      lastPct,
      candleOpen,
      candlePct,
      almp, 
      category,                    
      stepSize: details.stepSize || 1,
      tickSize: details.tickSize || 0.00001,
      minNotional: details.minNotional || 1
    });
  }

      // ---- CATEGORY COUNT OUTPUT with IST Close Date ----
    function getCategoryCloseDate(category) {
      const item = results.find(x => x.category === category);
      if (!item) return "N/A";

      const klines = klinesStore.get(item.binanceSymbol);
      const k0 = klines[klines.length - 1];
      const closeMs = Number(k0[6]);

      const istOffset = 5.5 * 60 * 60 * 1000;
      const istDate = new Date(closeMs + istOffset);

      const dd = String(istDate.getUTCDate()).padStart(2, "0");
      const mm = String(istDate.getUTCMonth() + 1).padStart(2, "0");
      const yy = String(istDate.getUTCFullYear()).slice(-2);

      return `${dd} | ${mm} | ${yy}`;
    }

    const countA = results.filter(x => x.category === "A").length;
    const countB = results.filter(x => x.category === "B").length;
    const countC = results.filter(x => x.category === "C").length;

    console.log(`CATEGORY_A [Close : ${getCategoryCloseDate("A")}] = ${countA} coins`);
    console.log(`CATEGORY_B [Close : ${getCategoryCloseDate("B")}] = ${countB} coins`);
    console.log(`CATEGORY_C [Close : ${getCategoryCloseDate("C")}] = ${countC} coins`);

  return results;
}

/* ===== signals builder ===== */
function buildSignalsFromCandidates(candidates = []) {
  const signals = [];
  for (const c of candidates) {
    const lastPct = Number(c.lastPct);
    // Reversal logic mapping:
    // - negative lastPct => buy (dip)
    // - positive lastPct => sell (pump)
    let side = null;
    if (lastPct < 0) side = "buy";
    else if (lastPct > 0) side = "sell";
    else continue;

    // Respect TRADE_TYPE (long -> buys only, short -> sells only)
    if (TRADE_TYPE === "long" && side !== "buy") continue;
    if (TRADE_TYPE === "short" && side !== "sell") continue;

    signals.push({
      pair: c.pair,
      side,
      currentPrice: c.currentPrice,
      volRatio: c.volRatio,
      lastPct: c.lastPct,
      candleOpen: c.candleOpen,
      candlePct: c.candlePct,
      stepSize: c.stepSize,
      tickSize: c.tickSize,
      minNotional: c.minNotional,
      extra: { source: "binance_rest_scan", binanceSymbol: c.binanceSymbol }
    });
  }
  return signals;
}
