require("dotenv").config();

const {
  positions,
  instrumentsPlus,
  tradeOrderAlgoGet,
  tradeOrderAlgo,
  ordersAlgoPending,
  tradeCancelAlgos,
} = require("../okxapis");

async function main() {
  {
    const [positionsData, instruments, pengdingAlgo] = await Promise.all([
      positions(),
      instrumentsPlus(),
      ordersAlgoPending(),
    ]);
    const   coinMap = new Map(
  instruments.map((coin) => [coin.instId, coin])
);

    const activeIds = new Set(
      positionsData.map((p) => `${p.instId.replaceAll("-", "")}sl`),
    );
    console.log(activeIds);
    const cancelList = pengdingAlgo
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

      const result = await tradeCancelAlgos(batch);
    }
    for (const position of positionsData) {
      const algoClOrdId = `${position.instId.replaceAll("-", "")}sl`;
      const instrument = coinMap.get(position.instId);
      
      const orderAlgo = await tradeOrderAlgoGet(algoClOrdId);
      if (orderAlgo.length == 0 || orderAlgo[0].state != "live") {
        const slSide = position.pos < 0 ? "buy" : "sell";
        const tpTriggerPx = (
          (
  parseFloat(position.avgPx) * (1 - 0.4) + parseFloat(position.liqPx) * 0.4
)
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
