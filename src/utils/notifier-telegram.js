// src/utils/notifier-telegram.js
import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

const TELEGRAM_ENABLED = String(process.env.TELEGRAM_ENABLED || "false").toLowerCase() === "true";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

// ----------------------------
// IST Time Helper
// ----------------------------
function nowText() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().replace("T", " ").replace(/\.\d+Z$/, " IST");
}

// ----------------------------
// Telegram Sender
// ----------------------------
async function sendTelegramMessage(text, extra = {}) {
  if (!TELEGRAM_ENABLED) return;
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  const payload = {
    chat_id: TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra
  };

  try {
    await axios.post(url, payload);
  } catch (err) {
    console.warn("Telegram Error:", err.message || err);
  }
}

// ----------------------------
// Pretty Format Results
// ----------------------------
function formatOneResult(r) {
  const emoji = r.changePercent > 0 ? "🟢" : "🔴";

  return [
    `${emoji} <b>${r.symbol}</b> — <i>${r.category} candle</i>`,
    `• Time (close): <code>${new Date(r.openTime).toISOString().split("T")[0]}</code>`,
    `• O/H/L/C: <code>${r.open}</code> / <code>${r.high}</code> / <code>${r.low}</code> / <code>${r.close}</code>`,
    `• Change: <code>${r.changePercent.toFixed(2)}%</code>`,
    `• Spike ratio: <code>${r.spikeRatio.toFixed(2)}</code>`,
    `• Note: ${r.reason || "Matched criteria"}`
  ].join("\n");
}

// ----------------------------
// Notify Export
// ----------------------------
export async function notify(results = []) {
  if (!TELEGRAM_ENABLED) return;
  if (!results || results.length === 0) return;

  const header = `<b>⚡ Spike Signal — ${nowText()}</b>\n\n`;
  const body = results.map(formatOneResult).join("\n\n");
  const footer = `\n\n<i>Powered by SpikeScanner</i>`;

  const message = header + body + footer;

  await sendTelegramMessage(message);
}
