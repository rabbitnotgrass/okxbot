
require("dotenv").config();

const { candles, openInterestHistory } = require("../okxapis");


const CONFIG = {
  instId: "CP-USDT-SWAP",
  timeframe: "1m",

  // 插针发生时间
  timestamp: 1795042141000,

  direction: "down",
  pinPrice: null,

  beforeCount: 60,
  afterCount: 60,
};

const BAR_MS = {
  "1m": 60000,
  "3m": 180000,
  "5m": 300000,
  "15m": 900000,
  "30m": 1800000,
  "1H": 3600000,
  "4H": 14400000,
  "1D": 86400000,
};

function formatCandle(item) {
  const [
    ts, open, high, low, close,
    vol, volCcy, volCcyQuote, confirm,
  ] = item;

  return {
    ts: Number(ts),
    time: new Date(Number(ts)).toISOString(),
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    vol: Number(vol),
    volCcy: Number(volCcy),
    volCcyQuote: Number(volCcyQuote),
    confirm: Number(confirm) === 1,
  };
}

function analyzeCandles(list) {
  if (!list.length) return null;

  const first = list[0];
  const last = list[list.length - 1];

  const highest = Math.max(...list.map(v => v.high));
  const lowest = Math.min(...list.map(v => v.low));

  const volume = list.reduce((sum, v) => sum + v.vol, 0);
  const turnover = list.reduce((sum, v) => sum + v.volCcyQuote, 0);

  return {
    count: list.length,
    startTime: first.time,
    endTime: last.time,

    open: first.open,
    close: last.close,

    highest,
    lowest,

    changePct: Number(
      ((last.close - first.open) / first.open * 100).toFixed(4)
    ),

    amplitudePct: Number(
      ((highest - lowest) / first.open * 100).toFixed(4)
    ),

    volume,
    turnover,
  };
}

async function getCandles(instId, timeframe, timestamp, count, type) {
  // OKX before / after 使用毫秒时间戳
  // before：获取更早的数据
  // after：获取更新的数据

  const result = type === "before"
    ? await candles(instId, timeframe, count, undefined, timestamp)
    : await candles(instId, timeframe, count, timestamp);

  if (!Array.isArray(result)) {
    throw new Error(`获取${type} K线失败`);
  }

  return result
    .map(formatCandle)
    .filter(v => Number.isFinite(v.ts))
    .sort((a, b) => a.ts - b.ts);
}

async function main() {
  const {
    instId,
    timeframe,
    timestamp,
    direction,
    pinPrice,
    beforeCount,
    afterCount,
  } = CONFIG;

  const barMs = BAR_MS[timeframe];

  if (!barMs) {
    throw new Error(`不支持的周期: ${timeframe}`);
  }

  const eventCandleTs = Math.floor(timestamp / barMs) * barMs;

  console.log("开始获取插针历史数据:", instId);

  // 并行获取前后K线
  const [beforeRaw, afterRaw] = await Promise.all([
    getCandles(
      instId,
      timeframe,
      eventCandleTs,
      beforeCount,
      "before"
    ),

    getCandles(
      instId,
      timeframe,
      eventCandleTs,
      afterCount,
      "after"
    ),
  ]);

  // 去掉未完成K线
  const before = beforeRaw
    .filter(v => v.ts < eventCandleTs && v.confirm)
    .slice(-beforeCount);

  const after = afterRaw
    .filter(v => v.ts > eventCandleTs && v.confirm)
    .slice(0, afterCount);

  // 查找插针所在K线
  const eventRaw = [
    ...beforeRaw,
    ...afterRaw,
  ];

  const eventCandle = eventRaw.find(
    v => v.ts === eventCandleTs
  ) || null;

  const result = {
    event: {
      instId,
      timeframe,
      timestamp,
      time: new Date(timestamp).toISOString(),
      direction,
      pinPrice,
      eventCandle,
    },

    marketBefore: analyzeCandles(before),
    marketAfter: analyzeCandles(after),

    // candles: {
    //   before,
    //   after,
    // },

    coverage: {
      before: before.length,
      after: after.length,
      hasEventCandle: !!eventCandle,
      complete:
        before.length >= beforeCount &&
        after.length >= afterCount,
    },
  };

  console.log(JSON.stringify(result, null, 2));
}

main().catch(console.error);
