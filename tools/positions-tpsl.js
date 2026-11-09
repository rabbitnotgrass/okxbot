require("dotenv").config();

const { positions, instrumentsPlus, tradeOrderAlgoGet, tradeOrderAlgo } = require("../okxapis");

setInterval(async () => {
    const instruments = await instrumentsPlus();
    const positionsData = await positions();
    for (const position of positionsData.data) {
      const algoClOrdId = `${position.instId.replaceAll("-","")}sl`;
      
      const orderAlgo = await tradeOrderAlgoGet(algoClOrdId);
        console.log(orderAlgo);
        
    }
}, 3000);