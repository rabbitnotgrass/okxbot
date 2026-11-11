// ==UserScript==
// @name         OKX → Upstash
// @namespace    http://tampermonkey.net/
// @version      2026-11-07
// @description  在 OKX 合约交易页读写 Upstash Redis，并在左下角显示新高/新低面板
// @author       You
// @match        https://www.okx.com/zh-hans/trade-swap/**
// @icon         https://www.google.com/s2/favicons?sz=64&domain=okx.com
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      amused-chimp-194628.upstash.io
// ==/UserScript==

(function () {
  "use strict";
  const script = document.createElement("script");
  script.src =
    "https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.0.0/crypto-js.min.js";
  document.head.appendChild(script);

  const okxApiUrlBase = "https://www.okx.com/api/v5";
  const apiKey = "dc1b870d-1ff8-4635-ae55-5d4d6056770b";
  const secretKey = "DA46FDB10EC60698F43BC13B661BD93D";
  const passphrase = "ouyi123$A";

  let instruments = [];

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

  const candles = async function candles(
    instId = "ETH-USDT-SWAP",
    bar = "1m",
    limit = 300,
  ) {
    let resp = await fetch(
      `${okxApiUrlBase}/market/candles?instId=${instId}&bar=${bar}&limit=${limit}&after=1794242400000`,
    );
    let jsonResp = await resp.json();
    console.log("candles", jsonResp);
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
    const instInfo = instruments.find((e) => e.instId == instId);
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
    tradeCancelOrder,
    publicInstruments,
    accountPositions,
    closePosition,
    instIdNavigate,
    positionTiers,
    instrumentsPlus,
    marketTickers,
    candles,
  };

  // ======================================================================
  //                          左下角面板：新高 / 新低
  // ======================================================================
  const LOWHIGH_KEY = "okx:lowhigh";
  const WINDOW_KEYS = [
    "1m376",
    "1m328",
    "1m312",
    "1m300",
    "1m120",
    "1m60",
    "1m30",
  ]; // 优先级：从高到低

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
        max-height: 320px; overflow: auto;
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
  #pos-panel { left: auto; right: 16px; width: 640px; }
  #pos-panel .lh-status { max-width: 460px; }
  #pin-panel { left: auto; right: 16px; bottom: auto; top: 16px; width: 420px; }
  #pin-panel .lh-status { max-width: 260px; }
  #pin-panel .lh-wrap { max-height: 280px; }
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
    const inst = instruments.find((it) => it.instId === instId);
    if (!inst) return console.error("未找到合约:", instId);
    const ticker = (await marketTicker(instId))?.[0];
    const px = side === "buy" ? ticker?.bidPx : ticker?.askPx; // 买一 / 卖一
    if (!px) throw new Error("获取买一/卖一价失败");

    const clOrdId = `${instId.replaceAll("-", "")}`;
    const sz = inst.minSz;
    const info = {
      instId,
      side,
      px,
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
          <button class="lh-btn lh-refresh">刷新</button>
        </div>
        <div class="lh-wrap">
          <table>
            <thead>
              <tr>
                <th>合约</th>
                <th>1m376</th><th>1m328</th><th>1m312</th><th>1m300</th><th>1m120</th><th>1m60</th><th>1m30</th>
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
          const base = String(it.instId).replace(/-USDT-SWAP$/, "").slice(0,4);
          return `
            <tr data-inst="${escapeHtml(it.instId)}">
              <td class="lh-inst">${escapeHtml(base)}<small></small></td>
              <td>${tagHtml(it["1m376"])}</td>
              <td>${tagHtml(it["1m328"])}</td>
              <td>${tagHtml(it["1m312"])}</td>
              <td>${tagHtml(it["1m300"])}</td>
              <td>${tagHtml(it["1m120"])}</td>
              <td>${tagHtml(it["1m60"])}</td>
              <td>${tagHtml(it["1m30"])}</td>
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
        let list = [];
        if (raw) {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          list = Array.isArray(parsed) ? parsed : [];
        }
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

    refreshBtn.addEventListener("click", refresh);
    refresh(); // 页面加载后自动拉取一次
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
    <button class="lh-btn ghost pos-tool-btn" data-action="btn1">按钮1</button>
    <button class="lh-btn ghost pos-tool-btn" data-action="btn2">按钮2</button>
    <button class="lh-btn ghost pos-tool-btn" data-action="btn3">按钮3</button>
    <button class="lh-btn lh-refresh">刷新</button>
  </div>
</div>
      <div class="lh-wrap">
        <table>
          <thead><tr>
            <th>合约</th><th>方向</th><th>张数</th><th>开仓价</th><th>标记价</th>
            <th>未实现盈亏</th><th>杠杆</th><th>操作</th>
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
          const base = String(p.instId).replace(/-USDT-SWAP$/, "").slice(0,4);
          return `
          <tr data-key="${escapeHtml(key)}">
            <td class="lh-inst">${escapeHtml(base)}<small></small></td>
            <td><span class="lh-tag ${isLong(p) ? "lh-up" : "lh-down"}">${isLong(p) ? "多" : "空"}</span></td>
            <td>${escapeHtml(Math.abs(Number(p.pos)))}</td>
            <td>${escapeHtml(p.avgPx)}</td>
            <td>${escapeHtml(p.markPx)}</td>
            <td><span class="lh-tag ${cls}">${upl.toFixed(4)} (${ratio}%)</span></td>
            <td>${escapeHtml(p.lever)}x</td>
            <td>
              <button class="lh-btn ghost pos-go">切换</button>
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
      const tr = e.target.closest("tr");
      const p = posMap.get(tr?.dataset.key);
      if (!p) return;

      if (e.target.closest(".pos-go")) {
        instIdNavigate(p.instId);
        return;
      }

      const btn = e.target.closest(".pos-close");
      if (!btn) return;

      btn.disabled = true;
      try {
        let info = {
          instId: p.instId,
          tdMode: "isolated",
          side: isLong(p) ? "sell" : "buy",
          ordType: "limit",
          sz: Math.abs(p.pos),
        };
        console.log("info", info);
        await quickLimitOrder(p.instId, info.side);
        // const info = { instId: p.instId, mgnMode: p.mgnMode, autoCxl: true };
        // if (p.posSide && p.posSide !== "net") info.posSide = p.posSide; // 开平仓模式必须带
        // await closePosition(info);
        setStatus(`已平仓 ${p.instId}`, "ok");
        await refresh();
      } catch (err) {
        console.error("平仓失败:", err);
        setStatus(`平仓失败 ${p.instId}: ${err.message || err}`, "err");
        btn.disabled = false;
      }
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
          const base = String(it.member).replace(/-USDT-SWAP$/, "").slice(0,4);
          return `
          <tr data-inst="${escapeHtml(it.member)}">
            <td class="lh-inst">${escapeHtml(base)}<small></small></td>
            <td>${new Date(it.score).toLocaleTimeString()}</td>
            <td>${ago(now - it.score)}</td>
            <td>
              <button class="lh-btn ghost pin-go">操作</button>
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

      if (e.target.closest(".pin-go")) {
        instIdNavigate(instId);
        return;
      }
    });

    refreshBtn.addEventListener("click", refresh);
    refresh();
    setInterval(refresh, REFRESH_MS);
  }

  if (document.body) {
    instrumentsPlus()
      .then((data) => {
        for (const instInfo of data) {
          const { instId } = instInfo;
          instInfo.webTextContent = instId.split("-")[0] + "USDT 永续";
        }
        instruments = data;

        console.log("instruments", instruments);
      })
      .catch((err) => {
        console.error("获取 okx 合约列表失败:", err);
      });

    createPanel();
    createPinPanel();

    setTimeout(() => {
      createPosPanel();
    }, 2500);
  } else window.addEventListener("DOMContentLoaded", createPanel);
})();
