// 资金费率套利
require("dotenv").config();

const {
  instrumentsPlus,
  accountLeverageInfo,
  positions,
  batchOrders,
  fundingRate,
} = require("../okxapis");
const { createSocket, createLoginMessage, publicWsUrl } = require("../utils");
const cron = require("node-cron");

async function main() {
  let instruments = await instrumentsPlus();
  const coinMap = new Map(instruments.map((coin) => [coin.instId, coin]));

  const task = cron.schedule(
    "59 59 * * * *",
    async (ctx) => {
      let orderArr = [];
      let fundingRateArr = await fundingRate("ANY");
      fundingRateArr = fundingRateArr.sort(
        (a, b) => Number(b.fundingRate) - Number(a.fundingRate),
      );
      for (const item of fundingRateArr) {
        const { fundingRate, nextFundingTime, instId } = item;
        const coinInfo = coinMap.get(instId);
        if (!coinInfo || Math.abs(fundingRate) < 0.003) {
          continue;
        }
        let orderObj = {
          instId,
          ordType: "optimal_limit_ioc",
          tdMode: "isolated",
          sz: coinInfo.minSz,
        };
        orderArr.push(orderObj);
        console.log(new Date(Number(nextFundingTime)), fundingRate);
      }
      console.log(orderArr);
    },
    {
      timezone: "Asia/Shanghai",
      noOverlap: true,
    },
  );
}

main();
