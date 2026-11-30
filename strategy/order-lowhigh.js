// 秒级高低下单

require("dotenv").config();
const Bottleneck = require("bottleneck");
const {
  instrumentsPlus,
  order,
  positions,
  batchOrders,
} = require("../okxapis");
const { createSocket, businessWsUrl } = require("../utils");

const { getRedis } = require("../redis/util");
const { Redis } = require("@upstash/redis");
const upRedis = Redis.fromEnv();

const WINDOWS = [20, 40, 60, 90, 120, 180, 300];
const MAX_CANDLES = 300;
let redis;

function decimalsOf(str) {
  const s = String(str);
  return s.includes(".") ? s.split(".")[1].length : 0;
}

function perContractValue(coin) {
  const ctVal = Number(coin.ctVal);
  return coin.ctType === "inverse" ? ctVal : Number(coin.price) * ctVal;
}
/**
 * 指定价值 -> 下单张数（四舍五入到 lotSz 的整数倍，且不小于 minSz）
 * @param targetValue 指定价值（最大杠杆下的保证金，与 minSzVal 同口径）
 * @param mode        'round' 四舍五入（默认，可能略超过指定价值）| 'floor' 向下取整（保证不超过）
 */
function calcSzByValue(coin, targetValue, mode = "floor") {
  const lotSz = Number(coin.lotSz);
  const minSz = Number(coin.minSz);

  // 每一步（lotSz 张）对应的价值
  const stepValue = (perContractValue(coin) * lotSz) / Number(coin.lever);

  // 1e-9 防止浮点误差，如 29.999999999 被 floor 成 29
  const raw = targetValue / stepValue + 1e-9;
  const steps = mode === "floor" ? Math.floor(raw) : Math.round(raw);
  const sz = steps * lotSz;

  if (sz < minSz - 1e-12) return null; // 指定价值不够最小下单量

  return {
    sz: sz.toFixed(decimalsOf(coin.lotSz)), // 下单用字符串
    val: (sz * stepValue) / lotSz, // 实际对应价值
  };
}

/**
 * 判断最新一根 K 线在最近 windowSize 根（含自己）里是否最高 / 最低
 * @param {Array} candles OKX 返回的 K 线（最新在前）
 * @returns {null | {isHighest, isLowest, high, low, prevHigh, prevLow}}
 *   数据不足 windowSize 根时返回 null
 */
function checkExtreme(candles, windowSize, { strict = true } = {}) {
  if (candles.length < windowSize || windowSize < 2) return null;

  const [latest, ...rest] = candles.slice(0, windowSize);
  const high = Number(latest[2]);
  const low = Number(latest[3]);

  let prevHigh = -Infinity;
  let prevLow = Infinity;
  for (const c of rest) {
    const h = Number(c[2]);
    const l = Number(c[3]);
    if (h > prevHigh) prevHigh = h;
    if (l < prevLow) prevLow = l;
  }

  return {
    isHighest: strict ? high > prevHigh : high >= prevHigh,
    isLowest: strict ? low < prevLow : low <= prevLow,
    high,
    low,
    prevHigh,
    prevLow,
  };
}

async function main() {
  redis = await getRedis();
  let instruments = await instrumentsPlus();
  instruments = instruments.filter((e) => e.minSzVal <= 0.06);
  const coinMap = new Map(
    instruments.map((e) => [
      e.instId,
      {
        ...e,
        candles: [],
      },
    ]),
  );
  console.log("本次测试策略监控合约数", instruments.length);

  businessSocket = createSocket({
    name: "business",
    url: businessWsUrl,
    onOpen(api) {
      const args = [];
      instruments.forEach((e) => {
        args.push({ channel: "candle1s", instId: e.instId });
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

      const channel = data?.arg?.channel;
      const instId = data?.arg?.instId;
      const newCandle = data?.data?.[0];
      const confirmed = Number(newCandle[8]);
      if (channel == "candle1s" && confirmed == 1) {
        const coinObj = coinMap.get(instId);
        if (!coinObj) return;
        coinObj.candles.unshift(newCandle);

        // 最多保留 300 根
        if (coinObj.candles.length > MAX_CANDLES) {
          coinObj.candles.length = MAX_CANDLES;
        }
      }
    },
  });

  setInterval(async () => {
    const lowHighArr = [];
    let orderArr = [];
    const skipArr = await redis.sMembers("low:high:skip");
    console.log("skipArr", skipArr)
    const positionsData = await positions();
    const positionArr = positionsData.map((e) => e.instId);
    for (const instrument of instruments) {
      const item = { instId: instrument.instId, flag: 0 };

      const coinInfo = coinMap.get(instrument.instId);
      let sz = calcSzByValue(coinInfo, 0.05);
      const orderObj = {
        instId: instrument.instId,
        sz: sz?.sz,
        ordType: "optimal_limit_ioc",
        tdMode: "isolated",
      };
      for (const w of WINDOWS) {
        const key = `1s${w}`; // 如 1m30
        let candles = coinMap.get(instrument.instId).candles;
        const r = checkExtreme(candles, w);

        if (!r) {
          item[key] = null;
          continue;
        }
        if (r.isHighest && r.isLowest) item[key] = 2;
        else if (r.isHighest) {
          item[key] = 1;
          orderObj.side = "sell";
        } else if (r.isLowest) {
          item[key] = -1;
          orderObj.side = "buy";
        } else item[key] = 0;

        if (item[key] === 1 || item[key] === -1) item.flag = item[key];
        item.per = (((r.high - r.low) / coinInfo.close100) * 100).toFixed(1);
      }

      if (
        WINDOWS.some((w) => item[`1s${w}`] !== 0 && item[`1s${w}`] !== null) &&
        item.per > 5
      ) {
        lowHighArr.push(item);
      }
      if (item.per > 10 && !positionArr.includes(instrument.instId) && !skipArr.includes(instrument.instId)) {
        orderArr.push(orderObj);
      }
    }
    if (orderArr.length > 0 && positionArr.length <= 25) {
      orderArr = orderArr.slice(0, 20);
      // batchOrders(orderArr).then((res) => console.log(res));
    }

    const redisKey = "okx:lowhigh:1s";
    await upRedis.set(redisKey, JSON.stringify(lowHighArr));

    // console.log("当前创新高/低合约数", lowHighArr);
  }, 1000 * 5);
}

main();
