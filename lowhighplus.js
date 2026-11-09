
require("dotenv").config();

const WebSocket = require("ws");
const { instruments, candles } = require("./okxapis");

// ==================== 配置 ====================

const CONFIG = {
  wsUrl: "wss://ws.okx.com/ws/v5/business",

  // 每个交易品种初始化 K 线数量
  historyLimit: 300,

  // 定时修复时拉取最近多少根
  repairLimit: 10,

  // 多久修复一次，单位毫秒
  repairInterval: 60 * 1000,

  // REST 并发数
  restConcurrency: 3,

  // 每批订阅数量
  subscribeBatchSize: 50,

  // WebSocket 心跳
  heartbeatInterval: 20 * 1000,
  heartbeatTimeout: 10 * 1000,

  // 内存最多保留多少根
  maxCandles: 350,

  // 订阅周期
  bars: ["1m", "30m"],
};

// ==================== 内存数据仓库 ====================

// Map结构：
// candleStore
//   └── BTC-USDT-SWAP:1m
//         └── timestamp => candle
//
// 不使用Redis，全部存储在当前进程内存中。

const candleStore = new Map();

// 当前交易品种
let instIds = [];

// WebSocket实例
let ws = null;

// 重连相关
let reconnectTimer = null;
let reconnectRetry = 0;

// 心跳相关
let pingTimer = null;
let pongTimer = null;

// 防止重复修复
let repairing = false;

// 是否主动关闭
let manuallyClosed = false;


// ==================== 基础工具 ====================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getStoreKey(instId, bar) {
  return `${instId}:${bar}`;
}

function normalizeList(result) {
  if (Array.isArray(result)) {
    return result;
  }

  if (Array.isArray(result?.data)) {
    return result.data;
  }

  if (Array.isArray(result?.result)) {
    return result.result;
  }

  return [];
}

// OKX REST K线格式：
// [
//   ts,
//   o,
//   h,
//   l,
//   c,
//   vol,
//   volCcy,
//   volCcyQuote,
//   confirm
// ]

function normalizeCandle(row) {
  if (!Array.isArray(row) || row.length < 5) {
    return null;
  }

  const ts = Number(row[0]);

  if (!Number.isFinite(ts)) {
    return null;
  }

  return {
    ts,
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    vol: Number(row[5] || 0),
    volCcy: Number(row[6] || 0),
    volCcyQuote: Number(row[7] || 0),
    confirm: String(row[8] ?? "0"),
  };
}

function normalizeCandles(result) {
  const rows = normalizeList(result);

  return rows
    .map(normalizeCandle)
    .filter(Boolean)
    .sort((a, b) => a.ts - b.ts);
}


// ==================== K线数据操作 ====================

// 插入或更新一根K线
function updateCandle(instId, bar, candle) {
  if (!candle || !Number.isFinite(candle.ts)) {
    return;
  }

  const key = getStoreKey(instId, bar);

  if (!candleStore.has(key)) {
    candleStore.set(key, new Map());
  }

  const store = candleStore.get(key);

  // 相同时间戳直接覆盖
  store.set(candle.ts, candle);

  // 超出保留数量时，删除最旧的数据
  if (store.size > CONFIG.maxCandles) {
    const timestamps = Array.from(store.keys()).sort((a, b) => a - b);

    const deleteCount = store.size - CONFIG.maxCandles;

    for (let i = 0; i < deleteCount; i++) {
      store.delete(timestamps[i]);
    }
  }
}

// 批量更新K线
function updateCandles(instId, bar, candlesData) {
  for (const candle of candlesData) {
    updateCandle(instId, bar, candle);
  }
}

// 获取某个品种的全部K线
function getCandles(instId, bar) {
  const key = getStoreKey(instId, bar);

  const store = candleStore.get(key);

  if (!store) {
    return [];
  }

  return Array.from(store.values()).sort((a, b) => a.ts - b.ts);
}

// 获取最新一根K线
function getLatestCandle(instId, bar) {
  const data = getCandles(instId, bar);

  return data.length ? data[data.length - 1] : null;
}


// ==================== REST接口 ====================

// 统一在这里调用你的 candles 封装。
// 如果你的 candles 参数顺序不同，只需要修改这里。
async function fetchCandles(instId, bar, limit) {
  const result = await candles(instId, bar, limit);

  return normalizeCandles(result);
}

// 拉取单个品种的历史数据
async function initializeInstrument(instId) {
  for (const bar of CONFIG.bars) {
    try {
      const data = await fetchCandles(
        instId,
        bar,
        CONFIG.historyLimit,
      );

      updateCandles(instId, bar, data);

      console.log(
        `[INIT] ${instId} ${bar}: ${data.length} candles`,
      );
    } catch (err) {
      console.error(
        `[INIT ERROR] ${instId} ${bar}:`,
        err.message || err,
      );
    }
  }
}

// 并发控制
async function runLimited(items, concurrency, callback) {
  let index = 0;

  async function worker() {
    while (true) {
      const currentIndex = index++;

      if (currentIndex >= items.length) {
        break;
      }

      await callback(items[currentIndex]);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );

  await Promise.all(workers);
}

// 初始化全部品种历史K线
async function initializeHistory() {
  console.log("开始获取交易品种...");

  const result = await instruments();

  const list = normalizeList(result).slice(0, 10);

  instIds = [
    ...new Set(
      list
        .map((item) => item.instId)
        .filter(Boolean),
    ),
  ];

  if (!instIds.length) {
    throw new Error(
      "没有获取到交易品种，请检查 instruments() 返回的数据结构",
    );
  }

  console.log(`共获取到 ${instIds.length} 个交易品种`);

  console.log("开始初始化历史K线...");

  await runLimited(
    instIds,
    CONFIG.restConcurrency,
    initializeInstrument,
  );

  console.log("历史K线初始化完成");

  printStoreStats();
}


// ==================== WebSocket订阅 ====================

function getSubscribeArgs() {
  const args = [];

  for (const instId of instIds) {
    for (const bar of CONFIG.bars) {
      args.push({
        channel: `candle${bar}`,
        instId,
      });
    }
  }

  return args;
}

// 分批订阅，避免单次发送太多参数
async function subscribeAll(socket) {
  const args = getSubscribeArgs();

  console.log(`准备订阅 ${args.length} 个K线频道`);

  for (
    let i = 0;
    i < args.length;
    i += CONFIG.subscribeBatchSize
  ) {
    if (socket !== ws || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const batch = args.slice(
      i,
      i + CONFIG.subscribeBatchSize,
    );

    socket.send(
      JSON.stringify({
        op: "subscribe",
        args: batch,
      }),
    );

    console.log(
      `[WS SUBSCRIBE] ${i + batch.length}/${args.length}`,
    );

    // 稍微错开订阅请求
    await sleep(100);
  }
}


// ==================== WebSocket心跳 ====================

function clearHeartbeat() {
  clearTimeout(pingTimer);
  clearTimeout(pongTimer);

  pingTimer = null;
  pongTimer = null;
}

function resetHeartbeat(socket) {
  clearHeartbeat();

  pingTimer = setTimeout(() => {
    if (socket !== ws) return;

    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }

    socket.send("ping");

    pongTimer = setTimeout(() => {
      console.log("[WS] pong超时，准备重连");

      if (socket === ws) {
        socket.terminate();
      }
    }, CONFIG.heartbeatTimeout);

  }, CONFIG.heartbeatInterval);
}


// ==================== WebSocket数据处理 ====================

function handleWsMessage(rawData) {
  let message;

  try {
    message = JSON.parse(rawData.toString());
  } catch (err) {
    console.error("[WS] JSON解析失败:", err.message);
    return;
  }

  // 订阅成功或失败信息
  if (message.event) {
    if (message.event === "error") {
      console.error("[WS ERROR]", message);
    } else {
      console.log("[WS EVENT]", message.event, message.arg || "");
    }

    return;
  }

  if (!message.arg || !Array.isArray(message.data)) {
    return;
  }

  const instId = message.arg.instId;
  const channel = message.arg.channel;

  if (!instId || !channel) {
    return;
  }

  // candle1m -> 1m
  // candle30m -> 30m
  const bar = channel.replace("candle", "");

  if (!CONFIG.bars.includes(bar)) {
    return;
  }

  const data = message.data
    .map(normalizeCandle)
    .filter(Boolean);

  if (!data.length) {
    return;
  }

  updateCandles(instId, bar, data);

  const latest = data[data.length - 1];

  console.log(
    `[WS KLINE] ${instId} ${bar}`,
    new Date(latest.ts).toISOString(),
    `close=${latest.close}`,
    `confirm=${latest.confirm}`,
  );
}


// ==================== WebSocket连接 ====================

function connectWebSocket() {
  if (manuallyClosed) return;

  console.log("[WS] 正在连接...");

  const socket = new WebSocket(CONFIG.wsUrl);

  ws = socket;

  socket.on("open", async () => {
    if (socket !== ws) return;

    console.log("[WS] 连接成功");

    reconnectRetry = 0;

    resetHeartbeat(socket);

    // 重新连接后重新订阅
    await subscribeAll(socket);

    // 连接恢复后，立即通过REST修复一次
    repairHistory();
  });

  socket.on("message", (data) => {
    if (socket !== ws) return;

    const message = data.toString();

    if (message === "pong") {
      clearTimeout(pongTimer);
      pongTimer = null;

      resetHeartbeat(socket);

      return;
    }

    if (message === "ping") {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send("pong");
      }

      return;
    }

    resetHeartbeat(socket);

    handleWsMessage(data);
  });

  socket.on("error", (err) => {
    console.error("[WS ERROR]", err.message);
  });

  socket.on("close", (code, reason) => {
    clearHeartbeat();

    if (socket !== ws) return;

    console.log(
      `[WS] 连接关闭 code=${code}, reason=${reason.toString()}`,
    );

    scheduleReconnect();
  });
}


// ==================== WebSocket重连 ====================

function scheduleReconnect() {
  if (manuallyClosed) return;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  const delay = Math.min(
    1000 * Math.pow(2, reconnectRetry),
    30000,
  );

  reconnectRetry++;

  console.log(`[WS] ${delay / 1000}秒后重连`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}


// ==================== REST数据修复 ====================

async function repairInstrument(instId) {
  for (const bar of CONFIG.bars) {
    try {
      const data = await fetchCandles(
        instId,
        bar,
        CONFIG.repairLimit,
      );

      if (data.length) {
        updateCandles(instId, bar, data);

        console.log(
          `[REPAIR] ${instId} ${bar}: ${data.length} candles`,
        );
      }
    } catch (err) {
      console.error(
        `[REPAIR ERROR] ${instId} ${bar}:`,
        err.message || err,
      );
    }
  }
}

// 修复所有品种
async function repairHistory() {
  if (repairing) {
    console.log("[REPAIR] 上一次修复还未完成，跳过");
    return;
  }

  if (!instIds.length) return;

  repairing = true;

  console.log("[REPAIR] 开始修复K线数据");

  try {
    await runLimited(
      instIds,
      CONFIG.restConcurrency,
      repairInstrument,
    );
  } finally {
    repairing = false;

    console.log("[REPAIR] K线修复完成");

    printStoreStats();
  }
}


// ==================== 定时修复 ====================

let repairTimer = null;

function startRepairTimer() {
  if (repairTimer) {
    clearInterval(repairTimer);
  }

  repairTimer = setInterval(() => {
    repairHistory();
  }, CONFIG.repairInterval);

  console.log(
    `[REPAIR] 定时修复已启动，每 ${CONFIG.repairInterval / 1000} 秒执行一次`,
  );
}


// ==================== 数据统计 ====================

function printStoreStats() {
  console.log("\n========== K线数据统计 ==========");

  for (const instId of instIds) {
    for (const bar of CONFIG.bars) {
      const data = getCandles(instId, bar);

      const latest = data[data.length - 1];

      console.log(
        `${instId} ${bar}: ${data.length}根`,
        latest
          ? `最新时间=${new Date(latest.ts).toISOString()}`
          : "暂无数据",
      );
    }
  }

  console.log("=================================\n");
}


// ==================== 程序退出 ====================

function shutdown() {
  console.log("\n正在关闭程序...");

  manuallyClosed = true;

  clearHeartbeat();

  clearTimeout(reconnectTimer);
  clearInterval(repairTimer);

  if (ws) {
    ws.close();
  }

  console.log("程序已关闭");
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);


// ==================== 对外使用的数据接口 ====================

// 其他业务逻辑可以直接调用：
// getCandles("BTC-USDT-SWAP", "1m")
// getCandles("BTC-USDT-SWAP", "30m")
// getLatestCandle("BTC-USDT-SWAP", "1m")

module.exports = {
  candleStore,
  getCandles,
  getLatestCandle,
  updateCandle,
  updateCandles,
};


// ==================== 启动程序 ====================

async function main() {
  try {
    // 1. 初始化历史数据
    await initializeHistory();

    // 2. 连接WebSocket
    connectWebSocket();

    // 3. 启动定时修复
    startRepairTimer();

  } catch (err) {
    console.error("[FATAL]", err);

    process.exit(1);
  }
}

main();
