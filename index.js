// index.js
require('dotenv').config()
const ws = require("./ws");
const WebSocket = require("ws");
const sha256 = require("crypto-js/hmac-sha256");
const Base64 = require("crypto-js/enc-base64");
console.log('port: ', process.env.PORT)

const { instruments, tickers } = require("./okxapis")

let coinBaseArr = []; // 合约列表
let privateSocket, publicSocket, businessSocket;
    const publicWsUrl = "wss://ws.okx.com:8443/ws/v5/public";
    const privateWsUrl = "wss://ws.okx.com:8443/ws/v5/private";
    const businessWsUrl = "wss://ws.okx.com:8443/ws/v5/business";
const amount = 0.5; // 下单价值

// 小数位数，如 "0.01" -> 2, "1" -> 0
function decimalsOf(str) {
    const s = String(str);
    return s.includes('.') ? s.split('.')[1].length : 0;
}

// 1 张合约的名义价值：U 本位 = 价格 × ctVal；币本位 = ctVal（USD）
function perContractValue(coin) {
    const ctVal = Number(coin.ctVal);
    return coin.ctType === 'inverse' ? ctVal : Number(coin.basePrice) * ctVal;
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
function calcSzByValue(coin, targetValue, mode = 'round') {
    const lotSz = Number(coin.lotSz);
    const minSz = Number(coin.minSz);

    // 每一步（lotSz 张）对应的价值
    const stepValue = (perContractValue(coin) * lotSz) / Number(coin.lever);

    // 1e-9 防止浮点误差，如 29.999999999 被 floor 成 29
    const raw = targetValue / stepValue + 1e-9;
    const steps = mode === 'floor' ? Math.floor(raw) : Math.round(raw);
    const sz = steps * lotSz;

    if (sz < minSz - 1e-12) return null; // 指定价值不够最小下单量

    return {
        sz: sz.toFixed(decimalsOf(coin.lotSz)),   // 下单用字符串
        val: (sz * stepValue) / lotSz,            // 实际对应价值
    };
}

async function main() {
    coinBaseArr = await instruments();
    const coinTickers = await tickers();
    const tickerMap = new Map(coinTickers.map(t => [t.instId, t]));

    for (const coinBase of coinBaseArr) {
        const { instId, minSz, ctVal, lever } = coinBase;
        const ticker = tickerMap.get(instId);
        if (!ticker || !Number(ticker.askPx)) continue;   // 没行情的跳过

        coinBase.basePrice = ticker.askPx;
        coinBase.minSzVal = calcMinSzVal(coinBase);
    }
    // 示例：指定价值 10 USDT
    for (const coinBase of coinBaseArr) {
        if (!coinBase.basePrice) continue;
        const f = calcSzByValue(coinBase, 0.5, 'floor');   // 不超过
        coinBase.amountSz = f;    
    }
    coinBaseArr = coinBaseArr.filter(
      (e) => e.settleCcy == "USDT" && e.minSzVal < 0.5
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
      process.env.SECRETKEY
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
      })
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
        (e) => e.instId == data.data[0].instId || e.instId == data.arg.instId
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
  // business订阅，订阅k线数据
  privateSocket.onerror = function (err) {
    console.log("business socket error", err);
  };

}

main()