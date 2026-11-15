
// index.js
require("dotenv").config();

const Bottleneck = require("bottleneck");

const {
  instrumentsPlus,
  candles,
  fetchOkxCandles,
} = require("./okxapis");

const { createSocket, businessWsUrl } = require("./utils");

const WINDOWS = [30, 60, 120, 300];
const MAX_CANDLES = 300;

// ============================================================
// API 限流
// ============================================================

const limiter = new Bottleneck({
  maxConcurrent: 5,
  reservoir: 80,
  reservoirRefreshAmount: 80,
  reservoirRefreshInterval: 2000,
  minTime: 10,
});

let apiIndex = 0;

// ============================================================
// K线存储
// 统一采用：最新K线在前，历史K线在后
// ============================================================

const candleStore = {
  data: new Map(),

  set(instId, timeframe, data) {
    if (!Array.isArray(data)) return;

    if (!this.data.has(instId)) {
      this.data.set(instId, new Map());
    }

    // 确保最新K线在前
    const sorted = [...data].sort(
      (a, b) => Number(b[0]) - Number(a[0]),
    );

    // 去重，避免重复时间戳
    const unique = [];
    const timestamps = new Set();

    for (const candle of sorted) {
      if (!Array.isArray(candle)) continue;

      const timestamp = Number(candle[0]);

      if (!Number.isFinite(timestamp) || timestamps.has(timestamp)) {
        continue;
      }

      timestamps.add(timestamp);
      unique.push(candle);

      if (unique.length >= MAX_CANDLES) break;
    }

    this.data.get(instId).set(timeframe, unique);
  },

  get(instId, timeframe) {
    return this.data.get(instId)?.get(timeframe) || [];
  },

  update(instId, timeframe, data) {
    this.set(instId, timeframe, data);
  },

  // 更新单根K线，始终保持最新在前
  updateLatest(instId, timeframe, newCandle) {
    if (!Array.isArray(newCandle)) return false;

    const timestamp = Number(newCandle[0]);

    if (!Number.isFinite(timestamp)) return false;

    const list = this.get(instId, timeframe);

    if (!list.length) return false;

    const latestTimestamp = Number(list[0][0]);

    if (timestamp > latestTimestamp) {
      // 新的一根K线，插入最前面
      list.unshift(newCandle);

      if (list.length > MAX_CANDLES) {
        list.pop();
      }
    } else if (timestamp === latestTimestamp) {
      // 同一根K线更新
      list[0] = newCandle;
    } else {
      // 忽略过期数据
      return false;
    }

    this.data.get(instId).set(timeframe, list);

    return true;
  },

  getCoin(instId) {
    return this.data.get(instId);
  },

  getAll() {
    return this.data;
  },

  deleteTimeframe(instId, timeframe) {
    const coin = this.data.get(instId);

    if (!coin) return;

    coin.delete(timeframe);

    if (coin.size === 0) {
      this.data.delete(instId);
    }
  },

  delete(instId) {
    return this.data.delete(instId);
  },

  clear() {
    this.data.clear();
  },

  get size() {
    return this.data.size;
  },
};

// ============================================================
// 获取历史K线
// ============================================================

async function fetchTimeframe(coinBaseArr, timeframe, limit = 300) {
  const startTime = Date.now();

  console.log(
    new Date(),
    `开始获取 ${timeframe} K线`,
  );

  const results = await Promise.all(
    coinBaseArr.map((coin) =>
      limiter.schedule(async () => {
        try {
          // 两个接口轮流调用
          const api = apiIndex++ % 2 === 0
            ? candles
            : fetchOkxCandles;

          const result = await api(
            coin.instId,
            timeframe,
            limit,
          );

          if (!Array.isArray(result) || !result.length) {
            return null;
          }

          return {
            instId: coin.instId,
            data: result,
          };
        } catch (error) {
          console.error(
            `获取 ${coin.instId} ${timeframe} K线失败:`,
            error.message || error,
          );

          return null;
        }
      }),
    ),
  );

  const validResults = results.filter(Boolean);

  for (const item of validResults) {
    candleStore.set(
      item.instId,
      timeframe,
      item.data,
    );
  }

  console.log(
    new Date(),
    `${timeframe} K线获取完成`,
    `成功 ${validResults.length}/${coinBaseArr.length}`,
    `耗时 ${((Date.now() - startTime) / 1000).toFixed(2)} 秒`,
  );

  return validResults;
}

// ============================================================
// WebSocket
// ============================================================

function initBusinessSocket(coinBaseArr) {
  return createSocket({
    name: "business",
    url: businessWsUrl,

    onOpen(api) {
      console.log(new Date(), "Business WebSocket 已连接");

      // 订阅1分钟K线
      api.send({
        op: "subscribe",
        args: coinBaseArr.map((e) => ({
          channel: "candle1m",
          instId: e.instId,
        })),
      });

      // 订阅4小时K线
      api.send({
        op: "subscribe",
        args: coinBaseArr.map((e) => ({
          channel: "candle4H",
          instId: e.instId,
        })),
      });
    },

    onMessage(raw) {
      let data;

      try {
        data = typeof raw === "string"
          ? JSON.parse(raw)
          : JSON.parse(raw.toString());
      } catch (error) {
        console.error("WebSocket消息解析失败:", error.message);
        return;
      }

      // 错误消息
      if (data.event === "error") {
        console.error("Business WebSocket error:", data);
        return;
      }

      const channel = data?.arg?.channel;
      const instId = data?.arg?.instId;
      const newCandle = data?.data?.[0];

      if (
        !instId ||
        !newCandle ||
        !["candle1m", "candle4H"].includes(channel)
      ) {
        return;
      }

      // 只处理已经确认完成的K线
      const confirmed = Number(newCandle[8]);

      if (confirmed !== 1) return;

      // 统一更新K线
      candleStore.updateLatest(
        instId,
        channel,
        newCandle,
      );
    },
  });
}

// ============================================================
// K线极值检测
// candles: 最新K线在前
// ============================================================

function checkExtreme(
  candles,
  windowSize,
  {
    thresholdPct = 3,
    strict = true,
  } = {},
) {
  if (
    !Array.isArray(candles) ||
    !Number.isInteger(windowSize) ||
    windowSize < 2 ||
    candles.length < windowSize ||
    !Number.isFinite(thresholdPct) ||
    thresholdPct < 0
  ) {
    return null;
  }

  // 最新一根K线
  const latest = candles[0];

  const high = Number(latest?.[2]);
  const low = Number(latest?.[3]);

  if (
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    high <= 0 ||
    low <= 0
  ) {
    return null;
  }

  // 排除最新一根，只统计前面的历史K线
  const history = candles.slice(1, windowSize);

  let prevHigh = -Infinity;
  let prevLow = Infinity;

  for (const candle of history) {
    const h = Number(candle?.[2]);
    const l = Number(candle?.[3]);

    if (
      !Number.isFinite(h) ||
      !Number.isFinite(l) ||
      h <= 0 ||
      l <= 0
    ) {
      continue;
    }

    if (h > prevHigh) prevHigh = h;
    if (l < prevLow) prevLow = l;
  }

  if (
    !Number.isFinite(prevHigh) ||
    !Number.isFinite(prevLow)
  ) {
    return null;
  }

  // 是否真正突破历史最高、最低
  const isHighest = strict
    ? high > prevHigh
    : high >= prevHigh;

  const isLowest = strict
    ? low < prevLow
    : low <= prevLow;

  // 距离历史最高、最低的百分比
  const highDistancePct =
    ((prevHigh - high) / prevHigh) * 100;

  const lowDistancePct =
    ((low - prevLow) / prevLow) * 100;

  // 接近历史最高（突破也符合）
  const nearHighest =
    high >= prevHigh * (1 - thresholdPct / 100);

  // 接近历史最低（跌破也符合）
  const nearLowest =
    low <= prevLow * (1 + thresholdPct / 100);

  return {
    isHighest,
    isLowest,

    nearHighest,
    nearLowest,

    high,
    low,

    prevHigh,
    prevLow,

    highDistancePct: Number(
      highDistancePct.toFixed(4),
    ),

    lowDistancePct: Number(
      lowDistancePct.toFixed(4),
    ),
  };
}

// ============================================================
// 主程序
// ============================================================

async function main() {
  try {
    console.log(new Date(), "开始初始化");

    // 获取所有合约
    const coinBaseArr = await instrumentsPlus();

    if (!Array.isArray(coinBaseArr) || !coinBaseArr.length) {
      throw new Error("未获取到合约列表");
    }

    // 去重
    const uniqueCoins = [
      ...new Map(
        coinBaseArr.map((e) => [e.instId, e]),
      ).values(),
    ];

    console.log(
      new Date(),
      `合约总数: ${uniqueCoins.length}`,
    );

    // 同时获取1m和4H历史K线
    await Promise.all([
      fetchTimeframe(uniqueCoins, "1m", MAX_CANDLES),
      fetchTimeframe(uniqueCoins, "15m", MAX_CANDLES),
      fetchTimeframe(uniqueCoins, "4H", MAX_CANDLES),

    ]);

    console.log(
      new Date(),
      `历史K线初始化完成，共 ${candleStore.size} 个合约`,
    );

    // 启动WebSocket
    const businessSocket = initBusinessSocket(uniqueCoins);

    return {
      coinBaseArr: uniqueCoins,
      candleStore,
      businessSocket,
    };
  } catch (error) {
    console.error("主程序运行失败:", error);
    throw error;
  }
}

// ============================================================
// 导出
// ============================================================

// 直接运行时启动
if (require.main === module) {
  main().catch((error) => {
    console.error("程序启动失败:", error);
    process.exitCode = 1;
  });
}
