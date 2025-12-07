// src/utils/orders.js
import { fetchUSDTBalance } from "../../fetchBalance.js";
import fetch from "node-fetch";
import crypto from "crypto";
import dotenv from "dotenv";
dotenv.config();

import tradeStore from "./tradeStore.js"; // <-- in-memory store (same folder)

const BASE_URL = process.env.BINANCE_API || "https://fapi.binance.com";
const API_KEY = process.env.API_KEY || "";
const API_SECRET = process.env.API_SECRET || "";
const DRY_RUN = (process.env.DRY_RUN || "true").toLowerCase() === "true";
const MONITOR = (process.env.MONITOR || "true").toLowerCase() === "true";

const TRADE_AMOUNT = parseFloat(process.env.TRADE_AMOUNT || "0");
const ORDER_LEVERAGE = parseInt(process.env.ORDER_LEVERAGE || "10", 10);
const MAX_ORDERS_PER_RUN = parseInt(process.env.MAX_ORDERS_PER_RUN || "1", 10);
const ORDER_DELAY_MS = parseInt(process.env.ORDER_DELAY_MS || "200", 10);
const MIN_ORDER_VALUE = parseFloat(process.env.MIN_ORDER_VALUE || "6");
const AMOUNT_PERCENT = parseFloat(process.env.AMOUNT_PERCENT || "90");

const PARTIAL_PERCENT = parseFloat(process.env.PARTIAL_PERCENT || "50");
const TP_PERCENT = parseFloat(process.env.TP_PERCENT || "20");
const FIRST_TP = parseFloat(process.env.FIRST_TP || "10");
const SL_PERCENT_RAW = process.env.SL_PERCENT || "50%";

const TP_SL_DELAY_MS = parseInt(process.env.TP_SL_DELAY_MS || "600", 10);

const VERBOSE = (process.env.VERBOSE || "false").toLowerCase() === "true";

// ----------------- utils -----------------
function parsePercentRaw(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  return s.endsWith("%") ? parseFloat(s.slice(0, -1)) : parseFloat(s);
}
const SL_PERCENT = Math.max(0, parsePercentRaw(SL_PERCENT_RAW));

function signQuery(obj) {
  const params = new URLSearchParams();
  Object.entries(obj || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) params.append(k, String(v));
  });
  const qs = params.toString();
  const sig = crypto.createHmac("sha256", API_SECRET).update(qs).digest("hex");
  return `${qs}&signature=${sig}`;
}

async function signedRequest(method, path, params = {}) {
  if (!API_KEY || !API_SECRET) throw new Error("API_KEY / API_SECRET not set");
  const p = { ...params, timestamp: Date.now() };
  const signed = signQuery(p);
  const url = `${BASE_URL}${path}?${signed}`;
  const headers = { "X-MBX-APIKEY": API_KEY };

  if (VERBOSE) console.log("DEBUG URL:", url);
  const res = await fetch(url, { method, headers });
  const txt = await res.text();
  if (VERBOSE) console.log("DEBUG RESPONSE:", txt);

  try {
    const json = JSON.parse(txt);
    if (json.code && json.msg) throw new Error(`${json.code} ${json.msg}`);
    return json;
  } catch {
    throw new Error("Binance bad response: " + txt);
  }
}
async function setMarginMode(symbol, mode = "ISOLATED") {
  // mode can be "ISOLATED" or "CROSSED"
  if (DRY_RUN) {
     console.log(`[DRY_RUN] would open ${side.toUpperCase()} ${pair} qty=${qty} leverage=${lev} isolated`);
    return { fake: true };
  }
  return signedRequest("POST", "/marginType", { symbol, marginType: mode });
}

// ----------------- precision helpers -----------------
function decimalsFromStep(step) {
  if (!step) return 0;
  const s = step.toString();
  return s.includes(".") ? (s.split(".")[1] || "").length : 0;
}
function roundToTick(value, tickSize) {
  if (!tickSize) return value;
  const decimals = decimalsFromStep(tickSize);
  return Number((Math.floor(value / tickSize) * tickSize).toFixed(decimals));
}
function roundToStep(value, stepSize) {
  if (!stepSize) return value;
  const decimals = decimalsFromStep(stepSize);
  return Number((Math.floor(value / stepSize) * stepSize).toFixed(decimals));
}
function fmtNumber(v) {
  if (v == null || isNaN(v)) return "-";
  const n = Number(v);
  if (n === 0) return "0";
  if (Math.abs(n) >= 1) return n.toFixed(4).replace(/\.?0+$/, "");
  if (Math.abs(n) >= 0.0001) return n.toFixed(6).replace(/\.?0+$/, "");
  return n.toPrecision(8);
}
function calcQuantity(amountUSDT, price, leverage, stepSize, minNotional) {
  let positionValue = amountUSDT * leverage;
  let qty = positionValue / price;
  qty = roundToStep(qty, stepSize);
  if (qty * price < minNotional) qty = roundToStep(minNotional / price, stepSize);
  return qty;
}

// ----------------- order wrappers -----------------
async function placeOrderRawBinance(params) {
  if (DRY_RUN) {
    return { dry_run: true, params, fake: { orderId: "DRY-" + Date.now(), executed_price: params.price || 0 } };
  }
  return signedRequest("POST", "/order", params);
}
async function setLeverage(symbol, leverage) {
  if (DRY_RUN) { console.log("DRY - set leverage", symbol, leverage); return { fake: true }; }
  return signedRequest("POST", "/leverage", { symbol, leverage });
}
async function placeTakeProfit({ symbol, side, stopPrice, quantity }) {
  const params = { symbol, side, type: "TAKE_PROFIT_MARKET", stopPrice, quantity, reduceOnly: true };
  return placeOrderRawBinance(params);
}
async function placeStopLoss({ symbol, side, stopPrice }) {
  const params = { symbol, side, type: "STOP_MARKET", stopPrice, closePosition: true };
  return placeOrderRawBinance(params);
}
async function placeMarketOpen({ symbol, side, quantity }) {
  const params = { symbol, side, type: "MARKET", quantity };
  return placeOrderRawBinance(params);
}

// ----------------- attach bracket orders -----------------
async function attachBracketOrders({ pair, side, qty, candleOpen, lastPct, stepSize, tickSize }) {
  const exitSide = side === "buy" ? "SELL" : "BUY";

  // TP prices
  const entryPrice = candleOpen * (1 + lastPct / 100); // ya jo market me actual executed price ho
  const firstTpPrice = roundToTick(
    side === "buy" ? entryPrice * (1 + FIRST_TP / 100) : entryPrice * (1 - FIRST_TP / 100),
    tickSize
  );
  const finalTpPrice = roundToTick(
    side === "buy" ? entryPrice * (1 + TP_PERCENT / 100) : entryPrice * (1 - TP_PERCENT / 100),
    tickSize
  );

  // TP qty split
  let partialQty = roundToStep(qty * (PARTIAL_PERCENT / 100), stepSize);
  if (partialQty < stepSize) partialQty = 0;
  let finalQty = roundToStep(qty - partialQty, stepSize);
  if (finalQty <= 0 && partialQty > 0) { finalQty = partialQty; partialQty = 0; }

  // SL calc
  const slMovePct = Math.abs(lastPct) * (1 + SL_PERCENT / 100); // always add SL buffer
  const slPrice = roundToTick(
    side === "buy"
      ? candleOpen * (1 - slMovePct / 100) // buy -> SL below entry
      : candleOpen * (1 + slMovePct / 100), // sell -> SL above entry
    tickSize
  );

  const results = { tps: [], sl: null };

  if (TP_SL_DELAY_MS > 0) await new Promise(r => setTimeout(r, TP_SL_DELAY_MS));

  if (partialQty > 0) {
    try {
      const r1 = await placeTakeProfit({ symbol: pair, side: exitSide, stopPrice: firstTpPrice, quantity: partialQty });
      results.tps.push({ kind: "TP1", price: firstTpPrice, quantity: partialQty, res: r1 });
    } catch (e) { console.error("TP1 fail:", e.message); }
  }
  if (finalQty > 0) {
    try {
      const r2 = await placeTakeProfit({ symbol: pair, side: exitSide, stopPrice: finalTpPrice, quantity: finalQty });
      results.tps.push({ kind: "TP2", price: finalTpPrice, quantity: finalQty, res: r2 });
    } catch (e) { console.error("TP2 fail:", e.message); }
  }
  try {
    const rsl = await placeStopLoss({ symbol: pair, side: exitSide, stopPrice: slPrice });
    results.sl = { price: slPrice, res: rsl };
  } catch (e) { console.error("SL fail:", e.message); }

  return results;
}

// ----------------- main: placeMarketOrder -----------------
export async function placeMarketOrder({
  pair, side = "buy", tradeAmount = null, leverage = null,
  candleOpen = null, candlePct = null,
  stepSize = 1, tickSize = 0.00001, minNotional = MIN_ORDER_VALUE
} = {}) {
  if (candleOpen == null || candlePct == null) throw new Error("candleOpen and candlePct are required");

  const lev = leverage ?? ORDER_LEVERAGE;
  let amountUSDT = tradeAmount && tradeAmount > 0 ? tradeAmount : (TRADE_AMOUNT > 0 ? TRADE_AMOUNT : null);
  if (amountUSDT == null) amountUSDT = DRY_RUN ? 10 : null;
  if (!amountUSDT) throw new Error("No trade amount provided");

  const qty = calcQuantity(amountUSDT, candleOpen, lev, stepSize, minNotional);
  if (!qty || qty <= 0) throw new Error("calculated qty is 0");

  // debug
  console.log(`💰 Attempting trade: pair=${pair} side=${side} amountUSDT=${amountUSDT} leverage=${lev} qty=${qty} price=${candleOpen}`);

  try { 
    const marginRes = await setMarginMode(pair, "ISOLATED"); 
    if (!DRY_RUN) console.log(`Margin mode set: ${JSON.stringify(marginRes)}`);
    
    const levRes = await setLeverage(pair, lev); 
    if (!DRY_RUN) console.log(`Leverage set: ${JSON.stringify(levRes)}`);
  } catch (e) { 
    console.warn("Margin/Leverage setup warning:", e.message); 
  }


  const opened = await placeMarketOpen({ symbol: pair, side: side.toUpperCase(), quantity: qty });
  let execPrice = candleOpen * (1 + candlePct / 100);


  const brackets = await attachBracketOrders({ pair, side, qty, candleOpen, lastPct: candlePct, stepSize, tickSize });

  // prepare in-memory trade record (for monitor)
  const tradeRecord = {
    id: opened?.orderId || opened?.fake?.orderId || "DRY-" + Date.now(),
    pair,
    side,
    qty,
    entryPrice: execPrice,
    leverage: lev,
    tps: brackets.tps.map(t => ({ price: t.price, quantity: t.quantity, orderId: t.res?.orderId || t.res?.orderId })),
    sl: brackets.sl ? { price: brackets.sl.price, orderId: brackets.sl.res?.orderId || brackets.sl.res?.orderId } : null,
    candleOpen,
    candlePct,
    createdAt: Date.now(),
    status: "open"
  };

  // add to in-memory store only if monitoring enabled
  if (MONITOR) {
    try {
      tradeStore.addTrade(tradeRecord);
      console.log(`MONITOR: added trade ${tradeRecord.id} -> ${tradeRecord.pair}`);
    } catch (e) {
      console.warn("MONITOR: failed to add trade to memory:", e && e.message ? e.message : e);
    }
  }

  console.log(
    `✔ ${side.toUpperCase()} ${pair} @ ${fmtNumber(execPrice)} qty=${qty} | ` +
    `${brackets.tps.map(t => `${t.kind}=${fmtNumber(t.price)}@${t.quantity}`).join(" ")} | ` +
    (brackets.sl ? `SL=${fmtNumber(brackets.sl.price)}` : "SL=?")
  );

  return { opened, brackets, tradeRecord };
}

// ----------------- executeSignals -----------------
export async function executeSignals(signals = [], { verbose = false } = {}) {
  if (!Array.isArray(signals) || signals.length === 0) return { placed: 0, results: [] };
  const slots = MAX_ORDERS_PER_RUN > 0 ? MAX_ORDERS_PER_RUN : signals.length;
  let perSignalAmount;

  if (TRADE_AMOUNT > 0) {
    // fixed mode
    perSignalAmount = TRADE_AMOUNT;
  } else {
    // balance-based mode
    let avail = DRY_RUN ? 10 * slots : 0;
    if (!DRY_RUN) {
      try {
        avail = await fetchUSDTBalance();
      } catch (e) {
        console.warn("⚠️ Balance fetch failed:", e.message);
        avail = 0;
      }
    }
    perSignalAmount = parseFloat(((avail * (AMOUNT_PERCENT / 100)) / slots).toFixed(2));
    if (perSignalAmount <= 0) throw new Error("No balance available for trading");
  }

  const toPlace = signals.slice(0, slots);
  const results = [];
  for (const s of toPlace) {
    try {
      console.log(`- ${s.pair} | price=${s.currentPrice} | volRatio=${s.volRatio} | lastPct=${s.lastPct} | tickSize=${s.tickSize} | stepSize=${s.stepSize}`);
      const res = await placeMarketOrder({
        pair: s.pair, side: s.side,
        tradeAmount: TRADE_AMOUNT > 0 ? TRADE_AMOUNT : perSignalAmount,
        leverage: s.leverage || ORDER_LEVERAGE,
        candleOpen: s.candleOpen, candlePct: s.candlePct,
        stepSize: s.stepSize || 1, tickSize: s.tickSize || 0.00001,
        minNotional: s.minNotional || MIN_ORDER_VALUE
      });
      results.push({ ok: true, pair: s.pair, res });
    } catch (err) {
      results.push({ ok: false, pair: s.pair, error: err.message });
      console.log(`✖ ${s.pair} -> ${err.message}`);
    }
    await new Promise(r => setTimeout(r, ORDER_DELAY_MS));
  }
  return { placed: results.filter(r => r.ok).length, results };
}

export default { placeMarketOrder, executeSignals };
export { attachBracketOrders };
