// 资金费率套利
require("dotenv").config();

const {
  instrumentsPlus,
  tradeOrderAlgo,
  positions,
  batchOrders,
  publicFundingRate,
} = require("../okxapis");
const {
  createSocket,
  createLoginMessage,
  publicWsUrl,
  calcSzByValue,
  sendEmail,
} = require("../utils");
const cron = require("node-cron");

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  let instruments = await instrumentsPlus();
  let positionsData = await positions(null, "accountA");
  let positionMap = new Map(positionsData.map((pos) => [pos.instId, pos]));
  const coinMap = new Map(instruments.map((coin) => [coin.instId, coin]));

  const task = cron.schedule("56 59 * * * *", async (ctx) => {
    console.log(
      "计划时间:",
      ctx.dateLocalIso,
      "实际触发:",
      ctx.triggeredAt.toISOString(),
    );
    let orderArr = [];
    let fundingRateArr = await publicFundingRate("ANY");
    fundingRateArr = fundingRateArr.sort(
      (a, b) => Number(b.fundingRate) - Number(a.fundingRate),
    );
    console.log();
    for (const item of fundingRateArr) {
      const { fundingRate, fundingTime, instId } = item;
      const coinInfo = coinMap.get(instId);
      if (
        !coinInfo ||
        Math.abs(fundingRate) < 0.003 || 
        Number(fundingTime) - Date.now() > 1000 * 60 ||
        positionMap.get(instId)
      ) {
        continue;
      }
      console.log("发现instid", instId, coinInfo.minVal);
      let sz = calcSzByValue(coinInfo, 0.1)?.sz;
      if(!sz) {
        sz = coinInfo.minSz;
      }
      let orderObj = {
        instId,
        ordType: "market",
        side: fundingRate > 0 ? "buy" : "sell",
        tdMode: "isolated",
        sz,
      };
      orderArr.push(orderObj);
    }
    console.log(orderArr);
    await sleep(5000);
    if (orderArr.length > 0) {
      console.log(Date.now(), "下单时间");
      batchOrders(orderArr).then((res) => console.log(res));
      const html = `
  <p>找到 ${orderArr.length} 个套利机会</p>

  <table border="1" cellpadding="8" cellspacing="0"
    style="border-collapse:collapse;text-align:center;">
    <tr>
      <th>合约</th>
      <th>资金费率</th>
      <th>方向</th>
      <th>数量</th>
    </tr>
    ${orderArr
      .map(
        (item) => `
      <tr>
        <td>${item.instId}</td>
        <td>${item.fundingRate}</td>
        <td>${item.side}</td>
        <td>${item.sz}</td>
      </tr>
    `,
      )
      .join("")}
  </table>
`;
      sendEmail("资金费率套利已启动", html);

      setTimeout(async () => {
        // 添加止损止盈信息
        let positionsData = await positions(null, "accountA");
        let positionMap = new Map(
          positionsData.map((pos) => [pos.instId, pos]),
        );
        for (const order of orderArr) {
          let position = positionMap.get(order.instId);
          let coinInfo = coinMap.get(order.instId);

          if (position) {
            const { instId, pos, avgPx, liqPx, markPx } = position;
            let slSide = pos < 0 ? "buy" : "sell";
            const diff = Math.abs(Number(liqPx) - Number(avgPx));
            const slPx = ((Number(liqPx) + Number(avgPx)) / 2).toFixed(coinInfo.dp);
            let tpPx;
            if (slSide == "sell") {
              tpPx = (Number(avgPx) + Number(diff) / 2).toFixed(coinInfo.dp);
              if (Number(tpPx) <= Number(markPx)) {
                tpPx = (Number(tpPx) + Number(coinInfo.tickSz)).toFixed(
                  coinInfo.dp,
                );
              }
            } else {
              tpPx = (Number(avgPx) - Number(diff) / 2).toFixed(coinInfo.dp);
              if (Number(tpPx) >= Number(markPx)) {
                tpPx = (Number(tpPx) - Number(coinInfo.tickSz)).toFixed(
                  coinInfo.dp,
                );
              }
            }
            const info = {
              algoClOrdId: `${instId.replaceAll("-", "")}sltp`,
              instId,
              tdMode: "isolated",
              side: slSide,
              ordType: "oco",
              sz: Math.abs(pos),
              slTriggerPx: slPx,
              slOrdPx: slPx,
              tpTriggerPx: tpPx,
              tpOrdPx: tpPx,
            };
            console.log(info)
            tradeOrderAlgo(info, "accountA").then((res) => {
              console.log(res);
            });
          }
        }
      }, 8000);
    }
  });
}

main();
