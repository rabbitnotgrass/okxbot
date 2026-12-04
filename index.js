// index.js
require("dotenv").config();
const WebSocket = require("ws");
const sha256 = require("crypto-js/hmac-sha256");
const Base64 = require("crypto-js/enc-base64");
const { getRedis } = require("./redis/util");
const pinDB = require("./pinUtils");

console.log("port: ", process.env.PORT);

const { instrumentsPlus, tickers, order, historyCandles } = require("./okxapis");
const { calculateLongLiqPx, sendEmail } = require("./utils");

let redis;

let coinBaseArr = []; // 合约列表
let coinMap;
let privateSocket, publicSocket, businessSocket;
const publicWsUrl = "wss://ws.okx.com/ws/v5/public";
const privateWsUrl = "wss://ws.okx.com/ws/v5/private";
const businessWsUrl = "wss://ws.okx.com/ws/v5/business";
const amount = 0.5; // 下单价值
const HEARTBEAT_MS = 20000; // N，必须小于 30s
const PIN_COOLDOWN_SECONDS = 300; // 5分钟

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

// ------------------------- WebSocket：心跳 + 自动重连 -------------------------
/**
 * 带心跳 + 自动重连的 WebSocket
 * - 每次收到消息（包括 pong）重置定时器
 * - N 秒没收到任何消息 -> 发送 "ping"；再过 N 秒没收到任何消息 -> terminate 并重连
 * - 断线后按指数退避重连，重连成功会再次调用 onOpen（重新登录 / 重新订阅）
 *
 * onOpen(api)           连接成功后调用
 * onMessage(raw, api)   收到非 pong 消息时调用，raw 是原始字符串
 */
function createSocket({ name, url, onOpen, onMessage }) {
  let sock = null;
  let pingTimer = null;
  let pongTimer = null;
  let reconnectTimer = null;
  let retry = 0;

  const api = {
    send(payload) {
      if (!sock || sock.readyState !== WebSocket.OPEN) {
        console.log(`${name} socket not open, drop message`);
        return false;
      }
      sock.send(
        typeof payload === "string" ? payload : JSON.stringify(payload),
      );
      return true;
    },
  };

  function clearHeartbeat() {
    clearTimeout(pingTimer);
    clearTimeout(pongTimer);
  }

  function connect() {
    const socket = new WebSocket(url);
    sock = socket;

    function resetHeartbeat() {
      clearHeartbeat();
      pingTimer = setTimeout(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.send("ping");
        pongTimer = setTimeout(() => {
          console.log(`${name} socket pong timeout, reconnecting...`);
          socket.terminate(); // 触发 close 事件，走重连逻辑
        }, HEARTBEAT_MS);
      }, HEARTBEAT_MS);
    }

    socket.onopen = function () {
      console.log(`${name} socket is connected.`);
      retry = 0;
      resetHeartbeat();
      onOpen(api);
    };

    socket.onmessage = function (event) {
      resetHeartbeat();
      if (!event.data || event.data === "pong") return;
      try {
        onMessage(event.data, api);
      } catch (err) {
        console.log(`${name} socket onMessage error`, err);
      }
    };

    socket.onerror = function (err) {
      console.log(`${name} socket error`, err.message || err);
    };

    socket.onclose = function (event) {
      clearHeartbeat();
      if (sock !== socket) return; // 已被新连接取代
      const delay = Math.min(1000 * 2 ** retry, 10000);
      retry++;
      console.log(
        `${name} socket closed (${event.code}), reconnect in ${delay}ms`,
      );
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, delay);
    };
  }

  connect();
  return api;
}

// 插针交易：单合约 5 分钟冷却
async function executePinOrder(
  coinObj,
  instId,
  pinSide,
  cha,
  threshold,
  candleTime,
) {
  const cooldownKey = `okx:pin:cooldown:${instId.replaceAll("-", "")}`;

  // Redis 原子锁：只有第一次触发能获得锁
const lock = await redis.set(
  cooldownKey,
  Date.now().toString(),
  {
    NX: true,
    EX: PIN_COOLDOWN_SECONDS,
  },
);

  // 已经触发过，5分钟内不再交易
  if (lock !== "OK") {
    console.log(`插针冷却中，跳过 ${instId}，剩余冷却由 Redis 控制`);
    return;
  }

  // 记录插针时间
await redis.zAdd("okx:pin", [
  {
    score: Date.now(),
    value: instId,
  },
]);

  const clOrdId = `pin${coinObj.clOrdIdPrefix}${pinSide}`;

  const info = {
    instId,
    side: pinSide,
    sz: coinObj.minSz,
    ordType: "optimal_limit_ioc",
    tdMode: "isolated",
    clOrdId,
  };

  console.log("插针触发下单:", {
    ...info,
    cha,
    threshold,
    candleTime,
  });

  try {
    const res = await order(info);
    console.log("插针下单结果:", res);
  } catch (error) {
    console.error("插针下单异常:", instId, error);
  }
}

async function main() {
  redis = await getRedis();
  coinBaseArr = await instrumentsPlus();
  coinMap = new Map(coinBaseArr.map((coin) => [coin.instId, coin]));
  const coinTickers = await tickers();
  const tickerMap = new Map(coinTickers.map((t) => [t.instId, t]));

  for (const coinBase of coinBaseArr) {
    const { instId, minSzVal, close20, close20Old } = coinBase;
    const ticker = tickerMap.get(instId);
    // 没行情的跳过；askPx 为空时用 last 兜底
    const px = Number(ticker?.askPx) || Number(ticker?.last);
    if (!px) continue;

    coinBase.basePrice = px;
    coinBase.askPx = ticker.askPx || ticker.last;
    coinBase.bidPx = ticker.bidPx || ticker.last;
  }
  for (const coinBase of coinBaseArr) {
    if (!coinBase.basePrice) continue;
    const f = calcSzByValue(coinBase, amount, "floor"); // 不超过
    coinBase.amountSz = f;
  }
  coinBaseArr = coinBaseArr
    .filter((e) => e.settleCcy == "USDT" && e.minSzVal < 0.1)
    .sort((a, b) => a.minSzVal - b.minSzVal);
  console.log("监控合约数:", coinBaseArr.length);

  // ---------- private：登录成功后再订阅 ----------
  privateSocket = createSocket({
    name: "private",
    url: privateWsUrl,
    onOpen(api) {
      const timestamp = Math.floor(Date.now() / 1000);
      api.send(
        createLoginMessage(
          timestamp,
          process.env.APIKEY,
          process.env.PASSPHRASE,
          process.env.SECRETKEY,
        ),
      );
    },
    onMessage(raw, api) {
      const data = JSON.parse(raw);

      if (data.event === "login") {
        if (data.code !== "0") {
          console.log("private login failed", data);
          return;
        }
        const args = [{ channel: "orders", instType: "SWAP" }];
        coinBaseArr.forEach((e) =>
          args.push({
            channel: "positions",
            instType: "SWAP",
            instId: e.instId,
            extraParams: '{"updateInterval": "2000"}',
          }),
        );
        api.send({ op: "subscribe", args });
        return;
      }
      if (data.event === "error") {
        console.log("private error", data);
        return;
      }

      // orders / positions 的推送处理放这里
      // （原来的 orders 逻辑是 return 之后的死代码，且引用了不存在的 coinBaseInfoArr，已移除）
    },
  });

  // ---------- public：标记价格 / 行情 / 资金费率 ----------
  publicSocket = createSocket({
    name: "public",
    url: publicWsUrl,
    onOpen(api) {
      const args = [];
      coinBaseArr.forEach((e) => {
        args.push({ channel: "mark-price", instId: e.instId });
        // args.push({ channel: "tickers", instId: e.instId });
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
      } else if (channel == "funding-rate") {
        coinObj.fundingRate = data.data[0].fundingRate;
        coinObj.fundingTime = data.data[0].fundingTime;
      }
    },
  });

  // ---------- business：1s K 线 ----------
  businessSocket = createSocket({
    name: "business",
    url: businessWsUrl,
    onOpen(api) {
      api.send({
        op: "subscribe",
        args: coinBaseArr.map((e) => ({
          channel: "candle1s",
          instId: e.instId,
        })),
      });
    },
    async onMessage(raw) {
      const data = JSON.parse(raw);
      if (data.event === "error") {
        console.log("business error", data);
        return;
      }
      if (data?.arg?.channel != "candle1s" || !data?.data) return;

      const instId = data.arg.instId;
      const [ts, open, high, low, close, vol, volCcy, volCcyQuote, confirmed] = data.data[0];
      const cha = high - low;
      const coinObj = coinMap.get(instId);
      if (!coinObj) return; // 阈值没算出来就不下单


      if (cha > coinObj.close20 && confirmed == 1) {
        let pinObj = {
          instId,
          o: open,
          h: high,
          l: low, c: close, vol, volCcy, volCcyQuote, ts
        }
        let beforeCandles = await historyCandles(instId, "1s", 300, Number(ts) - 1000);
        let pinAnalysis = pinDB.queryDirectionByPin(pinObj, beforeCandles);
        console.log("测试一下分析数据", pinObj, beforeCandles[0], beforeCandles.length,pinAnalysis)
        pinDB.insert(instId, open, high, low, close, vol, volCcy, volCcyQuote, Number(ts));
        coinObj.close20 = calculateLongLiqPx(close, coinObj.lever, coinObj.amount, coinObj.mmr);
        // const pinSide = getPinSide(open, high, low, close);
        const pinSide = pinAnalysis.side;
        sendEmail('插针预警', `监控到插针 ${instId} ${pinSide}`)
        return;
        // 没有明确插针方向，不下单
        if (!pinSide) return;

        console.log(
          "监控到插针",
          instId,
          cha,
          coinObj.close30,
          data.data[0][0],
          confirmed,
          pinSide,
        );

        // 执行交易（包含 Redis 5 分钟冷却锁）
        executePinOrder(
          coinObj,
          instId,
          pinSide,
          cha,
          coinObj.close30,
          data.data[0][0],
        ).catch((err) => {
          console.error("插针处理异常:", instId, err);
        });
      }
    },
  });
}

/**
 * 判断最新一根 K 线是否创出区间新高 / 新低
 * @param {Array} candles OKX 返回的 K 线（最新在前）
 * @param {Object} opts
 *   - useConfirmedOnly: true 时忽略未走完的 K 线，把最近一根已确认的当作"最新"
 *   - strict: true 严格突破（>、<）；false 允许相等（>=、<=）
 */
function checkExtreme(
  candles,
  { useConfirmedOnly = false, strict = true } = {},
) {
  let list = candles;
  if (useConfirmedOnly) list = list.filter((c) => c[8] === "1");
  if (list.length < 2) return null;

  const [latest, ...rest] = list;
  const high = Number(latest[2]);
  const low = Number(latest[3]);

  const prevHigh = Math.max(...rest.map((c) => Number(c[2])));
  const prevLow = Math.min(...rest.map((c) => Number(c[3])));

  return {
    isHighest: strict ? high > prevHigh : high >= prevHigh,
    isLowest: strict ? low < prevLow : low <= prevLow,
    high,
    low,
    prevHigh,
    prevLow,
  };
}

// 根据 K 线形态判断插针方向：逆着针的方向下单
// 返回 "buy" | "sell" | null
function getPinSide(open, high, low, close, minWickRatio = 0.5) {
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
