// 资金费率套利
require("dotenv").config();

const {
  instrumentsPlus,
  accountLeverageInfo,
  positions,
  batchOrders,
  publicFundingRate,
} = require("../okxapis");
const {
  createSocket,
  createLoginMessage,
  publicWsUrl,
  sendEmail,
} = require("../utils");
const cron = require("node-cron");

async function main() {
  let instruments = await instrumentsPlus();
  const coinMap = new Map(instruments.map((coin) => [coin.instId, coin]));

  const task = cron.schedule("55 59 * * * *", async (ctx) => {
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
        Number(fundingTime) - Date.now() > 1000 * 60
      ) {
        continue;
      }
      let orderObj = {
        instId,
        ordType: "market",
        side: fundingRate > 0 ? "sell" : "buy",
        tdMode: "isolated",
        sz: coinInfo.minSz,
      };
      orderArr.push(orderObj);
    }
    console.log(orderArr, "accountA");
    if (orderArr.length > 0) {
      console.log(Date.now(), "下单时间");
      batchOrders(orderArr, "accountA").then((res) => console.log(res));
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
    }
  });
}

main();
