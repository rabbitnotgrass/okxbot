// ==UserScript==
// @name         OKX → Upstash
// @namespace    http://tampermonkey.net/
// @version      2026-11-07
// @description  在 OKX 合约交易页读写 Upstash Redis，并在左下角显示新高/新低面板
// @author       You
// @match        https://www.okx.com/zh-hans/trade-swap/**
// @require      https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.2.0/crypto-js.min.js
// @icon         https://www.google.com/s2/favicons?sz=64&domain=okx.com
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      amused-chimp-194628.upstash.io
// ==/UserScript==

(function () {
  "use strict";
  const audio = new Audio(
    "https://cdn.pixabay.com/audio/2024/02/26/audio_1c1a67aa4e.mp3",
  );

  const okxApiUrlBase = "https://www.okx.com/api/v5";
  const apiKey = "dc1b870d-1ff8-4635-ae55-5d4d6056770b";
  const secretKey = "DA46FDB10EC60698F43BC13B661BD93D";
  const passphrase = "ouyi123$A";
  const privateWsUrl = "wss://ws.okx.com/ws/v5/private";
  const process = {
    env: {
      APIKEY: apiKey,
      PASSPHRASE: passphrase,
      SECRETKEY: secretKey,
    },
  };

  let instruments = [];
  let coinMap;

  // 固定队列长度
  const QUEUE_LENGTH = 10;
  const QUEUE_CHECK_LENGTH = 5;
  const DIFF_THRESHOLD = 0.15;
  const positionQueues = new Map();

  // ==================== 核心监控 ====================

  function monitorPosition(position) {
    const { instId } = position;
    const ratio = Number(position.uplRatio);

    // 获取或创建队列
    let monitor = positionQueues.get(instId);

    if (!monitor) {
      monitor = {
        samples: [],
        lastTriggeredDirection: null,
      };

      positionQueues.set(instId, monitor);
    }

    const queue = monitor.samples;

    // 1. 加入最新收益率
    queue.push(ratio);

    // 2. 超过固定长度，删除最早的数据
    if (queue.length > QUEUE_LENGTH) {
      queue.shift();
    }

    // 队列未满，不进行判断
    if (queue.length < QUEUE_CHECK_LENGTH) {
      return;
    }

    // 3. 找出最高值、最低值及其位置
    let maxValue = queue[0];
    let minValue = queue[0];

    let maxIndex = 0;
    let minIndex = 0;

    for (let i = 1; i < queue.length; i++) {
      if (queue[i] > maxValue) {
        maxValue = queue[i];
        maxIndex = i;
      }

      if (queue[i] < minValue) {
        minValue = queue[i];
        minIndex = i;
      }
    }

    // 4. 计算最高和最低收益率的差值
    const diff = maxValue - minValue;

    // 5. 未达到阈值，重置触发状态
    if (diff < DIFF_THRESHOLD) {
      monitor.lastTriggeredDirection = null;
      return;
    }

    // 6. 根据最高值和最低值的先后顺序判断方向
    let direction;

    if (maxIndex < minIndex) {
      direction = "high-to-low";
    } else {
      direction = "low-to-high";
    }

    // 7. 同一个方向持续满足条件，只输出一次
    if (monitor.lastTriggeredDirection === direction) {
      return;
    }

    monitor.lastTriggeredDirection = direction;

    // 8. 输出一句话
    const diffPercent = (diff * 100).toFixed(4);

    const message =
      direction === "high-to-low"
        ? `${instId} 收益率由高到低，最高 ${(maxValue * 100).toFixed(
            4,
          )}%，最低 ${(minValue * 100).toFixed(
            4,
          )}%，差值 ${diffPercent} 个百分点。`
        : `${instId} 收益率由低到高，最低 ${(minValue * 100).toFixed(
            4,
          )}%，最高 ${(maxValue * 100).toFixed(
            4,
          )}%，差值 ${diffPercent} 个百分点。`;

    console.log(message);
    if (direction == "low-to-high") {
      audio.play();
      // positionQueues.delete(instId);
    }
  }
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
          socket.close();
          return;
        }

        pongTimer = setTimeout(() => {
          if (sock !== socket) return;

          console.log(`${name} socket pong timeout, reconnecting...`);

          socket.close();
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

        const raw = event.data;

        if (!raw || raw === "pong") {
          resetHeartbeat(socket);
          return;
        }

        resetHeartbeat(socket);

        try {
          onMessage(raw, api);
        } catch (err) {
          console.error(`${name} socket onMessage error`, err);
        }
      };

      socket.onerror = (err) => {
        console.error(`${name} socket error`, err);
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

  function signMessage(timestamp, method, requestPath, body, secretKey) {
    const message = timestamp + method + requestPath + body;

    return CryptoJS.HmacSHA256(message, secretKey).toString(
      CryptoJS.enc.Base64,
    );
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

  function calculateKlineHighLow(data) {
    if (!Array.isArray(data) || data.length === 0) {
      return {
        highest: null,
        lowest: null,
      };
    }

    let highest = null;
    let lowest = null;

    for (const item of data) {
      if (!Array.isArray(item) || item.length < 5) continue;

      const timestamp = Number(item[0]);
      const high = Number(item[2]);
      const low = Number(item[3]);

      if (
        !Number.isFinite(timestamp) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low)
      ) {
        continue;
      }

      if (!highest || high > highest.price) {
        highest = {
          price: high,
          timestamp,
          time: new Date(timestamp).toLocaleString("zh-CN"),
        };
      }

      if (!lowest || low < lowest.price) {
        lowest = {
          price: low,
          timestamp,
          time: new Date(timestamp).toLocaleString("zh-CN"),
        };
      }
    }

    return {
      highest,
      lowest,
    };
  }

  function formatTimeDiff(startTime, endTime = Date.now()) {
    let diff = Math.abs(Number(endTime) - Number(startTime));

    if (!Number.isFinite(diff)) return null;

    const days = Math.floor(diff / 86400000);
    diff %= 86400000;

    const hours = Math.floor(diff / 3600000);
    diff %= 3600000;

    const minutes = Math.floor(diff / 60000);
    diff %= 60000;

    const seconds = Math.floor(diff / 1000);

    const result = [];

    if (days) result.push(`${days}天`);
    if (hours) result.push(`${hours}时`);
    if (minutes) result.push(`${minutes}分`);
    if (seconds) result.push(`${seconds}秒`);

    return result.length ? result.slice(0, 2).join("") : "不足1秒";
  }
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

  function valueToSz(inst, valueUsdt, price) {
    const ctSize = inst.ctVal * parseFloatinst.ctMult;

    let sz = (valueUsdt * inst.lever) / (ctSize * price);
    sz = Math.floor(sz / inst.lotSz + 1e-9) * inst.lotSz; // 1e-9 防止浮点误差少算一格
    if (sz < inst.minSz) return null;

    return sz.toFixed(decimals(inst.lotSz)); // OKX 的 sz 要传字符串，且精度别超过 lotSz
  }

  async function baseReq(apiUrl, info, method = "POST") {
    let timestamp = new Date().toISOString();
    const body = JSON.stringify(info);
    let message = timestamp + method + "/api/v5" + apiUrl;
    if (method == "POST") {
      message += body;
    }
    const hmac = CryptoJS.HmacSHA256(message, secretKey);
    const signature = hmac.toString(CryptoJS.enc.Base64);
    let resp = await fetch(`${okxApiUrlBase}${apiUrl}`, {
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "OK-ACCESS-KEY": apiKey,
        "OK-ACCESS-PASSPHRASE": passphrase,
        "OK-ACCESS-SIGN": signature,
        "OK-ACCESS-TIMESTAMP": timestamp,
      },
      body: method === "POST" ? body : undefined,
      method,
    });
    let jsonResp = await resp.json();
    return jsonResp.data;
  }

  const publicInstruments = async function publicInstruments() {
    let resp = await fetch(`${okxApiUrlBase}/public/instruments?instType=SWAP`);
    let jsonResp = await resp.json();
    return jsonResp.data;
  };

  const publicPriceLimit = async function publicPriceLimit(instId) {
    let resp = await fetch(
      `${okxApiUrlBase}/public/price-limit?instId=${instId}`,
    );
    let jsonResp = await resp.json();
    return jsonResp.data;
  };

  const marketTicker = async function marketTicker(instId) {
    let resp = await fetch(`${okxApiUrlBase}/market/ticker?instId=${instId}`);
    let jsonResp = await resp.json();
    console.log("market ticker", jsonResp);
    return jsonResp.data;
  };

  const marketTickers = async function marketTickers() {
    let resp = await fetch(`${okxApiUrlBase}/market/tickers?instType=SWAP`);
    let jsonResp = await resp.json();
    console.log("market tickers", jsonResp);
    return jsonResp.data;
  };

  const okxApiUrlArr = [
    "https://www.okx.com/api/v5/market/candles",
    "https://www.okx.com/priapi/v5/market/candles",
    "https://www.okx.com/api/v5/market/history-candles",
    "https://www.okx.com/priapi/v5/market/history-candles",
  ];
  let currentIndex = 0;

  const candles = async function candles(
    instId = "ETH-USDT-SWAP",
    bar = "1m",
    limit = 300,
  ) {
    let resp = await fetch(
      `${okxApiUrlBase}/market/candles?instId=${instId}&bar=${bar}&limit=${limit}`,
    );
    let jsonResp = await resp.json();
    console.log("candles", jsonResp);
    return jsonResp.data;
  };

  const historyCandles = async function historyCandles(
    instId = "ETH-USDT-SWAP",
    bar = "1m",
    limit = 300,
    before = Date.now() - 1000 * 60 * 60,
  ) {
    currentIndex = (currentIndex + 1) % okxApiUrlArr.length;
    let resp = await fetch(
      `${okxApiUrlArr[currentIndex]}?instId=${instId}&bar=${bar}&limit=${limit}&before=${before}`,
    );
    let jsonResp = await resp.json();
    return jsonResp.data;
  };

  function decimals(numStr) {
    const s = String(numStr);
    const i = s.indexOf(".");
    return i < 0 ? 0 : s.length - i - 1;
  }

  const instrumentsPlus = async function instruments() {
    const instruments = await publicInstruments();
    const tickers = await marketTickers();
    const lastMap = new Map(tickers.map((t) => [t.instId, parseFloat(t.last)]));
    return instruments.map((e) => {
      const price = lastMap.get(e.instId) || 0;
      const minSzVal = (e.minSz * e.ctVal * e.ctMult * price) / e.lever;
      const dp = decimals(e.tickSz);
      return {
        ...e,
        price, // 最新成交价
        dp,
        minValue: minSzVal, // 最小下单量价值(USDT)
        close20: (price * 0.2) / e.lever, // 20% 收盘价
        close50: (price * 0.5) / e.lever, // 50% 收盘价
        close100: (price * 1) / e.lever, // 100% 收盘价
      };
    });
  };

  const positionTiers = async function positionTiers(
    instFamily = "ETH-USDT",
    instId = "ETH-USDT-SWAP",
  ) {
    let resp = await baseReq(
      `/public/position-tiers?instFamily=${instFamily}&instId=${instId}&instType=SWAP&tdMode=isolated`,
    );
    return resp;
  };

  const tradeOrder = async function tradeOrder(info) {
    let resp = await baseReq("/trade/order", info);
    return resp;
  };

  const tradeBatchOrders = async function tradeOrder(info) {
    let resp = await baseReq("/trade/batch-orders", info);
    return resp;
  };
  const tradeCancelOrder = async function tradeCancelOrder(info) {
    let resp = await baseReq("/trade/cancel-order", info);
    return resp;
  };

  const accountPositions = async function accountPositions() {
    let resp = await baseReq(
      "/account/positions?instType=SWAP",
      undefined,
      "GET",
    );
    return resp;
  };

  const closePosition = async function closePosition(instId) {
    return baseReq("/trade/close-position", { instId, mgnMode: "isolated" });
  };

  const instIdNavigate = async function instIdNavigate(
    instId = "ETH-USDT-SWAP",
  ) {
    const instInfo = coinMap.get(instId);
    const clOrdId = `${instId.replaceAll("-", "")}nav`;
    const info = {
      instId,
      side: "buy",
      px: instInfo.tickSz,
      sz: instInfo.minSz,
      ordType: "limit",
      tdMode: "isolated",
      clOrdId,
    };
    await tradeOrder(info);
    await sleep(500);
    const btnElements = document.querySelectorAll(
      "button.okui-plain-button.table-item-title.inst-name.link",
    );

    const btnElement = Array.from(btnElements).find((e) => {
      const textContent = e.textContent.trim();
      console.log(textContent, instInfo.webTextContent);
      return textContent == instInfo.webTextContent;
    });
    btnElement.click();
    setTimeout(() => {
      tradeCancelOrder({ instId, clOrdId });
    }, 2500);
  };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const UPSTASH_URL = "https://amused-chimp-194628.upstash.io";
  const UPSTASH_TOKEN =
    "gQAAAAAAAvhEAAIgcDE0MjJlM2MzOWRlNjI0MDUyYTgxMTY1ZDkyMmQwZjA4NQ"; // 建议先 Rotate 旧 token，再填新的

  /**
   * 通用命令：POST 一个 JSON 数组，如 ["ZADD", "okx:pin", 123, "BTC-USDT-SWAP"]
   * 返回 Upstash 的 result 字段
   */
  function upstashCmd(args) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: UPSTASH_URL,
        headers: {
          Authorization: `Bearer ${UPSTASH_TOKEN}`,
          "Content-Type": "application/json",
        },
        data: JSON.stringify(args),
        timeout: 10000,
        onload(res) {
          let body;
          try {
            body = JSON.parse(res.responseText);
          } catch {
            return reject(new Error(`HTTP ${res.status}: ${res.responseText}`));
          }
          if (res.status >= 200 && res.status < 300 && !body.error) {
            resolve(body.result);
          } else {
            reject(new Error(body.error || `HTTP ${res.status}`));
          }
        },
        onerror: () => reject(new Error("network error")),
        ontimeout: () => reject(new Error("timeout")),
      });
    });
  }

  // WITHSCORES 返回扁平数组 [m1, s1, m2, s2...]，转成 [{member, score}]
  function pairUp(flat) {
    const out = [];
    for (let i = 0; i < flat.length; i += 2) {
      out.push({ member: flat[i], score: Number(flat[i + 1]) });
    }
    return out;
  }

  // ---------------- 基础 ----------------
  const upstashSet = (key, value) => upstashCmd(["SET", key, value]);
  const upstashGet = (key) => upstashCmd(["GET", key]);

  // ---------------- ZSET ----------------
  const zadd = (key, score, member) => upstashCmd(["ZADD", key, score, member]);

  async function zrange(key, start = 0, stop = -1, withScores = true) {
    const args = ["ZRANGE", key, start, stop];
    if (withScores) args.push("WITHSCORES");
    const r = await upstashCmd(args);
    return withScores ? pairUp(r) : r;
  }

  async function zrevrange(key, start = 0, stop = -1, withScores = true) {
    const args = ["ZREVRANGE", key, start, stop];
    if (withScores) args.push("WITHSCORES");
    const r = await upstashCmd(args);
    return withScores ? pairUp(r) : r;
  }

  async function zrangebyscore(key, min, max, withScores = true) {
    const args = ["ZRANGEBYSCORE", key, min, max];
    if (withScores) args.push("WITHSCORES");
    const r = await upstashCmd(args);
    return withScores ? pairUp(r) : r;
  }

  const zcard = (key) => upstashCmd(["ZCARD", key]);

  async function zscore(key, member) {
    const r = await upstashCmd(["ZSCORE", key, member]);
    return r == null ? null : Number(r);
  }

  const zrem = (key, member) => upstashCmd(["ZREM", key, member]);

  const zremrangebyscore = (key, min, max) =>
    upstashCmd(["ZREMRANGEBYSCORE", key, min, max]);

  // ---------------- 暴露到控制台 ---------------- await upstash.zrevrange("okx:pin", 0, 9);
  unsafeWindow.upstash = {
    cmd: upstashCmd,
    set: upstashSet,
    get: upstashGet,
    zadd,
    zrange,
    zrevrange,
    zrangebyscore,
    zcard,
    zscore,
    zrem,
    zremrangebyscore,
    marketTicker,
    publicPriceLimit,
    tradeOrder,
    tradeBatchOrders,
    tradeCancelOrder,
    publicInstruments,
    accountPositions,
    closePosition,
    instIdNavigate,
    positionTiers,
    instrumentsPlus,
    marketTickers,
    candles,
    createSocket,
    historyCandles,
  };

  // ======================================================================
  //                          左下角面板：新高 / 新低
  // ======================================================================
  const LOWHIGH_KEY = "okx:lowhigh:1s";
  const WINDOW_KEYS = ["1s300", "1s180", "1s120", "1s60", "1s40", "1s20"]; // 优先级：从高到低

  /**
   * 排序：1m300 → 1m120 → 1m60 → 1m30 依次比较，
   * 值不为 0（创新高 1 / 新低 -1 / 2）的排前面，再按 instId 稳定排序
   */
  function sortItems(list) {
    const hit = (v) => (v !== 0 && v != null ? 1 : 0);
    return [...list].sort((a, b) => {
      for (const k of WINDOW_KEYS) {
        const d = hit(b[k]) - hit(a[k]);
        if (d) return d;
      }
      return String(a.instId).localeCompare(String(b.instId));
    });
  }

  function injectStyle() {
    const style = document.createElement("style");
    const css = `
      #lh-panel {
        position: fixed; left: 16px; bottom: 16px; z-index: 99999;
        width: 620px; max-width: calc(100vw - 32px);
        background: rgba(20, 22, 28, 0.96); color: #e6e8ee;
        border: 1px solid rgba(255,255,255,0.08); border-radius: 12px;
        box-shadow: 0 8px 28px rgba(0,0,0,0.45);
        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", Roboto, sans-serif;
        backdrop-filter: blur(8px);
        overflow: hidden;
      }
      #lh-panel * { box-sizing: border-box; }
      #lh-panel .lh-head {
        display: flex; align-items: center; justify-content: space-between;
        padding: 10px 12px; cursor: pointer; user-select: none;
        background: rgba(255,255,255,0.03);
        border-bottom: 1px solid rgba(255,255,255,0.06);
      }
      #lh-panel .lh-title { font-weight: 600; font-size: 14px; display: flex; align-items: center; gap: 8px; }
      #lh-panel .lh-count {
        font-size: 11px; padding: 1px 8px; border-radius: 10px;
        background: rgba(98,126,255,0.18); color: #9db0ff;
      }
      #lh-panel .lh-toggle { color: #8b90a0; font-size: 12px; }
      #lh-panel .lh-body { padding: 10px 12px 12px; }
      #lh-panel.collapsed .lh-body { display: none; }
      /* 折叠时变成左右两侧的竖向窄条 */
#lh-panel.collapsed {
  width: 40px;
  max-width: 40px;
}

#lh-panel.collapsed .lh-head {
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 12px 6px;
  border-bottom: none;
}

#lh-panel.collapsed .lh-title,
#lh-panel.collapsed .lh-toggle {
  writing-mode: vertical-rl;
  white-space: nowrap;
}

#lh-panel.collapsed .lh-title {
  gap: 4px;
}

#lh-panel.collapsed .lh-count {
  writing-mode: horizontal-tb;
}
      #lh-panel .lh-bar { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
      #lh-panel .lh-status { font-size: 12px; color: #8b90a0; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #lh-panel .lh-status.err { color: #ff6b6b; }
      #lh-panel .lh-btn {
        border: none; cursor: pointer; border-radius: 6px; padding: 5px 12px;
        font-size: 12px; color: #fff; background: #3b6cff; transition: all .15s;
      }
      #lh-panel .lh-btn:hover { background: #5580ff; }
      #lh-panel .lh-btn:active { transform: scale(0.96); }
      #lh-panel .lh-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      #lh-panel .lh-btn.ghost {
        background: transparent; color: #9db0ff; border: 1px solid rgba(157,176,255,0.4);
        padding: 2px 10px;
      }
      #lh-panel .lh-btn.ghost:hover { background: rgba(157,176,255,0.15); }
      #lh-panel .lh-btn.lh-buy {
  background: transparent; color: #1fd68f; border: 1px solid rgba(31,214,143,0.5);
  padding: 2px 10px; margin-left: 4px;
}
#lh-panel .lh-btn.lh-buy:hover { background: rgba(31,214,143,0.18); }
#lh-panel .lh-btn.lh-sell {
  background: transparent; color: #ff6b6d; border: 1px solid rgba(255,107,109,0.5);
  padding: 2px 10px; margin-left: 4px;
}
#lh-panel .lh-btn.lh-sell:hover { background: rgba(255,107,109,0.18); }
#lh-panel .lh-status.ok { color: #1fd68f; }
      #lh-panel .lh-wrap {
        max-height: 520px; overflow: auto;
        border: 1px solid rgba(255,255,255,0.06); border-radius: 8px;
      }
      #lh-panel .lh-wrap::-webkit-scrollbar { width: 6px; height: 6px; }
      #lh-panel .lh-wrap::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.18); border-radius: 3px; }
      #lh-panel table { width: 100%; border-collapse: collapse; }
      #lh-panel thead th {
        position: sticky; top: 0; z-index: 1;
        background: #1d2029; color: #8b90a0; font-weight: 500; font-size: 12px;
        padding: 7px 8px; text-align: center; white-space: nowrap;
        border-bottom: 1px solid rgba(255,255,255,0.08);
      }
      #lh-panel thead th:first-child, #lh-panel tbody td:first-child { text-align: left; padding-left: 12px; }
      #lh-panel tbody td {
        padding: 6px 8px; text-align: center; white-space: nowrap;
        border-bottom: 1px solid rgba(255,255,255,0.04);
      }
      #lh-panel tbody tr:hover { background: rgba(255,255,255,0.05); }
      #lh-panel tbody tr:last-child td { border-bottom: none; }
      #lh-panel .lh-inst { font-weight: 600; letter-spacing: .2px; }
      #lh-panel .lh-inst small { color: #6f7487; font-weight: 400; margin-left: 2px; }
      #lh-panel .lh-tag {
        display: inline-block; min-width: 22px; padding: 1px 6px; border-radius: 4px;
        font-size: 12px; font-weight: 600;
      }
      #lh-panel .lh-up { background: rgba(0,201,123,0.16); color: #1fd68f; }
      #lh-panel .lh-down { background: rgba(255,77,79,0.16); color: #ff6b6d; }
      #lh-panel .lh-both { background: rgba(255,180,0,0.16); color: #ffc53d; }
      #lh-panel .lh-none { color: #4b5063; }
      #lh-panel .lh-empty { padding: 24px 0; text-align: center; color: #6f7487; }
      #pos-panel .pos-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

#pos-panel .pos-toolbar .lh-btn {
  white-space: nowrap;
}
    `;
    style.textContent =
      css +
      css.replaceAll("#lh-panel", "#pos-panel") +
      css.replaceAll("#lh-panel", "#pin-panel") +
      `
  #pos-panel { left: auto; right: 16px; width: 840px; }
  #pos-panel .lh-status { max-width: 460px; }
  #pin-panel { left: auto; right: 16px; bottom: auto; top: 16px; width: 420px; }
  #pin-panel .lh-status { max-width: 260px; }
  #pin-panel .lh-wrap { max-height: 280px; }
    /* 折叠位置：新高新低在左下，持仓在右下，Pin 在右上 */
  #lh-panel.collapsed {
    left: 0;
    right: auto;
    bottom: 16px;
    top: auto;
  }

  #pos-panel.collapsed {
    left: auto;
    right: 0;
    bottom: 16px;
    top: auto;
  }

  #pin-panel.collapsed {
    left: auto;
    right: 0;
    top: 16px;
    bottom: auto;
  }
`;
    document.head.appendChild(style);
  }

  function tagHtml(v) {
    if (v === 1) return '<span class="lh-tag lh-up">↑</span>';
    if (v === -1) return '<span class="lh-tag lh-down">↓</span>';
    if (v === 2) return '<span class="lh-tag lh-both">↕</span>';
    return '<span class="lh-none">-</span>';
  }

  function escapeHtml(s) {
    return String(s).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  }

  async function quickLimitOrder(instId, side) {
    const inst = coinMap.get(instId);
    if (!inst) return console.error("未找到合约:", instId);
    // const ticker = (await marketTicker(instId))?.[0];
    // const px = side === "buy" ? ticker?.bidPx : ticker?.askPx; // 买一 / 卖一
    // if (!px) throw new Error("获取买一/卖一价失败");

    const clOrdId = `${instId.replaceAll("-", "")}`;
    const sz = inst.minSz;
    const info = {
      instId,
      side,

      sz,
      ordType: "optimal_limit_ioc",
      tdMode: "isolated",
      clOrdId,
    };
    const res = await tradeOrder(info);
    setTimeout(() => {
      tradeCancelOrder({ instId, clOrdId })
        .then((r) => console.log("撤单结果", r))
        .catch((e) => console.error("撤单失败", e));
    }, 3000);
  }

  function createPanel() {
    injectStyle();

    const panel = document.createElement("div");
    panel.id = "lh-panel";
    panel.innerHTML = `
      <div class="lh-head">
        <div class="lh-title">新高 / 新低监控 <span class="lh-count">0</span></div>
        <div class="lh-toggle">收起 ▾</div>
      </div>
      <div class="lh-body">
        <div class="lh-bar">
          <span class="lh-status">未加载</span>
          <button class="lh-btn lh-order">一键下单</button>
          <button class="lh-btn lh-refresh">刷新</button>
        </div>
        <div class="lh-wrap">
          <table>
            <thead>
              <tr>
                <th>合约</th>
                ${WINDOW_KEYS.map((k) => `<th>${k}</th>`).join("")}
                <th>操作</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    const $ = (sel) => panel.querySelector(sel);
    const tbody = $("tbody");
    const statusEl = $(".lh-status");
    const countEl = $(".lh-count");
    const refreshBtn = $(".lh-refresh");
    const orderBtn = $(".lh-order");
    const toggleEl = $(".lh-toggle");

    // 折叠 / 展开
    $(".lh-head").addEventListener("click", () => {
      const collapsed = panel.classList.toggle("collapsed");
      toggleEl.textContent = collapsed ? "展开 ▸" : "收起 ▾";
    });

    function render(list) {
      countEl.textContent = list.length;
      if (!list.length) {
        tbody.innerHTML =
          '<tr><td colspan="6" class="lh-empty">暂无数据</td></tr>';
        return;
      }
      tbody.innerHTML = list
        .map((it) => {
          const base = String(it.instId)
            .replace(/-USDT-SWAP$/, "")
            .slice(0, 4);
          return `
            <tr data-inst="${escapeHtml(it.instId)}">
              <td class="lh-inst">${escapeHtml(base)}<small></small></td>
              ${WINDOW_KEYS.map((k) => `<td>${tagHtml(it[k])}</td>`).join("")}
              <td>
  
  <button class="lh-btn lh-buy" title="买一价限价买入 minSz">买</button>
  <button class="lh-btn lh-sell" title="卖一价限价卖出 minSz">卖</button>
</td>
            </tr>`;
        })
        .join("");
    }

    // 操作按钮（事件委托），暂时是空实现，之后在这里补逻辑
    tbody.addEventListener("click", (e) => {
      const instId = e.target.closest("tr")?.dataset.inst;
      if (!instId) return;
      const buyBtn = e.target.closest(".lh-buy");
      console.log("buyBtn", buyBtn);
      if (buyBtn) {
        console.log("buy");
        quickLimitOrder(instId, "buy");
        return;
      }

      const sellBtn = e.target.closest(".lh-sell");
      if (sellBtn) {
        console.log("sell");
        quickLimitOrder(instId, "sell");
        return;
      }
      console.log("点击操作:", instId);
      // TODO: 在这里补充具体操作
      instIdNavigate(instId);
    });

    async function refresh() {
      refreshBtn.disabled = true;
      statusEl.classList.remove("err");
      statusEl.textContent = "加载中...";
      try {
        const raw = await upstashGet(LOWHIGH_KEY);
        // console.log(raw);
        let list = [];
        if (raw) {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          list = Array.isArray(parsed) ? parsed : [];
        }
        // list = convertToLegacy(list);
        console.log(list);
        render(sortItems(list));
        statusEl.textContent = "更新于 " + new Date().toLocaleTimeString();
      } catch (err) {
        console.error("刷新 okx:lowhigh 失败:", err);
        statusEl.classList.add("err");
        statusEl.textContent = "加载失败: " + (err.message || err);
      } finally {
        refreshBtn.disabled = false;
      }
    }

    // 一键下单
    orderBtn.addEventListener("click", async () => {
      console.log("一键下单");
      let positions = await accountPositions();
      let raw = await upstashGet(LOWHIGH_KEY);
      raw = JSON.parse(raw);
      console.log(raw);
      let instIdArr = [];
      for (const item of raw) {
        const { instId, flag } = item;
        let coinInfo = coinMap.get(instId);
        const orderItem = {
          instId: item.instId,

          side: flag == -1 ? "buy" : "sell",
          sz: coinInfo.minSz,
          ordType: "optimal_limit_ioc",
          tdMode: "isolated",
        };
        const pos = positions.find((e) => e.instId == item.instId);
        if (pos || coinInfo.minSzVal > 0.08) {
          continue;
        }
        if (item["1s300"] == 1 || item["1s300"] == -1) {
          instIdArr.push(orderItem);
        }
      }
      console.log(instIdArr);
      if (instIdArr.length > 0) {
        tradeBatchOrders(instIdArr);
      }
    });

    refreshBtn.addEventListener("click", refresh);
    refresh(); // 页面加载后自动拉取一次
  }

  function convertToLegacy(list) {
    const result = [];

    let highestCount = 0;
    let lowestCount = 0;

    for (const item of list) {
      const base = {
        instId: item.instId,
      };

      const highestItem = {
        ...base,
        flag: 1,
      };

      const lowestItem = {
        ...base,
        flag: -1,
      };

      let hasHighest = false;
      let hasLowest = false;

      for (const key of Object.keys(item)) {
        if (!WINDOW_KEYS.includes(key)) continue;

        const v = item[key];

        const highest = !!(v && (v.isHighest || v.nearHighest));

        const lowest = !!(v && (v.isLowest || v.nearLowest));

        highestItem[key] = highest ? 1 : 0;
        lowestItem[key] = lowest ? -1 : 0;

        if (highest) hasHighest = true;
        if (lowest) hasLowest = true;
      }

      // 最高方向单独统计
      if (hasHighest) {
        result.push(highestItem);
        highestCount++;
      }

      // 最低方向单独统计
      if (hasLowest) {
        result.push(lowestItem);
        lowestCount++;
      }
    }

    console.log("极值统计:", {
      total: result.length,
      highestCount,
      lowestCount,
    });

    return result;
  }

  function createPosPanel() {
    const panel = document.createElement("div");
    panel.id = "pos-panel";
    panel.innerHTML = `
    <div class="lh-head">
      <div class="lh-title">当前持仓 <span class="lh-count">0</span></div>
      <div class="lh-toggle">收起 ▾</div>
    </div>
    <div class="lh-body">
      <div class="lh-bar">
  <span class="lh-status">未加载</span>

  <div class="pos-toolbar">
    <button class="lh-btn ghost pos-tool-btn" data-action="btn1">播放</button>
    <button class="lh-btn ghost pos-tool-btn" data-action="btn2">复制跳转</button>
    <button class="lh-btn ghost pos-tool-btn" data-action="btn3">买</button>
    <button class="lh-btn ghost pos-tool-btn" data-action="btn4">卖</button>
    <button class="lh-btn lh-refresh">刷新</button>
  </div>
</div>
      <div class="lh-wrap">
        <table>
          <thead><tr>
            <th>合约</th><th>方向</th><th>开仓</th><th>最高</th><th>未实现盈亏</th><th>最低</th>
            <th>状态</th><th>操作</th>
          </tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </div>`;
    document.body.appendChild(panel);

    const $ = (sel) => panel.querySelector(sel);
    const tbody = $("tbody");
    const statusEl = $(".lh-status");
    const countEl = $(".lh-count");
    const refreshBtn = $(".lh-refresh");
    const toggleEl = $(".lh-toggle");

    const toolbar = $(".pos-toolbar");

    // 工具栏按钮事件，暂时空实现
    toolbar.addEventListener("click", (e) => {
      const btn = e.target.closest(".pos-tool-btn");
      if (!btn) return;

      const action = btn.dataset.action;
      console.log("点击了按钮", action);
      const instId = window.location.pathname.split("/").pop().toUpperCase();
      switch (action) {
        case "btn1":
          audio.play();
          break;
        case "btn2":
          navigator.clipboard.readText().then((text) => {
            console.log(text);
            instIdNavigate(text);
          });

          break;
        case "btn3":
          quickLimitOrder(instId, "buy");
          break;
        case "btn4":
          quickLimitOrder(instId, "sell");
          break;
        default:
          console.log("未知按钮操作", action);
          break;
      }
      // TODO: 后续在这里实现不同按钮的功能
    });
    const posMap = new Map(); // "instId|posSide" -> 仓位数据

    function setStatus(text, type = "") {
      statusEl.classList.remove("err", "ok");
      if (type) statusEl.classList.add(type);
      statusEl.textContent = text;
      statusEl.title = text;
    }

    $(".lh-head").addEventListener("click", () => {
      const collapsed = panel.classList.toggle("collapsed");
      toggleEl.textContent = collapsed ? "展开 ▸" : "收起 ▾";
    });

    // 买卖模式 posSide=net，用 pos 正负判断方向
    const isLong = (p) =>
      p.posSide === "net" ? Number(p.pos) > 0 : p.posSide === "long";

    function render(list) {
      countEl.textContent = list.length;
      posMap.clear();
      if (!list.length) {
        tbody.innerHTML =
          '<tr><td colspan="9" class="lh-empty">暂无持仓</td></tr>';
        return;
      }
      tbody.innerHTML = list
        .map((p) => {
          const key = `${p.instId}|${p.posSide}`;
          posMap.set(key, p);
          const upl = Number(p.upl);
          const cls = upl >= 0 ? "lh-up" : "lh-down";
          const ratio = (Number(p.uplRatio) * 100).toFixed(2);
          const base = String(p.instId)
            .replace(/-USDT-SWAP$/, "")
            .slice(0, 4);
          return `
          <tr data-key="${escapeHtml(key)}">
            <td class="lh-inst">${escapeHtml(base)}<small></small></td>
            <td><span class="lh-tag ${isLong(p) ? "lh-up" : "lh-down"}">${isLong(p) ? "多" : "空"}</span></td>
            <td>${escapeHtml(p.cTimeToNow)}</td>
            <td>${escapeHtml(p.highest?.timeToNow || "")}（${p.highest?.radio || ""}%）</td>
            <td><span class="lh-tag ${cls}">${ratio}%</span></td>
            <td>${escapeHtml(p.lowest?.timeToNow || "")}（${p.lowest?.radio || ""}%）</td>
            
            <td>${escapeHtml(p.positionCheck || "")}x</td>
            <td>
              <button class="lh-btn lh-sell pos-close">平仓</button>
            </td>
          </tr>`;
        })
        .join("");
    }

    async function refresh() {
      refreshBtn.disabled = true;
      setStatus("加载中...");

      try {
        const list = (await accountPositions()) || [];

        console.log("原始持仓数据:", positionQueues);

        await Promise.all(
          list.map(async (p) => {
            const { bar } = getPositionBar(p.cTime);

            const historyCandlesData = await historyCandles(
              p.instId,
              bar,
              300,
              p.cTime,
            );

            let { highest, lowest } = calculateKlineHighLow(historyCandlesData);

            if (!highest || !lowest) return;

            const avgPx = Number(p.avgPx);
            const lever = Number(p.lever);

            if (p.pos < 0) {
              [highest, lowest] = [lowest, highest];

              highest.radio = (
                ((avgPx - Number(highest.price)) / avgPx) *
                lever *
                100
              ).toFixed(0);

              lowest.radio = (
                ((avgPx - Number(lowest.price)) / avgPx) *
                lever *
                100
              ).toFixed(0);
            } else {
              highest.radio = (
                ((Number(highest.price) - avgPx) / avgPx) *
                lever *
                100
              ).toFixed(0);

              lowest.radio = (
                ((Number(lowest.price) - avgPx) / avgPx) *
                lever *
                100
              ).toFixed(0);
            }

            highest.timeToNow = formatTimeDiff(p.cTime, highest.timestamp);
            lowest.timeToNow = formatTimeDiff(p.cTime, lowest.timestamp);

            p.highest = highest;
            p.lowest = lowest;
            p.cTimeToNow = formatTimeDiff(p.cTime);

            p.positionCheck =
              positionQueues.get(p.instId)?.lastTriggeredDirection ===
              "low-to-high"
                ? "🟩"
                : "🟥";
          }),
        );

        render(list);
        setStatus("更新于 " + new Date().toLocaleTimeString());
      } catch (err) {
        console.error("刷新持仓失败:", err);
        setStatus("加载失败: " + (err.message || err), "err");
      } finally {
        refreshBtn.disabled = false;
      }
    }

    tbody.addEventListener("click", async (e) => {
      // 找到当前点击的持仓行
      const tr = e.target.closest("tr[data-key]");
      if (!tr || !tbody.contains(tr)) return;

      const p = posMap.get(tr.dataset.key);
      if (!p) return;

      console.log("当前持仓", p);

      // =========================
      // 1. 点击平仓按钮
      // =========================
      const closeBtn = e.target.closest(".pos-close");

      if (closeBtn) {
        closeBtn.disabled = true;

        try {
          const info = {
            instId: p.instId,
            tdMode: "isolated",
            side: isLong(p) ? "sell" : "buy",
            ordType: "limit",
            sz: Math.abs(Number(p.pos)),
          };

          console.log("平仓信息", info);

          await quickLimitOrder(p.instId, info.side);

          setStatus(`已提交平仓单 ${p.instId}`, "ok");

          await refresh();
        } catch (err) {
          console.error("平仓失败:", err);
          setStatus(`平仓失败 ${p.instId}: ${err.message || err}`, "err");
          closeBtn.disabled = false;
        }

        return;
      }

      // =========================
      // 2. 点击切换按钮，或者持仓行
      // =========================
      console.log("切换合约:", p.instId);

      instIdNavigate(p.instId);
    });

    refreshBtn.addEventListener("click", refresh);
    refresh();
  }

  function createPinPanel() {
    const PIN_KEY = "okx:pin";
    const WINDOW_MS = 5 * 60 * 1000; // 取最近 5 分钟
    const REFRESH_MS = 2000;

    const panel = document.createElement("div");
    panel.id = "pin-panel";
    panel.innerHTML = `
    <div class="lh-head">
      <div class="lh-title">插针 <span class="lh-count">0</span></div>
      <div class="lh-toggle">收起 ▾</div>
    </div>
    <div class="lh-body">
      <div class="lh-bar">
        <span class="lh-status">未加载</span>
        <button class="lh-btn lh-refresh">刷新</button>
      </div>
      <div class="lh-wrap">
        <table>
          <thead><tr>
            <th>合约</th><th>时间</th><th>距今</th><th>操作</th>
          </tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </div>`;
    document.body.appendChild(panel);

    const $ = (sel) => panel.querySelector(sel);
    const tbody = $("tbody");
    const statusEl = $(".lh-status");
    const countEl = $(".lh-count");
    const refreshBtn = $(".lh-refresh");
    const toggleEl = $(".lh-toggle");
    let loading = false;

    function setStatus(text, type = "") {
      statusEl.classList.remove("err", "ok");
      if (type) statusEl.classList.add(type);
      statusEl.textContent = text;
      statusEl.title = text;
    }

    $(".lh-head").addEventListener("click", () => {
      const collapsed = panel.classList.toggle("collapsed");
      toggleEl.textContent = collapsed ? "展开 ▸" : "收起 ▾";
    });

    function ago(ms) {
      const s = Math.max(0, Math.floor(ms / 1000));
      return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
    }

    function render(list) {
      countEl.textContent = list.length;
      if (!list.length) {
        tbody.innerHTML =
          '<tr><td colspan="4" class="lh-empty">暂无插针</td></tr>';
        return;
      }
      const now = Date.now();
      tbody.innerHTML = list
        .map((it) => {
          const base = String(it.member)
            .replace(/-USDT-SWAP$/, "")
            .slice(0, 4);
          return `
          <tr data-inst="${escapeHtml(it.member)}">
            <td class="lh-inst">${escapeHtml(base)}<small></small></td>
            <td>${new Date(it.score).toLocaleTimeString()}</td>
            <td>${ago(now - it.score)}</td>
            <td>
              
              <button class="lh-btn lh-buy pin-buy">买</button>
              <button class="lh-btn lh-sell pin-sell">卖</button>
            </td>
          </tr>`;
        })
        .join("");
    }

    async function refresh() {
      if (loading) return; // 上一次没返回就跳过，避免请求堆积
      loading = true;
      try {
        const list = await zrangebyscore(
          PIN_KEY,
          Date.now() - WINDOW_MS,
          "+inf",
        );
        list.sort((a, b) => b.score - a.score); // 最新的在最上面

        let hasNewPin = list.find((e) => Date.now() - e.score < 1000 * 4);
        if (hasNewPin) {
          audio.play();
        }
        render(list);
        setStatus("更新于 " + new Date().toLocaleTimeString());
      } catch (err) {
        console.error("刷新插针失败:", err);
        setStatus("加载失败: " + (err.message || err), "err");
      } finally {
        loading = false;
      }
    }

    tbody.addEventListener("click", async (e) => {
      const instId = e.target.closest("tr")?.dataset.inst;
      if (!instId) return;

      const buyBtn = e.target.closest(".pin-buy");
      const sellBtn = e.target.closest(".pin-sell");
      if (buyBtn || sellBtn) {
        const btn = buyBtn || sellBtn;
        btn.disabled = true;
        try {
          await quickLimitOrder(instId, buyBtn ? "buy" : "sell");
          setStatus(`已提交${buyBtn ? "买" : "卖"}单 ${instId}`, "ok");
        } catch (err) {
          console.error("下单失败:", err);
          setStatus(`下单失败 ${instId}: ${err.message || err}`, "err");
        } finally {
          btn.disabled = false;
        }
        return;
      }
      instIdNavigate(instId);
    });

    refreshBtn.addEventListener("click", refresh);
    refresh();
    setInterval(refresh, REFRESH_MS);
  }

  function positionCheck() {
    const privateSocket = createSocket({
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
          const args = [
            { channel: "orders", instType: "SWAP" },
            {
              channel: "positions",
              instType: "SWAP",
              extraParams: '{"updateInterval": "1000"}',
            },
          ];
          api.send({ op: "subscribe", args });
          return;
        }
        if (data.event === "error") {
          console.log("private error", data);
          return;
        }

        if (!data?.data) return;

        const channel = data.arg?.channel;
        if (channel == "positions") {
          for (const position of data.data) {
            if (position.pos == 0) {
              positionQueues.delete(position.instId);
              continue;
            }
            monitorPosition(position);
          }

          return;
        }
        if (channel == "orders") {
          // console.log(data.data)
        }
      },
    });
  }

  if (document.body) {
    instrumentsPlus()
      .then((data) => {
        for (const instInfo of data) {
          const { instId } = instInfo;
          instInfo.webTextContent = instId.split("-")[0] + "USDT 永续";
        }
        instruments = data.sort((a, b) => a.minValue - b.minValue);
        console.log(instruments.slice(0, 100).map((e) => e.instId));
        console.log(instruments.slice(100, 200).map((e) => e.instId));
        coinMap = new Map(instruments.map((coin) => [coin.instId, coin]));
      })
      .catch((err) => {
        console.error("获取 okx 合约列表失败:", err);
      });

    createPanel();
    createPinPanel();
    createPosPanel();
    positionCheck();
  } else window.addEventListener("DOMContentLoaded", createPanel);
})();
