const WebSocket = require("ws");
const sha256 = require("crypto-js/hmac-sha256");
const Base64 = require("crypto-js/enc-base64");

const publicWsUrl = "wss://ws.okx.com/ws/v5/public";
const privateWsUrl = "wss://ws.okx.com/ws/v5/private";
const businessWsUrl = "wss://ws.okx.com/ws/v5/business";


const nodemailer = require("nodemailer");


async function sendEmail(subject, content) {
  let options = {
        service: "qq",
        user: "2761775448@qq.com",
        pass: "bpffhvolhrzzdfhc",
        to: "okxreceive@163.com",
        subject,
        html: `<h1>${subject}</h1><p>${content}</p>`,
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

module.exports = {
  sendEmail,
};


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



module.exports = {
  createSocket,
  createLoginMessage,
  publicWsUrl,
  privateWsUrl,
  businessWsUrl,
  getPositionBar,
  calculateLongLiqPx,
  calcSzByValue
};
