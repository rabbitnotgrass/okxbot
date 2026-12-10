const WebSocket = require("ws");
const sha256 = require("crypto-js/hmac-sha256");
const Base64 = require("crypto-js/enc-base64");

const publicWsUrl = "wss://ws.okx.com/ws/v5/public";
const privateWsUrl = "wss://ws.okx.com/ws/v5/private";
const businessWsUrl = "wss://ws.okx.com/ws/v5/business";


const nodemailer = require("nodemailer");


async function sendEmail(subject, html) {
  let options = {
        service: "qq",
        user: "2761775448@qq.com",
        pass: "bpffhvolhrzzdfhc",
        to: "okxreceive@163.com",
        subject,
        html,
      }
  try {
    const transporter = nodemailer.createTransport({
      service: options.service,
      auth: {
        user: options.user,
        pass: options.pass,
      },
    });

    const info = await transporter.sendMail({
      from: `"发件人名称" <${options.user}>`,
      to: options.to,
      subject: options.subject,
      html: options.html,
    });

    console.log("✅ 邮件发送成功：", info.messageId);
    return info;
  } catch (error) {
    console.error("❌ 邮件发送失败：", error.message);
    throw error;
  }
}




/**
 * 通用 WebSocket 管理器
 *
 * @param {Object} options
 * @param {string} options.name 连接名称
 * @param {string} options.url WebSocket 地址
 * @param {Function} options.onOpen 连接成功回调
 * @param {Function} options.onMessage 消息回调
 * @param {number} options.heartbeatMs 心跳间隔
 * @param {number} options.maxReconnectMs 最大重连间隔
 * @param {number} options.maxReconnectAttempts 最大重连次数，0 表示无限
 */
function createSocket({
  name = "socket",
  url,
  onOpen = () => {},
  onMessage = () => {},
  heartbeatMs = 20000,
  maxReconnectMs = 10000,
  maxReconnectAttempts = 0,
}) {
  if (!url) throw new Error("WebSocket url is required");

  let sock = null;
  let pingTimer = null;
  let pongTimer = null;
  let reconnectTimer = null;

  let retry = 0;
  let closed = false;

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

    close() {
      closed = true;

      clearTimers();

      if (sock) {
        const current = sock;
        sock = null;
        current.close();
      }

      console.log(`${name} socket manually closed`);
    },

    isOpen() {
      return !!sock && sock.readyState === WebSocket.OPEN;
    },

    getState() {
      if (!sock) return "CLOSED";

      const states = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"];

      return states[sock.readyState] || "UNKNOWN";
    },
  };

  function clearTimers() {
    clearTimeout(pingTimer);
    clearTimeout(pongTimer);
    clearTimeout(reconnectTimer);

    pingTimer = null;
    pongTimer = null;
    reconnectTimer = null;
  }

  function resetHeartbeat(socket) {
    clearTimeout(pingTimer);
    clearTimeout(pongTimer);

    pingTimer = setTimeout(() => {
      if (closed || sock !== socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }

      try {
        socket.send("ping");
      } catch (err) {
        console.error(`${name} ping error`, err);
        socket.terminate();
        return;
      }

      pongTimer = setTimeout(() => {
        if (sock !== socket) return;

        console.log(`${name} socket pong timeout, reconnecting...`);

        socket.terminate();
      }, heartbeatMs);
    }, heartbeatMs);
  }

  function connect() {
    if (closed) return;

    let socket;

    try {
      socket = new WebSocket(url);
    } catch (err) {
      console.error(`${name} socket create error`, err);
      scheduleReconnect();
      return;
    }

    sock = socket;

    socket.onopen = async () => {
      if (sock !== socket || closed) return;

      console.log(`${name} socket is connected.`);

      retry = 0;

      resetHeartbeat(socket);

      try {
        await onOpen(api);
      } catch (err) {
        console.error(`${name} socket onOpen error`, err);
      }
    };

    socket.onmessage = (event) => {
      if (sock !== socket || closed) return;

      resetHeartbeat(socket);

      const raw = event.data?.toString();

      if (!raw || raw === "pong") return;

      try {
        onMessage(raw, api);
      } catch (err) {
        console.error(`${name} socket onMessage error`, err);
      }
    };

    socket.onerror = (err) => {
      console.error(`${name} socket error`, err.message || err);
    };

    socket.onclose = (event) => {
      if (sock !== socket) return;

      sock = null;

      clearTimeout(pingTimer);
      clearTimeout(pongTimer);

      pingTimer = null;
      pongTimer = null;

      if (closed) return;

      console.log(`${name} socket closed (${event.code})`);

      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;

    if (maxReconnectAttempts > 0 && retry >= maxReconnectAttempts) {
      console.error(`${name} socket max reconnect attempts reached`);
      return;
    }

    const delay = Math.min(1000 * 2 ** retry, maxReconnectMs);

    retry++;

    console.log(`${name} socket reconnect in ${delay}ms, retry: ${retry}`);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  connect();

  return api;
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

function getPositionBar(createTime, now = Date.now()) {
  const start = Number(createTime);
  const startMs = start < 1e12 ? start * 1000 : start;
  const elapsed = Math.max(0, now - startMs);

  const bars = [
    { bar: "1m", ms: 60_000 },
    { bar: "5m", ms: 300_000 },
    { bar: "15m", ms: 900_000 },
    { bar: "1H", ms: 3_600_000 },
    { bar: "4H", ms: 14_400_000 },
    { bar: "1D", ms: 86_400_000 },
  ];

  // 优先选择能将K线数量控制在200根以内的最小周期
  const selected = bars.find((item) => elapsed / item.ms <= 200);

  return selected || bars[bars.length - 1];
}

/**
 * OKX USDT 本位逐仓做多强平价
 *
 * @param {Object} params
 * @param {number} params.openPx 开仓价格
 * @param {number} params.lever 杠杆
 * @param {number} params.amount 持仓数量
 * @param {number} params.addMargin 追加保证金
 * @param {number} params.mmr 维持保证金率
 * @param {number} params.feeRate 手续费率
 */
function calculateLongLiqPx(
  openPx,
  lever,
  amount,
  mmr,
  addMargin = 0,
  feeRate = 0.0005,
) {
  const margin = (amount * openPx) / Number(lever) + addMargin;

  return (margin - amount * openPx) / (amount * (mmr + feeRate - 1));
}

/**
 * 计算做多盈亏平衡价格
 * @param {number} openPx 开仓均价
 * @param {number} amount 持仓数量（币数，如 BTC 个数；若算张数需先乘以面值）
 * @param {number} openFeeRate 开仓手续费率（默认 Taker 0.05%）
 * @param {number} closeFeeRate 平仓手续费率（默认 Taker 0.05%）
 * @param {number} fundingCost 累计净支出资金费（USDT，收钱填负数）
 */
function calculateLongBreakEvenPx(
  openPx,
  amount = 1,
  openFeeRate = 0.0005,
  closeFeeRate = 0.0005,
  fundingCost = 0,
) {
  return (openPx * (1 + openFeeRate) + fundingCost / amount) / (1 - closeFeeRate);
}

/**
 * 计算做空盈亏平衡价格
 */
function calculateShortBreakEvenPx(
  openPx,
  amount = 1,
  openFeeRate = 0.0005,
  closeFeeRate = 0.0005,
  fundingCost = 0,
) {
  return (openPx * (1 - openFeeRate) - fundingCost / amount) / (1 + closeFeeRate);
}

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
const calcSzByValue = function calcSzByValue(coin, targetValue, mode = "floor") {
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


const BAR_TO_SECONDS = {
  "1m": 60,
  "3m": 180,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1H": 3600,
  "2H": 7200,
  "4H": 14400,
  "6H": 21600,
  "12H": 43200,
  "1D": 86400,
};

function normalizeCandle(candle) {
  if (Array.isArray(candle)) {
    const ts = Number(candle[0]);
    const open = Number(candle[1]);
    const high = Number(candle[2]);
    const low = Number(candle[3]);
    const close = Number(candle[4]);
    const volume = Number(candle[5] ?? 0);
    const amount = Number(candle[7] ?? candle[6] ?? volume * close);
    return {
      timestamp: new Date(ts < 1e12 ? ts * 1000 : ts).toISOString(),
      open,
      high,
      low,
      close,
      volume,
      amount,
    };
  }

  const rawTs = candle.timestamp ?? candle.ts;
  const parsedTs =
    typeof rawTs === "number"
      ? new Date(rawTs < 1e12 ? rawTs * 1000 : rawTs).toISOString()
      : new Date(rawTs).toISOString();

  const open = Number(candle.open ?? candle.o);
  const high = Number(candle.high ?? candle.h);
  const low = Number(candle.low ?? candle.l);
  const close = Number(candle.close ?? candle.c);
  const volume = Number(candle.volume ?? candle.vol ?? 0);
  const amount = Number(candle.amount ?? volume * close);

  return {
    timestamp: parsedTs,
    open,
    high,
    low,
    close,
    volume,
    amount,
  };
}

/**
 * 请求 Kronos 时序预测接口
 * @param {Object} params
 * @param {string} params.instId 合约 ID，如 "BTC-USDT-SWAP"
 * @param {string} [params.bar="1m"] K 线周期
 * @param {number} [params.lookback] 回看 K 线数量，默认取 candles.length
 * @param {number} [params.predLen=5] 预测未来 K 线根数
 * @param {number} [params.intervalSeconds] 周期秒数，默认按 bar 自动映射
 * @param {Array} params.candles K 线数组（支持对象或 OKX 原始数组）
 * @param {string} [params.url="http://47.85.162.52:8008/predict"] 预测接口地址
 * @param {number} [params.timeoutMs=15000] 请求超时毫秒数
 */
async function predictTrend({
  instId,
  bar = "1m",
  lookback,
  predLen = 5,
  intervalSeconds,
  candles = [],
  url = "http://47.85.162.52:8008/predict",
  timeoutMs = 15000,
}) {
  if (!instId) throw new Error("instId is required");
  if (!Array.isArray(candles) || candles.length === 0) {
    throw new Error("candles must be a non-empty array");
  }

  const normalizedCandles = candles.map(normalizeCandle);
  const actualLookback = lookback ?? normalizedCandles.length;
  const resolvedInterval =
    intervalSeconds ?? BAR_TO_SECONDS[bar] ?? 60;

  const payload = {
    instId,
    bar,
    lookback: actualLookback,
    pred_len: predLen,
    interval_seconds: resolvedInterval,
    candles: normalizedCandles.slice(-actualLookback),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Predict API HTTP ${res.status}: ${errText}`);
    }

    const data = await res.json();
    if (!data || data.success === false) {
      throw new Error(`Predict API failed: ${JSON.stringify(data)}`);
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}



module.exports = {
  createSocket,
  createLoginMessage,
  publicWsUrl,
  privateWsUrl,
  businessWsUrl,
  getPositionBar,
  calculateLongLiqPx,
  calcSzByValue,
  sendEmail,
  predictTrend
};
