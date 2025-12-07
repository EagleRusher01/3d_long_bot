// src/config/dynamicConfig.js

let dynamicConfig = {
  TIMEFRAME: "12h",
  PRELOAD_COUNT: 600,

  LIMIT: 5,
  VOLUME_LIMIT: 11,
  BATCH_SIZE: 50,

  MIN_VOL_R: 2,
  MAX_VOL_R: 5,
  MIN_PTC: 5,
  MAX_PTC: 10,

  TRADE_BEFORE: "1m",
  TRADE_TYPE: "long",

  DRY_RUN: false,
  AMOUNT_PERCENT: 40,

  PARTIAL_PERCENT: 50,
  TP_PERCENT: 20,
  FIRST_TP: 10,
  SL_PERCENT: "50%",
  TRADE_AMOUNT: 0,
  ORDER_LEVERAGE: 10,
  MAX_ORDERS_PER_RUN: 1,

  MONITOR: true,
  SHIFT_SL: 0,
  SHIFT_TIME: "-1m",

  INSPECTOR: true,
  INTERVAL: "1m",
  TRADE_DURATION: "3d",
};

export const getDynamicConfig = () => dynamicConfig;

export const updateDynamicConfig = (newData = {}) => {
  dynamicConfig = { ...dynamicConfig, ...newData };
  return dynamicConfig;
};
