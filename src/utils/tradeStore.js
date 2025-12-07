// src/utils/tradeStore.js
import { EventEmitter } from "events";

const emitter = new EventEmitter();
const trades = new Map();   // id -> trade object
const timers = new Map();   // id -> timeout/interval handle

export function addTrade(trade) {
  trades.set(trade.id, trade);
  emitter.emit("trade_added", trade);
  return trade;
}

export function removeTrade(id) {
  const t = trades.get(id);
  if (!t) return null;
  trades.delete(id);

  // clear any timer (timeout or interval) we stored
  const handle = timers.get(id);
  if (handle) {
    try { clearTimeout(handle); } catch {}
    try { clearInterval(handle); } catch {}
    timers.delete(id);
  }

  emitter.emit("trade_removed", t);
  return t;
}

export function updateTrade(id, patch) {
  const t = trades.get(id);
  if (!t) return null;
  Object.assign(t, patch);
  trades.set(id, t);
  emitter.emit("trade_updated", t);
  return t;
}

export function getTrades() {
  return Array.from(trades.values());
}

export function getTrade(id) {
  return trades.get(id);
}

export function on(event, cb) {
  emitter.on(event, cb);
}

export function once(event, cb) {
  emitter.once(event, cb);
}

export function scheduleTimer(id, handle) {
  // clear old then store new
  const prev = timers.get(id);
  if (prev) {
    try { clearTimeout(prev); } catch {}
    try { clearInterval(prev); } catch {}
  }
  timers.set(id, handle);
}

export function clearTimer(id) {
  const h = timers.get(id);
  if (h) {
    try { clearTimeout(h); } catch {}
    try { clearInterval(h); } catch {}
    timers.delete(id);
  }
}

export default {
  addTrade, removeTrade, updateTrade, getTrades, getTrade,
  on, once, scheduleTimer, clearTimer
};
