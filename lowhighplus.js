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
  const coinBaseArr = await instrumentsPlus();

  // 使用 limiter 轮流调用 candles 和 fetchOkxCandles 获取所有合约的 1m K线
  let apiIndex = 0;
  console.log(Date.now().toString(), "开始获取 1m K线");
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
          console.error(`获取 ${coin.instId} 1m K线失败:`, error);
          return null;
        }
      }),
    ),
  );

  const validResults = candleResults.filter(Boolean);

  console.log(
    Date.now().toString(),
    `1m K线获取完成，共 ${validResults.length}/${coinBaseArr.length} 个合约`,
  );

  // minitask——使用limiter，candles获取所有合约的1m k线数据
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
