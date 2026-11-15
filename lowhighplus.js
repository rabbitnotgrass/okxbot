// index.js
require("dotenv").config();
const { Redis } = require("@upstash/redis");
const redis = Redis.fromEnv();
const { CustomEvent } = require("node:events");

const {
  instrumentsPlus,
  tickers,
  candles,
  historyCandles,
  fetchOkxCandles,
} = require("./okxapis");
const { createSocket, businessWsUrl } = require("./utils");



async function main(params) {
  let PQueue = (await import("p-queue")).default;
const queue = new PQueue({
  concurrency: 5,

  intervalCap: 35,
  interval: 2000,

  carryoverIntervalCount: true,
});

  const coinBaseArr = await instrumentsPlus();
  const results = await Promise.allSettled(
    coinBaseArr.map((coin) =>
      queue.add(async () => {
        const rows = await candles(coin.instId, "1m", "300");

        return {
          instId: coin.instId,
          candles: rows,
        };
      }),
    ),
  );

  const coinMap = new Map();

results.forEach((result) => {
    if (result.status === "fulfilled") {
        coinMap.set(result.value.instId, result.value.candles);
    } else {
        console.error("获取合约 K 线失败:", result.reason);
    }
});

console.log(`1m K线获取完成，成功 ${coinMap.size}/${coinBaseArr.length}`);

  // minitask——使用queue，candles获取所有合约的1m k线数据
  return;
  const businessSocket = createSocket({
    name: "business",
    url: businessWsUrl,
    onOpen(api) {
      api.send({
        op: "subscribe",
        args: coinBaseArr.map((e) => ({
          channel: "candle1s",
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
      if (data?.arg?.channel != "candle1s" || !data?.data) return;

      const instId = data.arg.instId;
      const [, open, high, low, close] = data.data[0];
      const cha = high - low;
      const coinObj = coinMap.get(instId);
      if (!coinObj || !coinObj.close20) return; // 阈值没算出来就不下单

      const confirmed = data.data[0][8];

      if (cha > coinObj.close20 && confirmed == 1) {
        const pinSide = getPinSide(open, high, low, close);
        console.log(open, high, low, close, cha, coinObj.close20);
        console.log("有插针哦", pinSide, coinObj.instId);
        // 没有明确插针方向，不下单
        if (!pinSide) return;

        console.log(
          "监控到插针",
          instId,
          cha,
          coinObj.close20,
          data.data[0][0],
          confirmed,
          pinSide,
        );

        // 执行交易（包含 Redis 5 分钟冷却锁）
        executePinOrder(
          coinObj,
          instId,
          pinSide,
          cha,
          coinObj.close20,
          data.data[0][0],
        ).catch((err) => {
          console.error("插针处理异常:", instId, err);
        });
      }
    },
  });
}

main();
