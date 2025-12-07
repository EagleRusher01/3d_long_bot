// fetchBalance.js
import fetch from 'node-fetch';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const BINANCE_FAPI = 'https://fapi.binance.com';
const API_KEY = process.env.API_KEY;
const API_SECRET = process.env.API_SECRET;

if (!API_KEY || !API_SECRET) {
  throw new Error("⚠️ API_KEY / API_SECRET not set in .env");
}

function signQuery(params) {
  const qs = new URLSearchParams(params).toString();
  const signature = crypto
    .createHmac('sha256', API_SECRET)
    .update(qs)
    .digest('hex');
  return `${qs}&signature=${signature}`;
}

/**
 * Fetch Futures wallet USDT balance
 */
export async function fetchUSDTBalance() {
  const timestamp = Date.now();
  const query = signQuery({ timestamp });
  const url = `${BINANCE_FAPI}/fapi/v2/balance?${query}`;

  const res = await fetch(url, { headers: { 'X-MBX-APIKEY': API_KEY } });
  const txt = await res.text();

  let json;
  try {
    json = JSON.parse(txt);
  } catch {
    throw new Error('Binance bad response: ' + txt);
  }

  if (!Array.isArray(json)) {
    throw new Error("Unexpected balance response: " + txt);
  }

  const usdt = json.find(b => b.asset === 'USDT');
  return usdt ? Number(usdt.availableBalance ?? usdt.balance ?? 0) : 0;
}

// test runner
if (process.argv[1].includes("fetchBalance.js")) {
  (async () => {
    try {
      const bal = await fetchUSDTBalance();
      console.log("💰 Futures USDT Balance:", bal);
    } catch (e) {
      console.error("⚠️ Balance error:", e.message);
    }
  })();
}
