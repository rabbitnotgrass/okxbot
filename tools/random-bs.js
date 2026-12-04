// 随机买卖测试
require("dotenv").config();

const {
  instrumentsPlus,
  tradeOrderAlgo,
  tradeOrderAlgoGet,
  positions,
  batchOrders,
  cancelBatchOrders,
} = require("../okxapis");
const {
  createSocket,
  createLoginMessage,
  publicWsUrl,

} = require("../utils");

async function main() {
  let instruments = await instrumentsPlus();
//   instruments = instruments
//     .filter((e) => Number(e.lever) > 20)
//     .sort((a, b) => a.minSzVal - b.minSzVal)
//     .slice(0, 1);
  let coinMap = new Map(instruments.map((e) => [e.instId, e]));
  const publicSocket = createSocket({
    name: "public",
    url: publicWsUrl,
    onOpen(api) {
      const args = [];
      instruments.forEach((e) => {
        args.push({ channel: "mark-price", instId: e.instId });
        args.push({ channel: "tickers", instId: e.instId });
        // args.push({ channel: "funding-rate", instId: e.instId });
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
      if (!coinObj) return;

      if (channel == "mark-price") {
        coinObj.markPx = data.data[0].markPx;
      } else if (channel == "tickers") {
        coinObj.askPx = data.data[0].askPx;
        coinObj.bidPx = data.data[0].bidPx;
      }
    },
  });

  setInterval(async () => {
    return;
    // 先重复下单
    let orderArr = [];
    let cancelOrderArr = [];
    for (const instrument of instruments) {
      const coinObj = coinMap.get(instrument.instId);

      const { instId, askPx, bidPx, close100, dp, clOrdIdPrefix } = coinObj;
      let attachAlgoClOrdId = `${clOrdIdPrefix}clbs`;

      let clOrdId = `${clOrdIdPrefix}bs`;
      let side = Date.now() % 2 == 0 ? "buy" : "sell";
      
      let tpPx, slPx, px;
      if (side == "buy") {
        px = bidPx;
        tpPx = (Number(bidPx) + Number(close100)).toFixed(dp);
        slPx = (Number(bidPx) - Number(close100)).toFixed(dp);
      } else {
        px = askPx;
        tpPx = (Number(askPx) - Number(close100)).toFixed(dp);
        slPx = (Number(askPx) + Number(close100)).toFixed(dp);
      }
      let attachAlgoOrds = [
        {
          attachAlgoClOrdId,
          tpTriggerPxType: "last",
          tpTriggerPxType: "last",
          tpTriggerPx: tpPx,
          tpOrdPx: tpPx,
          slTriggerPx: slPx,
          slOrdPx: slPx,
        },
      ];
      let orderObj = {
        instId,
        clOrdId,
        side,
        px,
        sz: coinObj.minSz,
        ordType: "market",
        tdMode: "isolated",
        attachAlgoOrds,
      };
      let cancelOrderObj = {
        instId,
        clOrdId,
      };
      orderArr.push(orderObj);
      cancelOrderArr.push(cancelOrderObj);
    }
    console.log(orderArr)
    batchOrders(orderArr).then(res => console.log(res))

    // setTimeout(() => {
    //     cancelBatchOrders(cancelOrderArr);
    // }, 3000);

    // 持仓检查
  }, 5000);

  setInterval(async () => {
    let positionsData = await positions();
    for (const positionData of positionsData) {
        
        const { instId, pos, bePx, avgPx, liqPx} = positionData;
        let coinObj = coinMap.get(instId);
       
        const {clOrdIdPrefix, tickSz, dp} = coinObj;
        let algoClOrdId = `${clOrdIdPrefix}clbs`;
        let algoGetObj = await tradeOrderAlgoGet(algoClOrdId);

        if(algoGetObj.length == 0) {
            
            let slSide = pos < 0 ? "buy" : "sell";
            let tpPx,slPx;
            if(slSide == "buy") {
                tpPx = (Number(bePx) - Number(tickSz) * 2).toFixed(dp);
            } else {
                tpPx = (Number(bePx) + Number(tickSz) * 2).toFixed(dp);
            }
            slPx = ((Number(avgPx) + Number(liqPx))/2).toFixed(dp);
            let algoObj = {
                algoClOrdId,
                instId,
                side: slSide,
              ordType: "oco",
              slTriggerPx: slPx,
              slOrdPx: slPx,
              tdMode: "isolated",
              sz: coinObj.minSz,
              tpTriggerPx: tpPx,
              tpOrdPx: tpPx,
            }
            console.log(algoObj)
            tradeOrderAlgo(algoObj).then((res) => {
                console.log(res);
            });
        }
        console.log(algoGetObj)
    }
  }, 1000);
}

main();
