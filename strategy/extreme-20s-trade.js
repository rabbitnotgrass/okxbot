/**
 * 20秒极值反转自动交易策略
 * 启动：node strategy/extreme-20s-trade.js
 * 默认只模拟；设置 EXTREME_20S_LIVE=true 才会真实下单。
 */
require("dotenv").config();

const { instrumentsPlus, order, positions, closePosition, accountBalance } = require("../okxapis");
const { createSocket, businessWsUrl } = require("../utils");

const C = {
  ACCOUNT: process.env.OKX_ACCOUNT_ID || "default",
  MIN_LEVER: 20,
  WINDOW: 20,
  LEVER_MOVE_PCT: 25,
  PULLBACK_PCT: 0.3,
  CONFIRM_COUNT: 3,
  SIGNAL_TIMEOUT: 12000,
  RISK_PCT: 0.0025,
  SL_PCT: 0.006,
  TP_PCT: 0.009,
  MAX_NOTIONAL_X: 3,
  MAX_POSITIONS: 3,
  MAX_HOLD_MS: 45000,
  COOLDOWN_MS: 60000,
  POSITION_POLL_MS: 2000,
  EQUITY_REFRESH_MS: 30000,
  DRY_RUN: String(process.env.EXTREME_20S_LIVE || "").toLowerCase() !== "true",
};

const coins = new Map();
const candles = new Map();
const signals = new Map();
const active = new Map();
const opening = new Set();
const cooldown = new Map();
let equity = 0;
let polling = false;

function chunks(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
function decimals(v) {
  const s = String(v);
  return s.includes(".") ? s.split(".")[1].length : 0;
}
function floorStep(v, step) {
  const n = Math.floor(Number(v) / Number(step) + 1e-10) * Number(step);
  return n.toFixed(decimals(step));
}
function tickPrice(v, tick, up) {
  const n = Number(tick);
  const units = up ? Math.ceil(v / n) : Math.floor(v / n);
  return (units * n).toFixed(decimals(tick));
}
function stateOf(id) {
  if (!signals.has(id)) signals.set(id, {
    status: "WAITING", direction: null, extreme: 0,
    confirm: 0, previousClose: 0, startedAt: 0, lastTs: 0,
  });
  return signals.get(id);
}
function reset(id) {
  signals.set(id, {
    status: "WAITING", direction: null, extreme: 0,
    confirm: 0, previousClose: 0, startedAt: 0, lastTs: 0,
  });
}
function addCandle(id, raw) {
  const [ts, o, h, l, c, vol, , , confirm] = raw;
  if (String(confirm) !== "1") return false;
  const x = { ts: Number(ts), open: Number(o), high: Number(h), low: Number(l), close: Number(c), vol: Number(vol || 0) };
  if (!Number.isFinite(x.ts) || !Number.isFinite(x.open) || x.open <= 0) return false;
  let arr = candles.get(id);
  if (!arr) candles.set(id, (arr = []));
  const idx = arr.findIndex((v) => v.ts === x.ts);
  if (idx >= 0) arr[idx] = x;
  else arr.push(x);
  arr.sort((a, b) => a.ts - b.ts);
  while (arr.length > 30) arr.shift();
  return true;
}
function statsOf(id) {
  const arr = candles.get(id);
  if (!arr || arr.length < C.WINDOW) return null;
  const rows = arr.slice(-C.WINDOW);
  for (let i = 1; i < rows.length; i++) if (rows[i].ts - rows[i - 1].ts !== 1000) return null;
  const first = rows[0], last = rows[rows.length - 1];
  const high = Math.max(...rows.map((x) => x.high));
  const low = Math.min(...rows.map((x) => x.low));
  const pct = (last.close - first.open) / first.open * 100;
  const lever = Number(coins.get(id).lever) || 1;
  return { rows, first, last, high, low, pct, leverPct: pct * lever };
}
async function refreshEquity() {
  const r = await accountBalance(C.ACCOUNT);
  const d = Array.isArray(r) ? r[0] : (r && r.data && r.data[0]) || r;
  const n = Number(d && d.totalEq);
  if (!Number.isFinite(n) || n <= 0) throw new Error("账户 totalEq 不可用：" + JSON.stringify(d));
  equity = n;
  console.log("[账户] 总权益 " + equity.toFixed(2) + " USD");
}
function sizeFor(coin, px) {
  if (!equity) throw new Error("账户权益未初始化");
  const contractValue = Number(coin.ctVal) * Number(coin.ctMult || 1);
  if (!contractValue || contractValue <= 0) throw new Error("合约面值无效：" + coin.instId);
  const risk = equity * C.RISK_PCT;
  const notional = Math.min(risk / C.SL_PCT, equity * C.MAX_NOTIONAL_X);
  const sz = floorStep(notional / (px * contractValue), coin.lotSz);
  if (Number(sz) < Number(coin.minSz)) throw new Error("计算仓位小于最小下单量：" + coin.instId + " " + sz);
  return { sz, risk, notional: Number(sz) * px * contractValue };
}
function exitAlgos(side, px, coin) {
  const isLong = side === "buy";
  const sl = tickPrice(px * (isLong ? 1 - C.SL_PCT : 1 + C.SL_PCT), coin.tickSz, !isLong);
  const tp = tickPrice(px * (isLong ? 1 + C.TP_PCT : 1 - C.TP_PCT), coin.tickSz, isLong);
  return {
    sl,
    tp,
    attachAlgoOrds: [{
      slTriggerPx: sl, slOrdPx: "-1", slTriggerPxType: "last",
      tpTriggerPx: tp, tpOrdPx: "-1", tpTriggerPxType: "last",
    }],
  };
}
async function openTrade(id, side, s) {
  if (opening.has(id) || active.has(id) || active.size + opening.size >= C.MAX_POSITIONS) return;
  opening.add(id);
  try {
    const coin = coins.get(id);
    const px = s.last.close;
    const sizing = sizeFor(coin, px);
    const exits = exitAlgos(side, px, coin);
    console.log("[入场信号] " + id + " " + side + " 20秒=" + s.pct.toFixed(3) +
      "% 杠杆幅度=" + s.leverPct.toFixed(2) + "% sz=" + sizing.sz +
      " 风险预算=" + sizing.risk.toFixed(3) + "U SL=" + exits.sl + " TP=" + exits.tp);

    if (C.DRY_RUN) {
      console.log("[DRY RUN] 未发送真实订单");
    } else {
      const payload = {
        instId: id, tdMode: "isolated", side: side, ordType: "market",
        sz: sizing.sz, attachAlgoOrds: exits.attachAlgoOrds,
      };
      const r = await order(payload, C.ACCOUNT);
      const d = Array.isArray(r) ? r[0] : (r && r.data && r.data[0]) || r;
      if ((d && d.sCode && String(d.sCode) !== "0") || (r && r.code && String(r.code) !== "0")) {
        throw new Error("下单失败：" + JSON.stringify(r));
      }
      active.set(id, { openedAt: Date.now(), side, sz: sizing.sz, source: "strategy" });
      console.log("[订单已提交] " + id + " " + side + " " + sizing.sz + "张");
    }
    cooldown.set(id, Date.now() + C.COOLDOWN_MS);
    reset(id);
  } finally {
    opening.delete(id);
  }
}
async function evaluate(id) {
  const s = statsOf(id);
  if (!s) return;
  const st = stateOf(id), now = Date.now(), candle = s.last;
  if (st.lastTs === candle.ts) return;
  st.lastTs = candle.ts;

  if ((cooldown.get(id) || 0) > now || active.has(id)) { reset(id); return; }
  if (st.status !== "WAITING" && now - st.startedAt > C.SIGNAL_TIMEOUT) { reset(id); return; }

  if (st.status === "WAITING") {
    if (s.leverPct >= C.LEVER_MOVE_PCT) {
      st.status = "EXTREME"; st.direction = "UP"; st.extreme = s.high; st.startedAt = now;
      console.log("[极端上涨] " + id + " 20秒=" + s.pct.toFixed(3) + "% 杠杆幅度=" + s.leverPct.toFixed(2) + "%");
    } else if (s.leverPct <= -C.LEVER_MOVE_PCT) {
      st.status = "EXTREME"; st.direction = "DOWN"; st.extreme = s.low; st.startedAt = now;
      console.log("[极端下跌] " + id + " 20秒=" + s.pct.toFixed(3) + "% 杠杆幅度=" + s.leverPct.toFixed(2) + "%");
    }
    return;
  }

  if (st.status === "EXTREME") {
    if (st.direction === "UP") {
      st.extreme = Math.max(st.extreme, candle.high);
      const pull = (st.extreme - candle.close) / st.extreme * 100;
      if (pull >= C.PULLBACK_PCT) {
        st.status = "PULLBACK"; st.confirm = 0; st.previousClose = candle.close;
        console.log("[回落确认阶段] " + id + " 回落 " + pull.toFixed(3) + "%，等待做空确认");
      }
    } else {
      st.extreme = Math.min(st.extreme, candle.low);
      const bounce = (candle.close - st.extreme) / st.extreme * 100;
      if (bounce >= C.PULLBACK_PCT) {
        st.status = "PULLBACK"; st.confirm = 0; st.previousClose = candle.close;
        console.log("[反弹确认阶段] " + id + " 反弹 " + bounce.toFixed(3) + "%，等待做多确认");
      }
    }
    return;
  }

  if (st.status === "PULLBACK") {
    const newExtreme = st.direction === "UP" ? candle.high > st.extreme : candle.low < st.extreme;
    if (newExtreme) {
      st.status = "EXTREME";
      st.extreme = st.direction === "UP" ? candle.high : candle.low;
      st.confirm = 0;
      return;
    }
    const ok = st.direction === "UP" ? candle.close < st.previousClose : candle.close > st.previousClose;
    st.confirm = ok ? st.confirm + 1 : 0;
    st.previousClose = candle.close;
    if (st.confirm >= C.CONFIRM_COUNT) {
      try { await openTrade(id, st.direction === "UP" ? "sell" : "buy", s); }
      catch (e) {
        console.error("[开仓失败] " + id, e.message || e);
        cooldown.set(id, Date.now() + C.COOLDOWN_MS);
        reset(id);
      }
    }
  }
}
async function syncPositions() {
  if (polling) return;
  polling = true;
  try {
    const rows = await positions(undefined, C.ACCOUNT);
    const nowMap = new Map();
    for (const p of rows || []) if (Number(p.pos) !== 0) nowMap.set(p.instId, p);

    for (const [id, p] of nowMap) {
      if (!active.has(id)) active.set(id, {
        openedAt: Date.now(), side: p.posSide === "short" || Number(p.pos) < 0 ? "sell" : "buy",
        sz: p.pos, source: "existing",
      });
    }
    for (const [id, st] of [...active]) {
      const p = nowMap.get(id);
      if (!p) {
        // 市价单刚提交后，持仓接口可能尚未同步；给成交回报留10秒窗口
        if (st.source === "strategy" && Date.now() - st.openedAt < 10000) continue;
        active.delete(id);
        cooldown.set(id, Date.now() + C.COOLDOWN_MS);
        console.log("[仓位已结束/订单未成交] " + id + "，冷却60秒");
        continue;
      }
      if (st.source === "strategy" && Date.now() - st.openedAt >= C.MAX_HOLD_MS) {
        console.warn("[持仓超时] " + id + "，执行市价平仓");
        const r = await closePosition(id, C.ACCOUNT);
        console.log("[超时平仓请求]", id, r);
        st.openedAt = Date.now() + 60000;
      }
    }
  } catch (e) {
    console.error("[持仓同步失败]", e.message || e);
  } finally { polling = false; }
}
function startSocket(ids) {
  createSocket({
    name: "extreme-20s-trade",
    url: businessWsUrl,
    heartbeatMs: 20000,
    maxReconnectMs: 10000,
    onOpen(api) {
      const args = ids.map((instId) => ({ channel: "candle1s", instId }));
      for (const part of chunks(args, 50)) api.send({ op: "subscribe", args: part });
      console.log("[行情] 已订阅 " + args.length + " 个合约 candle1s");
    },
    onMessage(raw) {
      let m;
      try { m = JSON.parse(raw); } catch (_) { return; }
      if (m.event === "error") { console.error("[WS错误]", m); return; }
      if (m.arg && m.arg.channel === "candle1s" && m.data && m.data.length) {
        const id = m.arg.instId;
        if (!coins.has(id)) return;
        for (const c of m.data) if (addCandle(id, c)) {
          evaluate(id).catch((e) => console.error("[信号评估异常] " + id, e.message || e));
        }
      }
    },
  });
}
async function main() {
  console.log("20秒极值反转策略启动：" + (C.DRY_RUN ? "DRY RUN（不下单）" : "LIVE（真实下单）"));
  console.log("触发阈值为杠杆放大后25%，并非标的价格本身涨跌25%。");
  await refreshEquity();
  const all = await instrumentsPlus(C.ACCOUNT);
  const targets = all.filter((x) => x.instId && x.instId.endsWith("-USDT-SWAP") &&
    x.state === "live" && Number(x.lever) >= C.MIN_LEVER);
  for (const x of targets) coins.set(x.instId, x);
  const ids = [...coins.keys()];
  if (!ids.length) throw new Error("没有符合条件的USDT永续合约");
  console.log("[初始化] 监控合约 " + ids.length + " 个；最大同时持仓 " + C.MAX_POSITIONS + " 个");
  await syncPositions();
  startSocket(ids);
  setInterval(() => refreshEquity().catch((e) => console.error("[权益刷新失败]", e.message || e)), C.EQUITY_REFRESH_MS);
  setInterval(syncPositions, C.POSITION_POLL_MS);
}
main().catch((e) => { console.error("[策略启动失败]", e); process.exitCode = 1; });
