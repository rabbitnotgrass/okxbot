// index.js
require("dotenv").config();
const { Redis } = require("@upstash/redis");
const redis = Redis.fromEnv();

const { instruments, tickers, candles, historyCandles } = require("./okxapis");

// ------------------------- 固定参数 -------------------------
const BAR = "1m";
const LIMIT = 300;
const WINDOWS = [30, 60, 120, 300, 312, 328, 376, 472, 568, 760]; // 依次比较最近 N 根（包含最新一根）
const REDIS_KEY = "okx:lowhigh";
const MINSZVAL = 0.2;
console.log(`bar=${BAR} limit=${LIMIT} windows=${WINDOWS.join(",")}`);

// ------------------------- 限速 / 并发配置 -------------------------
const RATE_MAX = 20; // 每个窗口最多请求数（官方 40，留余量）
const RATE_WINDOW_MS = 2000; // 窗口长度
const CONCURRENCY = 9; // 同时进行的请求数
const MAX_RETRY = 3; // 单个请求失败最多重试次数

let coinBaseArr = []; // 合约列表
const amount = 0.5; // 下单价值

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 滑动窗口限速器：任意 windowMs 内最多放行 max 个请求
 */
function createRateLimiter(max, windowMs) {
  const stamps = [];
  return async function acquire() {
    while (true) {
      const now = Date.now();
      while (stamps.length && now - stamps[0] >= windowMs) stamps.shift();
      if (stamps.length < max) {
        stamps.push(now);
        return;
      }
      await sleep(stamps[0] + windowMs - now + 5);
    }
  };
}
const acquire = createRateLimiter(RATE_MAX, RATE_WINDOW_MS);

/**
 * 带限速和重试的 candles 请求，最终失败返回 null
 */
async function fetchCandles(instId) {
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    await acquire();
    try {
      const data = await candles(instId, BAR, LIMIT);
      const historyData = await candles(instId, "15m", LIMIT,null,data[data.length -1][0]);
      
      if (Array.isArray(data) && data.length) return [...data,...historyData];
      throw new Error("empty or invalid response");
    } catch (err) {
      if (attempt === MAX_RETRY) {
        console.log(`${instId} candles 失败:`, err.message || err);
        return null;
      }
      await sleep(500 * 2 ** attempt); // 指数退避：0.5s, 1s, 2s
    }
  }
  return null;
}

/**
 * 并发池：最多 concurrency 个 worker 同时处理，结果顺序与输入一致
 */
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker),
  );
  return results;
}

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

/**
 * 指定价值 -> 下单张数（四舍五入到 lotSz 的整数倍，且不小于 minSz）
 */
function calcSzByValue(coin, targetValue, mode = "round") {
  const lotSz = Number(coin.lotSz);
  const minSz = Number(coin.minSz);
  const stepValue = (perContractValue(coin) * lotSz) / Number(coin.lever);
  const raw = targetValue / stepValue + 1e-9;
  const steps = mode === "floor" ? Math.floor(raw) : Math.round(raw);
  const sz = steps * lotSz;
  if (sz < minSz - 1e-12) return null;
  return {
    sz: sz.toFixed(decimalsOf(coin.lotSz)),
    val: (sz * stepValue) / lotSz,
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
  coinBaseArr = await instruments();
  const coinTickers = await tickers();
  const tickerMap = new Map(coinTickers.map((t) => [t.instId, t]));

  for (const coinBase of coinBaseArr) {
    const { instId } = coinBase;
    const ticker = tickerMap.get(instId);
    const px = Number(ticker?.askPx) || Number(ticker?.last);
    if (!px) continue;

    coinBase.basePrice = px;
    coinBase.askPx = ticker.askPx || ticker.last;
    coinBase.bidPx = ticker.bidPx || ticker.last;
    coinBase.minSzVal = calcMinSzVal(coinBase);
    coinBase.close10 = calculateRiskPrice(coinBase, "long", 0.1);
    coinBase.close20 = calculateRiskPrice(coinBase, "long", 0.2);
    coinBase.close30 = calculateRiskPrice(coinBase, "long", 0.3);
    coinBase.close50 = calculateRiskPrice(coinBase, "long", 0.5);
  }
  for (const coinBase of coinBaseArr) {
    if (!coinBase.basePrice) continue;
    coinBase.amountSz = calcSzByValue(coinBase, amount, "floor");
  }
  coinBaseArr = coinBaseArr
    .filter((e) => e.settleCcy == "USDT" && e.minSzVal < MINSZVAL)
    .sort((a, b) => a.minSzVal - b.minSzVal);
  console.log("监控合约数:", coinBaseArr.length);

  // ---------- 并发 + 限速 拉取 K 线 ----------
  const t0 = Date.now();
  let done = 0;
  const results = await mapPool(coinBaseArr, CONCURRENCY, async (coin) => {
    
    const data = await fetchCandles(coin.instId);
    done++;
    if (done % 50 === 0 || done === coinBaseArr.length) {
      console.log(`进度 ${done}/${coinBaseArr.length}`);
    }
    return data;
  });
  console.log(`K线拉取完成，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ---------- 逐窗口判断：30 -> 60 -> 120 -> 300 ----------
  // 每个窗口的值: -1 创新低, 1 创新高, 0 都不是, 2 同时新高新低(极端大K线), null 数据不足
  // flag: 取"最大的、有新高/新低的窗口"的方向，没有则为 0
  const lowHighArr = [];
  coinBaseArr.forEach((coin, i) => {
    const data = results[i];
    if (!data) return;

    const item = { instId: coin.instId, flag: 0 };

    for (const w of WINDOWS) {
      const key = `${BAR}${w}`; // 如 1m30
      const r = checkExtreme(data, w);
      if (!r) {
        item[key] = null;
        continue;
      }
      if (r.isHighest && r.isLowest) item[key] = 2;
      else if (r.isHighest) item[key] = 1;
      else if (r.isLowest) item[key] = -1;
      else item[key] = 0;

      if (item[key] === 1 || item[key] === -1) item.flag = item[key];
      console.log(
        coin.instId,
        `[${key}]`,
        item[key] === 1 ? "最新K线创新高" : item[key] === -1 ? "最新K线创新低" : "-",
      );
    }

    // 只保存至少在一个窗口里创了新高/新低的
    if (WINDOWS.some((w) => item[`${BAR}${w}`] !== 0 && item[`${BAR}${w}`] !== null)) {
      lowHighArr.push(item);
    }
  });

  await redis
    .set(REDIS_KEY, JSON.stringify(lowHighArr))
    .catch((e) => console.log("redis set 失败", e.message || e));
  console.log(`已写入 ${REDIS_KEY}，共 ${lowHighArr.length} 条`);
}


// 避免 setInterval 导致任务重叠
async function loop() {
  await main();
  setTimeout(loop, 1000 * 60);
}

loop();