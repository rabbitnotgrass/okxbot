require("dotenv").config();

const {
  positions,
  instrumentsPlus,
  tradeOrderAlgoGet,
  tradeOrderAlgo,
} = require("../okxapis");

setInterval(async () => {
  const instruments = await instrumentsPlus();
  const positionsData = await positions();
  for (const position of positionsData) {
    const algoClOrdId = `${position.instId.replaceAll("-", "")}sl`;
    const instrument = instruments.find(
      (item) => item.instId == position.instId,
    );
    const orderAlgo = await tradeOrderAlgoGet(algoClOrdId);
    console.log(orderAlgo);

    if (orderAlgo.length == 0 || orderAlgo[0].state == "canceled") {
      const slSide = position.pos == -1 ? "buy" : "sell";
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
}, 3000);
