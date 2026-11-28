// 插针数据分析
require("dotenv").config();

const {
  instrumentsPlus,
  historyCandles,
  positions,
  batchOrders,
  publicFundingRate,
} = require("../okxapis");
const pinDB = require("../pinUtils");

async function main() {
    let pins = await pinDB.getAll();
    pins = pins.filter(e => e.analyse == 0);
    // 先测试一个
    let testPin = pins[0];
    const {instId, t} = testPin;
    let beforeCandles = await historyCandles(instId, "1s", 3, t);
    let afterCandles = await historyCandles(instId, "1s", 3, undefined, t);
    console.log(testPin, beforeCandles, afterCandles)
}

main()