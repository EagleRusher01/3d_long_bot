// src/utils/inspector.js
import fetch from "node-fetch";
import crypto from "crypto";
import dotenv from "dotenv";
import chalk from "chalk";

dotenv.config();

const BASE_URL = process.env.BINANCE_BAL || "https://fapi.binance.com";
const API_KEY = process.env.API_KEY;
const API_SECRET = process.env.API_SECRET;
const ENABLED = (process.env.INSPECTOR || "false").toLowerCase() === "true";
const INTERVAL = process.env.INTERVAL || "1m";

const intervalMs = INTERVAL.endsWith("m")
  ? parseInt(INTERVAL.slice(0, -1), 10) * 60_000
  : parseInt(INTERVAL, 10);

async function signedRequest(method, path, params = {}) {
  try {
    const timestamp = Date.now();
    const query = new URLSearchParams({ ...params, timestamp }).toString();
    const signature = crypto.createHmac("sha256", API_SECRET).update(query).digest("hex");
    const url = `${BASE_URL}${path}?${query}&signature=${signature}`;

    const res = await fetch(url, {
      method,
      headers: { "X-MBX-APIKEY": API_KEY },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
    return await res.json();
  } catch (err) {
    console.error(chalk.red("Signed request failed:"), err.message || err);
    return null;
  }
}

async function fetchActivePositions() {
  const positions = await signedRequest("GET", "/fapi/v2/positionRisk");
  if (!positions || !Array.isArray(positions)) return [];
  return positions.filter(p => parseFloat(p.positionAmt) !== 0);
}

async function fetchOpenOrders() {
  const orders = await signedRequest("GET", "/fapi/v1/openOrders");
  if (!orders || !Array.isArray(orders)) return [];
  return orders;
}

async function forceClosePosition(symbol, positionAmt) {
  const side = positionAmt > 0 ? "SELL" : "BUY";
  const qty = Math.abs(Number(positionAmt));
  if (qty <= 0) return;
  try {
    const res = await signedRequest("POST", "/fapi/v1/order", {
      symbol,
      side,
      type: "MARKET",
      reduceOnly: true,
      quantity: qty
    });
    console.log(chalk.red(`⚡ Forced close ${symbol} qty=${qty} side=${side}`), res?.orderId);
  } catch (err) {
    console.error(chalk.red(`Failed to force close ${symbol}:`), err.message || err);
  }
}

async function cancelOrphanTPOrders(activeSymbols, orders) {
  const tps = orders.filter(o => o.type === "TAKE_PROFIT_MARKET");
  for (const tp of tps) {
    if (!activeSymbols.has(tp.symbol)) {
      try {
        await signedRequest("DELETE", "/fapi/v1/order", { symbol: tp.symbol, orderId: tp.orderId });
        console.log(chalk.yellow(`🛑 Cancelled orphan TP order ${tp.symbol} orderId=${tp.orderId}`));
      } catch (err) {
        console.error(chalk.red(`Failed to cancel TP order ${tp.symbol}:`), err.message || err);
      }
    }
  }
}

async function inspectPositions() {
  const positions = await fetchActivePositions();
  const orders = await fetchOpenOrders();
  const activeSymbols = new Set(positions.map(p => p.symbol));

  for (const pos of positions) {
    const symbolOrders = orders.filter(o => o.symbol === pos.symbol);
    const hasSL = symbolOrders.some(o => o.type === "STOP_MARKET");
    if (!hasSL) {
      console.log(chalk.red(`❌ Position ${pos.symbol} has no STOP_MARKET order, forcing close...`));
      await forceClosePosition(pos.symbol, parseFloat(pos.positionAmt));
    }
  }

  await cancelOrphanTPOrders(activeSymbols, orders);
}

export async function startInspector() {
  if (!ENABLED) {
    console.log(chalk.gray("Inspector disabled via .env (INSPECTOR=false)"));
    return;
  }

  if (!API_KEY || !API_SECRET) {
    console.error(chalk.red("❌ INSPECTOR enabled but missing API keys; inspector will not start"));
    return;
  }

  console.log(chalk.green(`✔ Inspector active — running every ${INTERVAL} (synced +30s delay)`));

async function scheduleNextRun() {
  const now = new Date();
  const ms = now.getMinutes() * 60 * 1000 + now.getSeconds() * 1000 + now.getMilliseconds();

  // Find next aligned minute based on interval
  const intervalMinutes = intervalMs / 60_000;
  const nextMinuteMultiple = Math.ceil((now.getMinutes() + (now.getSeconds() >= 30 ? 1 : 0)) / intervalMinutes) * intervalMinutes;

  // Base next time at xx:nextMinuteMultiple:30
  const next = new Date(now);
  next.setSeconds(30, 0);
  next.setMinutes(nextMinuteMultiple);

  // if wrapped over 60 minutes, increment hour
  if (nextMinuteMultiple >= 60) {
    next.setHours(next.getHours() + 1);
    next.setMinutes(0);
  }

  const delay = next.getTime() - now.getTime();

  setTimeout(async () => {
    try {
      await inspectPositions();
    } catch (e) {
      console.error(chalk.red("Inspector tick error:"), e.message || e);
    }
    scheduleNextRun(); // reschedule again
  }, delay);
}

try {
  scheduleNextRun();
} catch (err) {
  console.error(chalk.red("Inspector error:"), err);
}

}
