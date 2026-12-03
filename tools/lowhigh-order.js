// 自动追最高最低
require("dotenv").config();
const { Redis } = require("@upstash/redis");
const { createSocket, calculateLongLiqPx } = require("../utils");

const { instrumentsPlus, order } = require("../okxapis");
const redis = Redis.fromEnv();

let publicSocket;
const publicWsUrl = "wss://ws.okx.com/ws/v5/public";

async function main() {
  const lowhighObj = await redis.hgetall(process.env.OKXLOWHIGH);

  let lowhighArr = Object.entries(lowhighObj || {}).map(([instId, value]) => {
    const data = typeof value === "string" ? JSON.parse(value) : value;

    return {
      instId,
      side: data.side,
      price: Number(data.price),
      count: data.count ? Number(data.count) : 0,
    };
  });
  // console.log(lowhighArr);
  const coinBaseArr = await instrumentsPlus();
  const coinMap = new Map(coinBaseArr.map((coin) => [coin.instId, coin]));
  if (lowhighArr.length == 0) {
    return;
  }
  publicSocket = createSocket({
    name: "public",
    url: publicWsUrl,
    onOpen(api) {
      const args = [];
      coinBaseArr.forEach((e) => {
        args.push({ channel: "mark-price", instId: e.instId });
      });
      api.send({ op: "subscribe", args });
    },
    onMessage(raw) {
      const data = JSON.parse(raw);
      if (data.event === "error") {
        console.log("public error", data);
        return;
      }
      if (!data?.data) return;

      const channel = data.arg?.channel;
      const coinObj = coinMap.get(data.data[0].instId);
      const lowhighItem = lowhighArr.find(
        (e) => e.instId == data.data[0].instId || e.instId == data.arg.instId,
      );
      if (!coinObj || !lowhighItem) return;

      const info = {
        instId: lowhighItem.instId,
        side: lowhighItem.side,
        sz: coinObj.minSz,
        ordType: "limit",
        tdMode: "isolated",
      };
      if (channel == "mark-price") {
        coinObj.markPx = data.data[0].markPx;
        if (
          lowhighItem.side == "buy" &&
          Number(coinObj.markPx) < lowhighItem.price - coinObj.close10
        ) {
          coinObj.close100 = coinObj.markPx - calculateLongLiqPx(coinObj.markPx, coinObj.lever, coinObj.amount, coinObj.mmr);
          coinObj.close20 = coinObj.close100 * 1;
          info.clOrdId = `${coinObj.clOrdIdPrefix}low${lowhighItem.side}`;
          info.px = (Number(coinObj.markPx) - coinObj.close20).toFixed( 
            coinObj.dp,
          );
          info.sz = coinObj.minSz;
          // info.sz = coinObj.minSz * (Math.floor(lowhighItem.count / 6) + 1);
          // if(coinObj.minszVal * info.sz > 0.2) {
          //   info.sz = coinObj.minSz;
          // }
          console.log("下限单信息", info, coinObj.markPx);
          setTimeout(() => {
            order(info, "accountA").then((res) => console.log(res));
          }, 900);
          
          lowhighItem.price = (info.px - coinObj.close100).toFixed(coinObj.dp);
          redis.hset(process.env.OKXLOWHIGH, {
            [lowhighItem.instId]: JSON.stringify({
              side: lowhighItem.side,
              price: lowhighItem.price,
              count: lowhighItem.count + 1,
            }),
          });

          console.log("redis内更改信息", lowhighItem);
        } else if (
          lowhighItem.side == "sell" &&
          Number(coinObj.markPx) >= lowhighItem.price + coinObj.close10
        ) {
          coinObj.close100 = coinObj.markPx - calculateLongLiqPx(coinObj.markPx, coinObj.lever, coinObj.amount, coinObj.mmr);
          coinObj.close20 = coinObj.close100 * 0.2;
          // 下单处理
          info.clOrdId = `${coinObj.clOrdIdPrefix}high${lowhighItem.side}`;
          info.px = (Number(coinObj.markPx) + coinObj.close20).toFixed(
            coinObj.dp,
          );
          info.sz = coinObj.minSz * (Math.floor(lowhighItem.count / 6) + 1);
          if(coinObj.minszVal * info.sz > 0.2) {
            info.sz = coinObj.minSz;
          }
          setTimeout(() => {
            order(info, "accountA").then((res) => console.log(res));
          }, 900);
          console.log("sell high price", lowhighItem, coinObj.markPx);
          lowhighItem.price = (info.px + coinObj.close100).toFixed(coinObj.dp);
          redis.hset(
            process.env.OKXLOWHIGH,
            lowhighItem.instId,
            JSON.stringify({
              side: lowhighItem.side,
              price: lowhighItem.price,
              count: lowhighItem.count + 1,
            }),
          );

          console.log("sell high price", lowhighItem);
        }
      } else if (channel == "tickers") {
        coinObj.askPx = data.data[0].askPx;
        coinObj.bidPx = data.data[0].bidPx;
      } else if (channel == "funding-rate") {
        coinObj.fundingRate = data.data[0].fundingRate;
        coinObj.fundingTime = data.data[0].fundingTime;
      }
    },
  });

  setInterval(async () => {
    const lowhighObj = await redis.hgetall(process.env.OKXLOWHIGH);
    lowhighArr = Object.entries(lowhighObj || {}).map(([instId, value]) => {
      const data = typeof value === "string" ? JSON.parse(value) : value;

      return {
        instId,
        side: data.side,
        price: Number(data.price),
        count: data.count ? Number(data.count) : 0,
      };
    });
  }, 1000 * 60);
}

main();
