// src/utils/tradetime.js
// self-contained time helpers (no circular import)

// parse interval strings like "1m", "5m", "1h", "1d", "500ms", "30s"
export function parseIntervalToMs(txt = "1m") {
  txt = String(txt).trim().toLowerCase();
  if (txt.endsWith("ms")) return parseInt(txt) || 1;
  if (txt.endsWith("s")) return (parseInt(txt) || 1) * 1000;
  if (txt.endsWith("m")) return (parseInt(txt) || 1) * 60 * 1000;
  if (txt.endsWith("h")) return (parseInt(txt) || 1) * 60 * 60 * 1000;
  if (txt.endsWith("d")) return (parseInt(txt) || 1) * 24 * 60 * 60 * 1000; // days
  // fallback to minutes
  return (parseInt(txt) || 1) * 60 * 1000;
}

// next candle close time (aligned to any interval string)
// kept for backwards compatibility (used for TIMEFRAME-aligned candle close)
export function getNextCandleClose(timeframe = "5m") {
  const now = Date.now();
  const ms = parseIntervalToMs(timeframe);
  const lastAligned = Math.floor(now / ms) * ms;
  return new Date(lastAligned + ms);
}

// GENERIC: next aligned close for ANY schedule interval (e.g. "1d")
export function getNextAlignedClose(interval = "1d") {
  const now = Date.now();
  const ms = parseIntervalToMs(interval);
  const lastAligned = Math.floor(now / ms) * ms;
  return new Date(lastAligned + ms);
}

// get next trade time using candle-close style (keeps old semantic)
export function getNextTradeTime(timeframe = "5m", tradeBefore = "1m") {
  const nextClose = getNextCandleClose(timeframe);
  const offsetMs = parseIntervalToMs(tradeBefore);
  return new Date(nextClose.getTime() - offsetMs);
}

// NEW: get next trade time based on a schedule interval (e.g. SCHEDULE_INTERVAL)
export function getNextTradeTimeBySchedule(scheduleInterval = "1d", tradeBefore = "1m") {
  const nextClose = getNextAlignedClose(scheduleInterval);
  const offsetMs = parseIntervalToMs(tradeBefore);
  return new Date(nextClose.getTime() - offsetMs);
}

// wait until next trade time with a visible countdown (nice to see)
// This is schedule-based if you pass a scheduleInterval like "1d".
export async function waitUntilNextTrade(scheduleInterval = "1d", tradeBefore = "1m") {
  // Use schedule-based next trade time
  const nextTradeTime = getNextTradeTimeBySchedule(scheduleInterval, tradeBefore);
  let waitMs = nextTradeTime.getTime() - Date.now();

  if (waitMs <= 0) {
    // already at or past target -> return immediately
    return;
  }

  console.log(`⏳ Waiting until next trade at ${nextTradeTime.toLocaleString()} (schedule=${scheduleInterval}, pre=${tradeBefore})`);

  // countdown loop (update every second, but sleeps larger chunks when far away)
  while (waitMs > 0) {
    const sec = Math.floor(waitMs / 1000);
    const hrs = String(Math.floor(sec / 3600)).padStart(2, "0");
    const mins = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
    const secs = String(sec % 60).padStart(2, "0");
    process.stdout.write(`\r⏳ ${hrs}:${mins}:${secs} remaining...   `);

    // if lots of time left, wait longer slices to save CPU
    const sleep = waitMs > 5000 ? 2000 : 1000;
    await new Promise(r => setTimeout(r, sleep));
    waitMs = nextTradeTime.getTime() - Date.now();
  }

  process.stdout.write("\n");
  console.log("✅ Time reached — running scan & trade now");
}
