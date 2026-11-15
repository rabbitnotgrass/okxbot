// index.js
require("dotenv").config();
const { Redis } = require("@upstash/redis");
const redis = Redis.fromEnv();
const Bottleneck = require("bottleneck");
const limiter = new Bottleneck({
  maxConcurrent: 5,
  reservoir: 80,
  reservoirRefreshAmount: 80,
  reservoirRefreshInterval: 2000,
  minTime: 10,
});

const {
  instrumentsPlus,
  tickers,
  candles,
  historyCandles,
  fetchOkxCandles,
} = require("./okxapis");
const { createSocket, businessWsUrl } = require("./utils");
const WINDOWS = [30, 60, 120, 300];

async function main(params) {
  let coinBaseArr = await instrumentsPlus();
  // coinBaseArr = coinBaseArr.filter((e) => e.instId == "ETH-USDT-SWAP");
  const coinMap = new Map(coinBaseArr.map((e) => [e.instId, e]));

  // 使用 limiter 轮流调用 candles 和 fetchOkxCandles 获取所有合约的 1m K线
  let apiIndex = 0;
  console.log(new Date(Date.now()), "开始获取 candle1m K线");
  const candleResults = await Promise.all(
    coinBaseArr.map((coin) =>
      limiter.schedule(async () => {
        try {
          const api = apiIndex++ % 2 === 0 ? candles : fetchOkxCandles;
          const result = await api(coin.instId, "1m", 300);

          return {
            instId: coin.instId,
            data: result,
          };
        } catch (error) {
          console.error(`获取 ${coin.instId} candle1m K线失败:`, error);
          return null;
        }
      }),
    ),
  );

  const validResults = candleResults.filter(Boolean);
  validResults.forEach((e) => {
    candleStore.set(e.instId, "candle1m", e.data);
  });

  console.log(
    new Date(Date.now()),
    `candle1m K线获取完成，共 ${validResults.length}/${coinBaseArr.length} 个合约`,
  );

  const candleResults4h = await Promise.all(
    coinBaseArr.map((coin) =>
      limiter.schedule(async () => {
        try {
          const api = apiIndex++ % 2 === 0 ? candles : fetchOkxCandles;
          const result = await api(coin.instId, "4H", 300);

          return {
            instId: coin.instId,
            data: result,
          };
        } catch (error) {
          console.error(`获取 ${coin.instId} candle4H K线失败:`, error);
          return null;
        }
      }),
    ),
  );
  const validResults4h = candleResults4h.filter(Boolean);
  validResults4h.forEach((e) => {
    candleStore.set(e.instId, "candle4H", e.data);
  });

  console.log(
    new Date(Date.now()),
    `candle4H K线获取完成，共 ${validResults4h.length}/${coinBaseArr.length} 个合约`,
  );
  validResults4h.forEach((e) => {
    candleStore.set(e.instId, "candle4H", e.data);
  });

  const businessSocket = createSocket({
    name: "business",
    url: businessWsUrl,
    onOpen(api) {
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
          channel: "candle4H",
          instId: e.instId,
        })),
      });
    },
    onMessage(raw) {
      const data = JSON.parse(raw);
      if (data.event === "error") {
        console.log("business error", data);
        return;
      }
      const channel = data?.arg?.channel;
      if (
        (channel !== "candle1m" && channel !== "candle4H") ||
        !data?.data?.length
      )
        return;

      const instId = data.arg.instId;
      const confirmed = data.data[0][8];
      if (confirmed != 1) return;
      if (confirmed == 1) {
        const newCandle = data.data[0];
        const candles1m = candleStore.get(instId, channel);

        if (!candles1m.length) return;

        const newTimestamp = Number(newCandle[0]);
        const lastCandle = candles1m[candles1m.length - 1];
        const lastTimestamp = Number(lastCandle[0]);

        if (newTimestamp > lastTimestamp) {
          candles1m.push(newCandle);
          if (candles1m.length > 300) {
            candles1m.shift();
          }
        } else if (newTimestamp === lastTimestamp) {
          candles1m[candles1m.length - 1] = newCandle;
        }

        candleStore.update(instId, channel, candles1m);
      }
    },
  });

  const lowHighArr = [];
  for (const coin of coinBaseArr) {
    const { instId } = coin;
    const resultItem = {
      instId,
      bar: "1m",
      thresholdPct: 3,
      flag: 0,
    };
    for (const windowSize of WINDOWS) {
      const data = candleStore.get(instId, "candle1m");
      const result = checkExtreme(data, windowSize, {
        thresholdPct: 1,
        strict: true,
      });

      const key = `1m${windowSize}`;

      if (!result) {
        resultItem[key] = null;
        continue;
      }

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
      };
    }
    // 汇总所有窗口的信号
    const signals = WINDOWS.map((w) => resultItem[`1m${w}`]).filter(Boolean);

    const hasHighest = signals.some((r) => r.nearHighest);
    const hasLowest = signals.some((r) => r.nearLowest);

    if (hasHighest && hasLowest) {
      resultItem.flag = 2;
    } else if (hasHighest) {
      resultItem.flag = 1;
    } else if (hasLowest) {
      resultItem.flag = -1;
    }

    // 只保留至少一个窗口出现极值信号的合约
    if (resultItem.flag !== 0) {
      lowHighArr.push(resultItem);
    }
  }
  console.log(lowHighArr);
  await redis.set("okx:low:high:plus", JSON.stringify(lowHighArr));

  setInterval(() => {
    // minitask
  }, 1000 * 60);
}

const candleStore = {
  data: new Map(),

  // 设置 K 线
  set(instId, timeframe, candles) {
    if (!this.data.has(instId)) {
      this.data.set(instId, new Map());
    }

    this.data.get(instId).set(timeframe, candles);
  },

  // 获取 K 线
  get(instId, timeframe) {
    return this.data.get(instId)?.get(timeframe) || [];
  },

  // 更新 K 线
  update(instId, timeframe, candles) {
    this.set(instId, timeframe, candles);
  },

  // 获取某个合约的全部周期
  getCoin(instId) {
    return this.data.get(instId);
  },

  // 获取所有合约
  getAll() {
    return this.data;
  },

  // 删除某个周期
  deleteTimeframe(instId, timeframe) {
    const coin = this.data.get(instId);
    if (!coin) return;

    coin.delete(timeframe);

    if (coin.size === 0) {
      this.data.delete(instId);
    }
  },

  // 删除合约
  delete(instId) {
    return this.data.delete(instId);
  },

  // 合约数量
  get size() {
    return this.data.size;
  },
};

function checkExtreme(
  candles,
  windowSize,
  { thresholdPct = 3, strict = true } = {},
) {
  if (
    !Array.isArray(candles) ||
    candles.length < windowSize ||
    windowSize < 2
  ) {
    return null;
  }

  // 最新一根 K 线
  const latest = candles[0];

  const high = Number(latest[2]);
  const low = Number(latest[3]);

  if (
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    high <= 0 ||
    low <= 0
  ) {
    return null;
  }

  // 排除最新一根，剩余历史K线
  const history = candles.slice(1, windowSize);

  let prevHigh = -Infinity;
  let prevLow = Infinity;

  for (const candle of history) {
    const h = Number(candle[2]);
    const l = Number(candle[3]);

    if (!Number.isFinite(h) || !Number.isFinite(l) || h <= 0 || l <= 0) {
      continue;
    }

    if (h > prevHigh) prevHigh = h;
    if (l < prevLow) prevLow = l;
  }

  if (!Number.isFinite(prevHigh) || !Number.isFinite(prevLow)) {
    return null;
  }

  // 真正创新高、创新低
  const isHighest = strict ? high > prevHigh : high >= prevHigh;

  const isLowest = strict ? low < prevLow : low <= prevLow;

  // 距离历史最高、最低的百分比
  const highDistancePct = ((prevHigh - high) / prevHigh) * 100;

  const lowDistancePct = ((low - prevLow) / prevLow) * 100;

  // 接近历史最高
  // 突破历史最高也符合
  const nearHighest = high >= prevHigh * (1 - thresholdPct / 100);

  // 接近历史最低
  // 跌破历史最低也符合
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
  };
}

main();
