/**
 * 20秒极值行情检测（只检测、只打印，不下单）
 *
 * 启动：
 *   node strategy/extreme-20s.js
 *
 * 说明：
 * - 扫描 USDT 本位永续，最大杠杆 >= 20
 * - 订阅 business WS candle1s
 * - 每个合约保留最近 20 根 1s K线
 * - 每 5 秒打印最近 20 秒涨幅榜、跌幅榜
 */

require("dotenv").config();

const { instrumentsPlus } = require("../okxapis");
const { createSocket, businessWsUrl } = require("../utils");

const CONFIG = {
  MIN_LEVER: 20,
  WINDOW_SECONDS: 20,
  MAX_CANDLES: 20,
  SUBSCRIBE_BATCH_SIZE: 50,
  PRINT_INTERVAL_MS: 5000,
  TOP_N: 10,
};

const coinMap = new Map();
const candleMap = new Map();

function chunkArray(arr, size) {
  const result = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}

function pushCandle(instId, raw) {
  const [ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm] = raw;
  const candle = {
    ts: Number(ts),
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    vol: Number(vol || 0),
    confirm: String(confirm ?? "0"),
  };

  if (
    !Number.isFinite(candle.ts) ||
    !Number.isFinite(candle.open) ||
    !Number.isFinite(candle.high) ||
    !Number.isFinite(candle.low) ||
    !Number.isFinite(candle.close) ||
    candle.open <= 0
  ) {
    return;
  }

  let list = candleMap.get(instId);
  if (!list) {
    list = [];
    candleMap.set(instId, list);
  }

  // candle1s 可能对同一秒持续推送未完成更新：同一时间戳只保留最新版本
  const last = list[list.length - 1];
  if (last && last.ts === candle.ts) {
    list[list.length - 1] = candle;
  } else {
    const oldIndex = list.findIndex((item) => item.ts === candle.ts);
    if (oldIndex >= 0) {
      list[oldIndex] = candle;
    } else {
      list.push(candle);
      list.sort((a, b) => a.ts - b.ts);
    }
  }

  const minTs = Date.now() - CONFIG.WINDOW_SECONDS * 1000 - 3000;
  while (list.length > CONFIG.MAX_CANDLES || (list[0] && list[0].ts < minTs)) {
    list.shift();
  }
}

function getWindowStats(instId) {
  const candles = candleMap.get(instId);
  if (!candles || candles.length < CONFIG.WINDOW_SECONDS) return null;

  const latest = candles[candles.length - 1];
  const windowCandles = candles.filter(
    (item) => item.ts >= latest.ts - (CONFIG.WINDOW_SECONDS - 1) * 1000,
  );

  // 必须有完整的20个不同秒时间戳，避免刚启动时用不足20秒的数据误判
  if (windowCandles.length < CONFIG.WINDOW_SECONDS) return null;

  const first = windowCandles[0];
  const last = windowCandles[windowCandles.length - 1];
  if (last.ts - first.ts < (CONFIG.WINDOW_SECONDS - 1) * 1000) return null;

  const coin = coinMap.get(instId);
  if (!coin || first.open <= 0) return null;

  const highest = Math.max(...windowCandles.map((item) => item.high));
  const lowest = Math.min(...windowCandles.map((item) => item.low));
  const changePct = ((last.close - first.open) / first.open) * 100;
  const maxRisePct = ((highest - first.open) / first.open) * 100;
  const maxDropPct = ((lowest - first.open) / first.open) * 100;
  const lever = Number(coin.lever) || 1;

  return {
    instId,
    lever,
    open: first.open,
    last: last.close,
    highest,
    lowest,
    changePct,
    leverChangePct: changePct * lever,
    maxRisePct,
    maxDropPct,
    leverMaxRisePct: maxRisePct * lever,
    leverMaxDropPct: maxDropPct * lever,
    candles: windowCandles.length,
    time: new Date(last.ts).toLocaleTimeString("zh-CN", { hour12: false }),
  };
}

function printSnapshot() {
  const rows = [];

  for (const instId of coinMap.keys()) {
    const stats = getWindowStats(instId);
    if (stats) rows.push(stats);
  }

  if (!rows.length) {
    console.log(
      `[20秒检测] 数据预热中，已收到行情的合约：${candleMap.size}/${coinMap.size}`,
    );
    return;
  }

  const gainers = [...rows]
    .filter((item) => item.changePct > 0)
    .sort((a, b) => b.changePct - a.changePct)
    .slice(0, CONFIG.TOP_N);

  const losers = [...rows]
    .filter((item) => item.changePct < 0)
    .sort((a, b) => a.changePct - b.changePct)
    .slice(0, CONFIG.TOP_N);

  const formatRows = (items) =>
    items.map((item) => ({
      合约: item.instId,
      杠杆: item.lever + "x",
      "20秒涨跌幅": item.changePct.toFixed(3) + "%",
      "杠杆涨跌幅": item.leverChangePct.toFixed(2) + "%",
      "区间最高涨幅": item.maxRisePct.toFixed(3) + "%",
      "区间最低跌幅": item.maxDropPct.toFixed(3) + "%",
      最新价: item.last,
      K线数: item.candles,
    }));

  console.log("\n==================================================");
  console.log(
    `[20秒行情检测] ${new Date().toLocaleString("zh-CN")} | 有效数据 ${rows.length}/${coinMap.size}`,
  );
  console.log("\n📈 最近20秒涨幅榜（按实际涨幅排序）");
  console.table(formatRows(gainers));
  console.log("\n📉 最近20秒跌幅榜（按实际跌幅排序）");
  console.table(formatRows(losers));
}

async function main() {
  console.log("[20秒检测] 正在加载 USDT 永续合约...");

  const instruments = await instrumentsPlus();
  const targets = instruments.filter(
    (item) =>
      item.instId?.endsWith("-USDT-SWAP") &&
      item.state === "live" &&
      Number(item.lever) >= CONFIG.MIN_LEVER,
  );

  for (const item of targets) {
    coinMap.set(item.instId, item);
  }

  const instIds = [...coinMap.keys()];
  if (!instIds.length) {
    throw new Error("没有找到满足杠杆条件的 USDT 永续合约");
  }

  console.log(
    `[20秒检测] 合约加载完成：${instIds.length} 个，最低杠杆：${CONFIG.MIN_LEVER}x`,
  );

  createSocket({
    name: "extreme-20s-business",
    url: businessWsUrl,
    heartbeatMs: 20000,
    maxReconnectMs: 10000,

    onOpen(api) {
      const args = instIds.map((instId) => ({
        channel: "candle1s",
        instId,
      }));

      for (const chunk of chunkArray(args, CONFIG.SUBSCRIBE_BATCH_SIZE)) {
        api.send({ op: "subscribe", args: chunk });
      }

      console.log(
        `[20秒检测] WebSocket 已连接，已发送 ${args.length} 个 candle1s 订阅`,
      );
    },

    onMessage(raw) {
      let message;
      try {
        message = JSON.parse(raw);
      } catch (error) {
        return;
      }

      if (message.event === "error") {
        console.error("[20秒检测] WS订阅错误：", message);
        return;
      }

      if (message.event === "subscribe") return;
      if (message.arg?.channel !== "candle1s" || !message.data?.length) return;

      const instId = message.arg.instId;
      if (!coinMap.has(instId)) return;

      for (const candle of message.data) {
        pushCandle(instId, candle);
      }
    },
  });

  setInterval(printSnapshot, CONFIG.PRINT_INTERVAL_MS);
}

main().catch((error) => {
  console.error("[20秒检测] 启动失败：", error);
  process.exitCode = 1;
});
