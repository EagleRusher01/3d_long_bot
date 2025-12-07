// src/index.js (or your project root index)
import dotenv from "dotenv";
dotenv.config();

import { startInspector } from "./utils/inspector.js";   // NEW
import "./utils/monitor.js";                            // keep existing monitor import
import { startBot } from "./binance.js";

console.log("🚀 Starting Binance bot...");

startInspector().catch(err => {
  console.error("Inspector crashed:", err);
});

// start the bot
startBot({ verbose: true }).catch(err => {
  console.error("Bot crashed:", err);
  process.exit(1);
});
