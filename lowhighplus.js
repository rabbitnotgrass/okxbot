// index.js
require("dotenv").config();

const Bottleneck = require("bottleneck");

const { instrumentsPlus, candles, fetchOkxCandles } = require("./okxapis");

const { createSocket, businessWsUrl } = require("./utils");
const { Redis } = require("@upstash/redis");
const redis = Redis.fromEnv();

const WINDOWS = [
  { label: "20m", minutes: 20 },
  { label: "40m", minutes: 40 },
  { label: "1h", minutes: 60 },
  { label: "2h", minutes: 120 },
  { label: "4h", minutes: 240 },
  { label: "6h", minutes: 360 },
  { label: "12h", minutes: 720 },
  { label: "24h", minutes: 1440 },
];

const WINDOWS_4H = [
  { label: "1d", minutes: 1440 },
  { label: "2d", minutes: 2880 },
  { label: "4d", minutes: 5760 },
  { label: "8d", minutes: 11520 },
  { label: "12d", minutes: 17280 },
  { label: "16d", minutes: 23040 },
  { label: "24d", minutes: 34560 },
  { label: "36d", minutes: 51840 },
];

const TIMEFRAME_MS = {
  "1m": 60 * 1000,
  "15m": 15 * 60 * 1000,
};
const MAX_CANDLES = 300;
const THRESHOLD_PCT_1M = 0.3;
const THRESHOLD_PCT_4H = 1;

const MIN_VOLATILITY_PCT = 1.5;
const VOLATILITY_CANDLE_COUNT = 6;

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
    const sorted = [...data].sort((a, b) => Number(b[0]) - Number(a[0]));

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

  console.log(new Date(), `开始获取 ${timeframe} K线`);

  const results = await Promise.all(
    coinBaseArr.map((coin) =>
      limiter.schedule(async () => {
        try {
          // 两个接口轮流调用
          const api = apiIndex++ % 2 === 0 ? candles : fetchOkxCandles;

          const result = await api(coin.instId, timeframe, limit);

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
    candleStore.set(item.instId, timeframe, item.data);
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
// 合并混合K线
// 1m负责最近数据，15m负责更早的历史数据
// ============================================================

function mergeCandles(candles1m, candles15m) {
  // 找到1m最早的时间戳
  const oldest1mTimestamp = candles1m.length
    ? Math.min(...candles1m.map((e) => Number(e[0])))
    : Infinity;

  // 1m数据
  const data1m = candles1m.map((candle) => ({
    timestamp: Number(candle[0]),
    timeframe: "1m",
    duration: TIMEFRAME_MS["1m"],
    candle,
  }));

  // 15m数据：只保留完全早于1m数据区间的K线
  const data15m = candles15m
    .filter((candle) => {
      const timestamp = Number(candle[0]);

      return (
        Number.isFinite(timestamp) &&
        timestamp + TIMEFRAME_MS["15m"] <= oldest1mTimestamp
      );
    })
    .map((candle) => ({
      timestamp: Number(candle[0]),
      timeframe: "15m",
      duration: TIMEFRAME_MS["15m"],
      candle,
    }));

  // 合并并按照时间降序排列
  return [...data1m, ...data15m].sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * 计算合约最近24小时振幅
 * candles: 最新K线在前
 */
function getVolatilityPct(candles, count = 6) {
  if (!Array.isArray(candles) || candles.length < count) {
    return null;
  }

  const history = candles.slice(0, count);

  const highs = history.map((e) => Number(e[2]));
  const lows = history.map((e) => Number(e[3]));

  if (
    highs.some((v) => !Number.isFinite(v) || v <= 0) ||
    lows.some((v) => !Number.isFinite(v) || v <= 0)
  ) {
    return null;
  }

  const highest = Math.max(...highs);
  const lowest = Math.min(...lows);

  return Number((((highest - lowest) / lowest) * 100).toFixed(4));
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

      api.send({
        op: "subscribe",
        args: coinBaseArr.map((e) => ({
          channel: "candle15m",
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
        data =
          typeof raw === "string"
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
        !["candle1m", "candle4H", "candle15m"].includes(channel)
      ) {
        return;
      }

      // 只处理已经确认完成的K线
      const confirmed = Number(newCandle[8]);

      if (confirmed !== 1) return;

      const timeframeMap = {
        candle1m: "1m",
        candle15m: "15m",
        candle4H: "4H",
      };

      const timeframe = timeframeMap[channel];

      if (!timeframe) return;

      candleStore.updateLatest(instId, timeframe, newCandle);
    },
  });
}

// ============================================================
// K线极值检测
// candles: 最新K线在前
// ============================================================

// ============================================================
// K线极值检测
// 支持混合1m、15m K线
// windowMinutes: 统计分钟数
// ============================================================

function checkExtreme(
  candles,
  windowMinutes,
  { thresholdPct = 3, strict = true } = {},
) {
  if (
    !Array.isArray(candles) ||
    candles.length < 2 ||
    !Number.isFinite(windowMinutes) ||
    windowMinutes <= 0 ||
    !Number.isFinite(thresholdPct) ||
    thresholdPct < 0
  ) {
    return null;
  }

  // 最新K线
  const latest = candles[0];

  const high = Number(latest.candle[2]);
  const low = Number(latest.candle[3]);

  if (
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    high <= 0 ||
    low <= 0
  ) {
    return null;
  }

  const latestTimestamp = latest.timestamp;

  // 统计开始时间
  const startTimestamp = latestTimestamp - windowMinutes * 60 * 1000;

  // 筛选统计区间内的历史K线
  const history = candles.filter((item) => {
    if (item.timestamp >= latestTimestamp) {
      return false;
    }

    const candleEnd = item.timestamp + item.duration;

    return candleEnd > startTimestamp;
  });

  if (!history.length) return null;

  // 检查历史数据是否覆盖窗口起点
  const oldestHistory = history[history.length - 1];

  if (oldestHistory.timestamp > startTimestamp) {
    return null;
  }

  let prevHigh = -Infinity;
  let prevLow = Infinity;

  for (const item of history) {
    const h = Number(item.candle[2]);
    const l = Number(item.candle[3]);

    if (!Number.isFinite(h) || !Number.isFinite(l) || h <= 0 || l <= 0) {
      continue;
    }

    if (h > prevHigh) prevHigh = h;
    if (l < prevLow) prevLow = l;
  }

  if (!Number.isFinite(prevHigh) || !Number.isFinite(prevLow)) {
    return null;
  }

  // 是否创新高、创新低
  const isHighest = strict ? high > prevHigh : high >= prevHigh;

  const isLowest = strict ? low < prevLow : low <= prevLow;

  // 距离历史最高、最低的百分比
  const highDistancePct = ((prevHigh - high) / prevHigh) * 100;

  const lowDistancePct = ((low - prevLow) / prevLow) * 100;

  // 接近历史最高
  const nearHighest = high >= prevHigh * (1 - thresholdPct / 100);

  // 接近历史最低
  const nearLowest = low <= prevLow * (1 + thresholdPct / 100);

  return {
    isHighest,
    isLowest,

    nearHighest,
    nearLowest,

    high,
    low,

    prevHigh,
    prevLow,

    highDistancePct: Number(highDistancePct.toFixed(4)),

    lowDistancePct: Number(lowDistancePct.toFixed(4)),

    historyCount: history.length,
  };
}

// ============================================================
// 检查所有时间窗口
// ============================================================

function checkAllWindows(instId) {
  const candles1m = candleStore.get(instId, "1m");
  const candles15m = candleStore.get(instId, "15m");

  // 合并混合K线
  const allCandles = mergeCandles(candles1m, candles15m);

  const results = {};

  for (const window of WINDOWS) {
    results[window.label] = checkExtreme(allCandles, window.minutes, {
      thresholdPct: THRESHOLD_PCT_1M,
      strict: true,
    });
  }

  return results;
}

function checkAll4HWindows(instId) {
  const candles4h = candleStore.get(instId, "4H");

  // 将4H原始K线转换成checkExtreme需要的结构
  const data = candles4h.map((candle) => ({
    timestamp: Number(candle[0]),
    timeframe: "4H",
    duration: 4 * 60 * 60 * 1000,
    candle,
  }));

  const results = {};

  for (const window of WINDOWS_4H) {
    results[window.label] = checkExtreme(data, window.minutes, {
      thresholdPct: THRESHOLD_PCT_4H,
      strict: true,
    });
  }

  return results;
}

// ============================================================
// 主程序
// ============================================================

async function main() {
  try {
    console.log(new Date(), "开始初始化");

    // 获取所有合约
    let coinBaseArr = await instrumentsPlus();

    coinBaseArr = coinBaseArr.filter((e) => e.minSzVal < 0.21);
    let coinMap = new Map(coinBaseArr.map((e) => [e.instId, e]));
    if (!Array.isArray(coinBaseArr) || !coinBaseArr.length) {
      throw new Error("未获取到合约列表");
    }

    // 去重
    const uniqueCoins = [
      ...new Map(coinBaseArr.map((e) => [e.instId, e])).values(),
    ];

    console.log(new Date(), `合约总数: ${uniqueCoins.length}`);

    // 1. 先获取所有合约的4H历史K线
    await fetchTimeframe(uniqueCoins, "4H", MAX_CANDLES);

    // 2. 根据24小时振幅筛选合约
    const activeCoins = [];

    const excludedCoins = [];

    for (const coin of uniqueCoins) {
      const candles4h = candleStore.get(coin.instId, "4H");

      const volatilityPct = getVolatilityPct(
        candles4h,
        VOLATILITY_CANDLE_COUNT,
      );
      console.log(coin.instId, volatilityPct);

      // 数据不足时暂时不纳入分析
      if (volatilityPct === null) {
        excludedCoins.push({
          instId: coin.instId,
          reason: "K线数据不足",
        });
        continue;
      }

      if (volatilityPct < MIN_VOLATILITY_PCT) {
        excludedCoins.push({
          instId: coin.instId,
          volatilityPct,
        });
        continue;
      }

      activeCoins.push({
        ...coin,
        volatilityPct,
      });
    }

    console.log(
      new Date(),
      `波动率筛选完成: 保留 ${activeCoins.length} 个，剔除 ${excludedCoins.length} 个`,
    );

    console.log("剔除的低波动合约:", excludedCoins);

    // 同时获取1m和4H历史K线
    await Promise.all([
      fetchTimeframe(activeCoins, "1m", MAX_CANDLES),
      fetchTimeframe(activeCoins, "15m", MAX_CANDLES),
      fetchTimeframe(activeCoins, "4H", MAX_CANDLES),
    ]);

    console.log(new Date(), `历史K线初始化完成，共 ${candleStore.size} 个合约`);

    /**
     * 1m K线极值统计任务
     */
    async function runLowHigh1mTask(coinBaseArr) {
      console.log(new Date(), "开始执行1m窗口统计");

      const lowHighArr = [];

      for (const coin of coinBaseArr) {
        const { instId } = coin;
        const coinInfo = coinMap.get(instId);
        const resultItem = {
          instId,
          bar: "1m",
          thresholdPct: 3,
          flag: 0,
        };

        // 获取该合约所有窗口的检测结果
        const results = checkAllWindows(instId);

        for (const window of WINDOWS) {
          const key = window.label;
          const result = results[window.label];

          if (!result) {
            resultItem[key] = null;
            continue;
          }
          let per = ((result.high - result.low) / coinInfo.close100 * 100).toFixed(1);
          resultItem[key] = {
            isHighest: result.isHighest,
            isLowest: result.isLowest,
            nearHighest: result.nearHighest,
            nearLowest: result.nearLowest,
            high: result.high,
            low: result.low,
            prevHigh: result.prevHigh,
            prevLow: result.prevLow,
            highDistancePct: result.highDistancePct,
            lowDistancePct: result.lowDistancePct,
            per
          };
        }

        // 汇总所有窗口信号
        const signals = WINDOWS.map(
          (window) => resultItem[window.label],
        ).filter(Boolean);

        const hasHighest = signals.some((result) => result.nearHighest);
        const hasLowest = signals.some((result) => result.nearLowest);
        const highestPer = signals.reduce((max, result) => Math.max(max, Number(result.per)), -Infinity);
        resultItem.per15m = highestPer;
        if (hasHighest && hasLowest) {
          resultItem.flag = 2;
        } else if (hasHighest) {
          resultItem.flag = 1;
        } else if (hasLowest) {
          resultItem.flag = -1;
        }

        // 只保留出现极值信号的合约
        if (resultItem.flag !== 0 && resultItem.per15m > 11) {
          lowHighArr.push(resultItem);
        }
      }

      await redis.set("okx:lowhigh:1m", JSON.stringify(lowHighArr));

      console.log(new Date(), `1m统计完成，共 ${lowHighArr.length} 个合约`);

      return lowHighArr;
    }

    /**
     * 4H K线极值统计任务
     */
    async function runLowHigh4HTask(coinBaseArr) {
      console.log(new Date(), "开始执行4H窗口统计");

      const lowHighArr = [];

      for (const coin of coinBaseArr) {
        const { instId } = coin;
        const coinInfo = coinMap.get(instId);
        const resultItem = {
          instId,
          bar: "4H",
          thresholdPct: 3,
          flag: 0,
        };

        // 获取4H所有窗口的检测结果
        const results = checkAll4HWindows(instId);

        for (const window of WINDOWS_4H) {
          const key = window.label;
          const result = results[window.label];

          if (!result) {
            resultItem[key] = null;
            continue;
          }
          let per = ((result.high - result.low) / coinInfo.close100 * 100).toFixed(1);
          resultItem[key] = {
            isHighest: result.isHighest,
            isLowest: result.isLowest,
            nearHighest: result.nearHighest,
            nearLowest: result.nearLowest,
            high: result.high,
            low: result.low,
            prevHigh: result.prevHigh,
            prevLow: result.prevLow,
            highDistancePct: result.highDistancePct,
            lowDistancePct: result.lowDistancePct,
            per
          };
        }

        // 汇总所有窗口信号
        const signals = WINDOWS_4H.map(
          (window) => resultItem[window.label],
        ).filter(Boolean);

        const hasHighest = signals.some((result) => result.nearHighest);
        const hasLowest = signals.some((result) => result.nearLowest);
        const highestPer = signals.reduce((max, result) => Math.max(max, Number(result.per)), -Infinity);
        resultItem.per4h = highestPer;

        if (hasHighest && hasLowest) {
          resultItem.flag = 2;
        } else if (hasHighest) {
          resultItem.flag = 1;
        } else if (hasLowest) {
          resultItem.flag = -1;
        }

        // 只保留出现极值信号的合约
        if (resultItem.flag !== 0 && resultItem.per4h > 50) {
          lowHighArr.push(resultItem);
        }
      }

      await redis.set("okx:lowhigh:4h", JSON.stringify(lowHighArr));

      console.log(new Date(), `4H统计完成，共 ${lowHighArr.length} 个合约`);

      return lowHighArr;
    }

    // 启动时立即执行一次
    await Promise.all([
      runLowHigh1mTask(uniqueCoins),
      runLowHigh4HTask(uniqueCoins),
    ]);

    // 1m 每50秒执行一次
    setInterval(() => {
      runLowHigh1mTask(uniqueCoins).catch(console.error);
    }, 1000 * 50);

    // 4H 每3小时执行一次
    setInterval(
      () => {
        runLowHigh4HTask(uniqueCoins).catch(console.error);
      },
      1000 * 60 * 60 * 3,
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
