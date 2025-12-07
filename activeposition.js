// ===============================
// 📘 activeposition.js
// Fetch all active Binance Futures positions + open orders (USDT-M)
// ===============================

import fetch from "node-fetch";
import crypto from "crypto";
import dotenv from "dotenv";
import chalk from "chalk";

dotenv.config();

/* ===== ENV SETUP ===== */
const BASE_URL = process.env.BINANCE_BAL || "https://fapi.binance.com";
const API_KEY = process.env.API_KEY;
const API_SECRET = process.env.API_SECRET;

if (!API_KEY || !API_SECRET) {
  console.error(chalk.red("❌ Missing Binance API keys in .env"));
  process.exit(1);
}

/* ===== SIGNED REQUEST FUNCTION ===== */
async function signedRequest(method, path, params = {}) {
  try {
    const timestamp = Date.now();
    const query = new URLSearchParams({ ...params, timestamp }).toString();
    const signature = crypto
      .createHmac("sha256", API_SECRET)
      .update(query)
      .digest("hex");

    const url = `${BASE_URL}${path}?${query}&signature=${signature}`;
    const res = await fetch(url, {
      method,
      headers: { "X-MBX-APIKEY": API_KEY },
    });

    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`HTTP ${res.status}: ${txt}`);
    }

    return await res.json();
  } catch (err) {
    console.error(chalk.red(`⚠️ Signed request failed: ${err.message}`));
    return null;
  }
}

/* ===== CALC PNL + ROI ===== */
function calcPnL(entryPrice, markPrice, positionAmt, leverage) {
  const side = positionAmt > 0 ? "LONG" : "SHORT";
  const absQty = Math.abs(positionAmt);

  const pnl =
    side === "LONG"
      ? (markPrice - entryPrice) * absQty
      : (entryPrice - markPrice) * absQty;

  const margin = (absQty * entryPrice) / leverage;
  const roi = (pnl / margin) * 100;

  return { pnl, roi, margin, side };
}

/* ===== FETCH ACTIVE POSITIONS ===== */
async function fetchActivePositions() {
  const data = await signedRequest("GET", "/fapi/v2/positionRisk");
  if (!data || !Array.isArray(data)) return [];

  return data.filter((p) => parseFloat(p.positionAmt) !== 0);
}

/* ===== FETCH OPEN ORDERS ===== */
async function fetchOpenOrders() {
  const data = await signedRequest("GET", "/fapi/v1/openOrders");
  if (!data || !Array.isArray(data)) return [];
  return data;
}

/* ===== DISPLAY ACTIVE POSITIONS ===== */
async function showActivePositions() {
  console.log(chalk.blue("\n💹 Fetching active Binance Futures positions...\n"));
  const positions = await fetchActivePositions();

  if (positions.length === 0) {
    console.log(chalk.yellow("No active futures positions found ✅"));
  } else {
    for (const pos of positions) {
      const entry = parseFloat(pos.entryPrice);
      const mark = parseFloat(pos.markPrice);
      const qty = parseFloat(pos.positionAmt);
      const lev = parseFloat(pos.leverage);
      const liq = parseFloat(pos.liquidationPrice);
      const { pnl, roi, margin, side } = calcPnL(entry, mark, qty, lev);

      console.log(chalk.green.bold(`\n#${pos.symbol}`), chalk.white(`(${side})`));
      console.log(chalk.cyan("────────────────────────────"));
      console.log(`📈 Entry Price     : ${entry}`);
      console.log(`💰 Mark Price      : ${mark}`);
      console.log(`⚖️  Leverage        : ${lev}x`);
      console.log(`💵 Margin (USDT)   : ${margin.toFixed(4)}`);
      console.log(`📊 Quantity (Qty)  : ${qty}`);
      console.log(`💥 Liq. Price      : ${liq}`);
      console.log(
        `💸 Unrealized PnL  : ${
          pnl >= 0 ? chalk.green("+" + pnl.toFixed(4)) : chalk.red(pnl.toFixed(4))
        } USDT`
      );
      console.log(
        `📈 ROI             : ${
          roi
            ? roi > 0
              ? chalk.green(roi.toFixed(2) + "%")
              : chalk.red(roi.toFixed(2) + "%")
            : "n/a"
        }`
      );
      console.log(chalk.cyan("────────────────────────────"));
    }
    console.log(chalk.blue(`\n✅ Total active positions: ${positions.length}\n`));
  }
}

/* ===== DISPLAY OPEN ORDERS ===== */
async function showOpenOrders() {
  console.log(chalk.magenta("\n📑 Fetching open Binance Futures orders...\n"));
  const orders = await fetchOpenOrders();

  if (orders.length === 0) {
    console.log(chalk.yellow("No open orders found ✅"));
    return;
  }

  for (const o of orders) {
    const side = o.side;
    const type = o.type;
    const status = o.status;
    const price = parseFloat(o.price);
    const qty = parseFloat(o.origQty);
    const symbol = o.symbol;
    const time = new Date(o.time).toLocaleString();

    console.log(chalk.yellow.bold(`\n#${symbol}`));
    console.log(chalk.cyan("────────────────────────────"));
    console.log(`📤 Side         : ${side}`);
    console.log(`📦 Type         : ${type}`);
    console.log(`💵 Price        : ${price}`);
    console.log(`📊 Quantity     : ${qty}`);
    console.log(`🕒 Time         : ${time}`);
    console.log(`📘 Status       : ${status}`);
    console.log(chalk.cyan("────────────────────────────"));
  }

  console.log(chalk.magenta(`\n✅ Total open orders: ${orders.length}\n`));
}

/* ===== MAIN RUNNER ===== */
async function main() {
  await showActivePositions();
  await showOpenOrders();
}

main();
