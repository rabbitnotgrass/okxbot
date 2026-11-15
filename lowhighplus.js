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

async function main(params) {
  let coinBaseArr = await instrumentsPlus();
  coinBaseArr = coinBaseArr.slice(0,1);
  const coinMap = new Map(coinBaseArr.map((e) => [e.instId, e]));

  // 使用 limiter 轮流调用 candles 和 fetchOkxCandles 获取所有合约的 1m K线
  let apiIndex = 0;
  console.log(new Date(Date.now()), "开始获取 candle1m K线");
  const candleResults = await Promise.all(
    coinBaseArr.map((coin) =>
      limiter.schedule(async () => {
        try {
          const api = apiIndex++ % 2 === 0 ? candles : fetchOkxCandles;
          const result = await api(coin.instId, "candle1m", 300);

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
          const result = await api(coin.instId, "candle4H", 300);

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
      if (channel != "candle1m" || !data?.data || channel != "candle4H") return;

      const instId = data.arg.instId;
      const confirmed = data.data[0][8];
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
        console.log(candleStore.get(instId, channel));
      }
    },
  });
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
    }
};

main();
