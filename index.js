// index.js
require("dotenv").config();
const ws = require("./ws");
const WebSocket = require("ws");
const sha256 = require("crypto-js/hmac-sha256");
const Base64 = require("crypto-js/enc-base64");
console.log("port: ", process.env.PORT);

const { instruments, tickers } = require("./okxapis");

let coinBaseArr = []; // 合约列表
let privateSocket, publicSocket, businessSocket;
const publicWsUrl = "wss://ws.okx.com:8443/ws/v5/public";
const privateWsUrl = "wss://ws.okx.com:8443/ws/v5/private";
const businessWsUrl = "wss://ws.okx.com:8443/ws/v5/business";
const amount = 0.5; // 下单价值

// 小数位数，如 "0.01" -> 2, "1" -> 0
function decimalsOf(str) {
  const s = String(str);
  return s.includes(".") ? s.split(".")[1].length : 0;
}

// 1 张合约的名义价值：U 本位 = 价格 × ctVal；币本位 = ctVal（USD）
function perContractValue(coin) {
  const ctVal = Number(coin.ctVal);
  return coin.ctType === "inverse" ? ctVal : Number(coin.basePrice) * ctVal;
}

// minSz 对应的价值（最大杠杆下的保证金）
function calcMinSzVal(coin) {
  return (perContractValue(coin) * Number(coin.minSz)) / Number(coin.lever);
}

// 签名函数
function signMessage(timestamp, method, requestPath, body, secretKey) {
  const message = timestamp + method + requestPath + body;
  const hmac = sha256(message, secretKey);
  return hmac.toString(Base64);
}
// 创建登录消息函数
function createLoginMessage(timestamp, apiKey, passphrase, secretKey) {
  const method = "GET";
  const requestPath = "/users/self/verify";
  const sign = signMessage(timestamp, method, requestPath, "", secretKey);
  return {
    op: "login",
    args: [
      {
        apiKey,
        passphrase,
        timestamp: timestamp.toString(),
        sign,
      },
    ],
  };
}

/**
 * 指定价值 -> 下单张数（四舍五入到 lotSz 的整数倍，且不小于 minSz）
 * @param targetValue 指定价值（最大杠杆下的保证金，与 minSzVal 同口径）
 * @param mode        'round' 四舍五入（默认，可能略超过指定价值）| 'floor' 向下取整（保证不超过）
 */
function calcSzByValue(coin, targetValue, mode = "round") {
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

// ------------------------- 风险价格计算 -------------------------
function getDecimalPlaces(tickSz) {
  const s = String(tickSz ?? 1);
  if (!s.includes(".")) return 0;
  return s.split(".")[1].length;
}

function roundToTick(price, tickSz) {
  const tick = Number(tickSz ?? 1);
  if (!tick || tick <= 0) return Number(price);
  const decimals = getDecimalPlaces(tickSz);
  return Number((Math.round(Number(price) / tick) * tick).toFixed(decimals));
}

/**
 * 计算指定杠杆比例下的风险价格（四舍五入到最近 tickSz）
 * @param {Object} instrument 包含 lever / tickSz / askPx / bidPx
 * @param {'long'|'short'} position
 * @param {number} [percentage=1] 风险比例 (1 = 100%风险价, 0.2 = 20%风险价...)
 */
function calculateRiskPrice(instrument, position, percentage = 1) {
  const lever = Number(instrument.lever ?? instrument.leverMax ?? 0);
  if (!lever || lever <= 0) return null;
  const tickSz = instrument.tickSz ?? 1;
  const bid = Number(instrument.bidPx);
  const ask = Number(instrument.askPx);
  const basePrice = position === "long" ? bid : ask;
  if (!basePrice || !isFinite(basePrice)) return null;
  let pct = Number(percentage ?? 1);
  if (!isFinite(pct)) pct = 1;
  pct = Math.max(0, Math.min(1, pct));
  const raw = basePrice * (pct / lever);
  return roundToTick(raw, tickSz);
}

async function main() {
  coinBaseArr = await instruments();
  const coinTickers = await tickers();
  const tickerMap = new Map(coinTickers.map((t) => [t.instId, t]));

  for (const coinBase of coinBaseArr) {
    const { instId, minSz, ctVal, lever } = coinBase;
    const ticker = tickerMap.get(instId);
    if (!ticker || !Number(ticker.askPx)) continue; // 没行情的跳过

    coinBase.basePrice = ticker.askPx;
    coinBase.askPx = ticker.askPx;
    coinBase.bidPx = ticker.bidPx;
    coinBase.minSzVal = calcMinSzVal(coinBase);
    console.log(instId, coinBase.minSzVal)
    coinBase.close10 = calculateRiskPrice(coinBase, "long", 0.1);
    coinBase.close20 = calculateRiskPrice(coinBase, "long", 0.2);
    coinBase.close30 = calculateRiskPrice(coinBase, "long", 0.3);
    coinBase.close50 = calculateRiskPrice(coinBase, "long", 0.5);
  }
  for (const coinBase of coinBaseArr) {
    if (!coinBase.basePrice) continue;
    const f = calcSzByValue(coinBase, 0.5, "floor"); // 不超过
    coinBase.amountSz = f;
  }
  coinBaseArr = coinBaseArr.filter(
    (e) => e.settleCcy == "USDT" && e.minSzVal < 0.5,
  );

  // private登录，建立连接
  privateSocket = new WebSocket(privateWsUrl);
  privateSocket.onopen = function () {
    console.log("private socket is connected.");
    const timestamp = Math.floor(Date.now() / 1000);
    const loginMessage = createLoginMessage(
      timestamp,
      process.env.APIKEY,
      process.env.PASSPHRASE,
      process.env.SECRETKEY,
    );
    privateSocket.send(JSON.stringify(loginMessage));
    const ordersChannelMsg = {
      op: "subscribe",
      args: [
        {
          channel: "orders",
          instType: "SWAP",
        },
      ],
    };
    coinBaseArr.forEach((e) =>
      ordersChannelMsg.args.push({
        channel: "positions",
        instType: "SWAP",
        instId: e.instId,
        extraParams: '{"updateInterval": "2000"}',
      }),
    );
    setTimeout(() => {
      privateSocket.send(JSON.stringify(ordersChannelMsg));
    }, 3000);

    setInterval(() => {
      if (privateSocket.readyState === WebSocket.OPEN) {
        privateSocket.send("ping");
      }
    }, 3000);
  };
  privateSocket.onmessage = function (event) {
    if (!event.data || event.data == "pong") {
      return;
    }
    const data = JSON.parse(event.data);
    if (data?.data) {
      if (data?.arg?.channel == "orders") {
        return;
        const {
          state,
          clOrdId,
          sz,
          side,
          attachAlgoClOrdId,
          instId,
          fillPx,
          cTime,
        } = data.data[0];
        if (state == "filled") {
          if (clOrdId == "") {
            return;
          }
          let coinObj = coinBaseInfoArr.filter((e) => e.instId == instId)[0];
          if (side == "buy") {
            if (coinObj.askPx - fillPx < coinObj.closePosition20) {
              return;
            }
          } else {
            if (fillPx - coinObj.bidPx < coinObj.closePosition20) {
              return;
            }
          }

          let orderMsg = {
            id: cTime,
            op: "order",
            args: [
              {
                side: side == "buy" ? "sell" : "buy",
                instId: instId,
                tdMode: "isolated",
                ordType: "market",
                sz: sz,
              },
            ],
          };
          privateSocket.send(JSON.stringify(orderMsg));
        }
      }
      // if (data?.arg?.channel == "positions") {
      //   if (
      //     data.data[0]?.uplRatio < -0.25 ||
      //     data.data[0]?.uplRatioLastPx < -0.25 ||
      //     data.data[0]?.uplRatio > 1.9 ||
      //     data.data[0]?.uplRatioLastPx > 1.9
      //   ) {
      //     closePosition2(data.data[0].instId);
      //   }
      // }
    }
  };
  privateSocket.onerror = function (err) {
    console.log("private socket error", err);
  };
  // public订阅，订阅标记价格
  publicSocket = new WebSocket(publicWsUrl);
  publicSocket.onopen = function () {
    console.log("public socket is connected.");
    let msg = {
      op: "subscribe",
      args: [],
    };
    coinBaseArr.forEach((e) => {
      msg.args.push({
        channel: "mark-price",
        instId: e.instId,
      });
      msg.args.push({
        channel: "tickers",
        instId: e.instId,
      });
      msg.args.push({
        channel: "funding-rate",
        instId: e.instId,
      });
    });
    publicSocket.send(JSON.stringify(msg));
    setInterval(() => {
      if (publicSocket.readyState === WebSocket.OPEN) {
        publicSocket.send("ping");
      }
    }, 3000);
  };
  publicSocket.onmessage = async function (event) {
    if (!event.data || event.data == "pong") {
      return;
    }
    const data = JSON.parse(event.data);

    if (data?.data) {
      let channel = data?.arg?.channel;
      let coinObj = coinBaseArr.find(
        (e) => e.instId == data.data[0].instId || e.instId == data.arg.instId,
      );
      if (!coinObj) {
        return;
      }
      if (channel == "mark-price") {
        coinObj.markPx = data.data[0].markPx;
        return;
      }
      if (channel == "tickers") {
        coinObj.askPx = data.data[0].askPx;
        coinObj.bidPx = data.data[0].bidPx;
        return;
      }
      if (channel == "funding-rate") {
        coinObj.fundingRate = data.data[0].fundingRate;
        coinObj.fundingTime = data.data[0].fundingTime;
        return;
      }
    }
  };
  publicSocket.onerror = function (err) {
    console.log("public socket error", err);
  };
  privateSocket.onerror = function (err) {
    console.log("business socket error", err);
  };

  // business订阅，订阅k线数据
  businessSocket = new WebSocket(businessWsUrl);
  businessSocket.onopen = function () {
    console.log("business socket is connected.");
    let msg = {
      op: "subscribe",
      args: coinBaseArr.map((e) => ({
        channel: "candle1s",
        instId: e.instId,
      })),
    };
    businessSocket.send(JSON.stringify(msg));
    setInterval(() => {
      if (businessSocket.readyState === WebSocket.OPEN) {
        businessSocket.send("ping");
      }
    }, 3000);
  };
  businessSocket.onmessage = async function (event) {
    if (!event.data || event.data == "pong") {
      return;
    }
    const data = JSON.parse(event.data);
    if (data?.arg?.channel == "candle1s" && data?.data) {
      let instId = data.arg.instId;
      let open = data.data[0][1];
      let high = data.data[0][2];
      let low = data.data[0][3];
      let close = data.data[0][4];
      let cha = high - low;
      let coinObj = coinBaseArr.filter((e) => e.instId == instId)[0];
      let pinSide = getPinSide(open, high, low, close);
      if (cha > coinObj.close10 && pinSide == "buy") {
        console.log("监控到插针", instId, cha, coinObj.close10);
        // 这里进行快速下单
        let orderMsg = {
          id: Date.now(),
          op: "order",
          args: [
            {
              side: pinSide,
              instId: instId,
              tdMode: "isolated",
              ordType: "market",
              sz: coinObj.minSz,
            },
          ],
        };
        privateSocket.send(JSON.stringify(orderMsg));
      }
    }
  };
  businessSocket.onerror = function (err) {
    console.log("business socket error", err);
  };
}

// 根据 K 线形态判断插针方向：逆着针的方向下单
// 返回 "buy" | "sell" | null
function getPinSide(open, high, low, close, minWickRatio = 0.6) {
  open = Number(open);
  high = Number(high);
  low = Number(low);
  close = Number(close);

  const range = high - low;
  if (!(range > 0)) return null;

  const upperWick = high - Math.max(open, close); // 上影线
  const lowerWick = Math.min(open, close) - low; // 下影线

  // 影线占整根K线的比例需足够大，说明价格已经被拉回来了，而不是单边行情
  if (lowerWick / range >= minWickRatio && lowerWick > upperWick) return "buy"; // 向下插针 -> 做多
  if (upperWick / range >= minWickRatio && upperWick > lowerWick) return "sell"; // 向上插针 -> 做空
  return null;
}

main();
