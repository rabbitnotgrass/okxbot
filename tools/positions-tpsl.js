require("dotenv").config();

const {
  positions,
  instrumentsPlus,
  tradeOrderAlgoGet,
  tradeOrderAlgo,
  ordersAlgoPending,
  tradeCancelAlgo,
} = require("../okxapis");


async function main() {
    {
  const [positionsData, instruments, pengdingAlgo] = await Promise.all([
    positions(),
    instrumentsPlus(),
    ordersAlgoPending(),
  ]);

  const activeIds = new Set(
    positionsData.map((p) => `${p.instId.replaceAll("-", "")}sl`),
  );

  const cancelList = pendingOrders
    .filter((order) => {
      const id = order.algoClOrdId || "";

      // 只处理本程序创建的 SL 委托
      if (!id.endsWith("sl")) return false;

      // 当前持仓中已经不存在这个 ID
      return !activeIds.has(id);
    })
    .map((order) => ({
      instId: order.instId,
      algoId: order.algoId,
    }))
    .filter((order) => order.algoId && order.instId);
        for (let i = 0; i < cancelList.length; i += 10) {
      const batch = cancelList.slice(i, i + 10);

      console.log("清理无效止损委托:", batch);

      const result = await tradeCancelAlgo(batch);
      console.log("取消结果:", result);
    }
  for (const position of positionsData) {
    const algoClOrdId = `${position.instId.replaceAll("-", "")}sl`;
    const instrument = instruments.find(
      (item) => item.instId == position.instId,
    );
    const orderAlgo = await tradeOrderAlgoGet(algoClOrdId);
    console.log(orderAlgo);

    if (orderAlgo.length == 0 || orderAlgo[0].state == "canceled") {
      const slSide = position.pos < 0 ? "buy" : "sell";
      const tpTriggerPx = (
        (parseFloat(position.liqPx) + parseFloat(position.avgPx)) /
        2
      ).toFixed(instrument.dp);
      const info = {
        algoClOrdId,
        instId: position.instId,
        tdMode: "isolated",
        side: slSide,
        ordType: "conditional",
        sz: Math.abs(position.pos),
        slTriggerPx: tpTriggerPx,
        slOrdPx: tpTriggerPx,
      };
      console.log(info);
      tradeOrderAlgo(info).then((res) => {
        console.log(res);
      });
    }
  }
}
}

// 避免 setInterval 导致任务重叠
async function loop() {
  await main();
  setTimeout(loop, 3000);
}

loop();
