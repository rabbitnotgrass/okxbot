// index.js
require("dotenv").config();
const { Redis } = require('@upstash/redis');
const redis = Redis.fromEnv()

const { instruments, tickers, candles } = require("./okxapis");

// ------------------------- 命令行参数 -------------------------
// 用法: node index.js [bar] [limit]   例: node index.js 1m 30
const BAR = process.argv[2] || "1m";
const LIMIT = Number(process.argv[3] || 30);

const VALID_BARS = [
  "1s", "1m", "3m", "5m", "15m", "30m",
  "1H", "2H", "4H", "6H", "12H",
  "1D", "2D", "3D", "1W", "1M", "3M",
];
if (!VALID_BARS.includes(BAR)) {
  console.error(`无效的 bar: ${BAR}，可选: ${VALID_BARS.join(", ")}`);
  process.exit(1);
}
if (!Number.isInteger(LIMIT) || LIMIT < 2 || LIMIT > 300) {
  console.error(`无效的 limit: ${process.argv[3]}，需要 2~300 的整数`);
  process.exit(1);
}
console.log(`bar=${BAR} limit=${LIMIT}`);

// ------------------------- 限速 / 并发配置 -------------------------
const RATE_MAX = 37; // 每个窗口最多请求数（官方 40，留余量）
const RATE_WINDOW_MS = 2000; // 窗口长度
const CONCURRENCY = 18; // 同时进行的请求数
const MAX_RETRY = 3; // 单个请求失败最多重试次数

let coinBaseArr = []; // 合约列表
const amount = 0.5; // 下单价值

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 滑动窗口限速器：任意 windowMs 内最多放行 max 个请求
 * 用法: await acquire(); 然后再发请求
 */
function createRateLimiter(max, windowMs) {
  const stamps = []; // 最近放行的时间戳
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
      if (Array.isArray(data) && data.length) return data;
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
    const { instId } = coinBase;
    const ticker = tickerMap.get(instId);
    // 没行情的跳过；askPx 为空时用 last 兜底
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
    const f = calcSzByValue(coinBase, amount, "floor"); // 不超过
    coinBase.amountSz = f;
  }
  coinBaseArr = coinBaseArr
    .filter((e) => e.settleCcy == "USDT" && e.minSzVal < 0.4)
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

  const lowHighArr = [];
  // ---------- 按原顺序输出结果 ----------
  coinBaseArr.forEach((coin, i) => {
    let lowHighItem = {
        instId: coin.instId
    }
    const data = results[i];
    if (!data) return;
    const r = checkExtreme(data);
    const tag = `[${BAR}x${LIMIT}]`;
    if (r?.isLowest)
        lowHighItem.flag = -1;
        lowHighItem['1s20'] = 1;
      console.log(coin.instId, `${tag} 最新K线创新低`, r.low, "<", r.prevLow);
    if (r?.isHighest)
        lowHighItem.flag = 1;
        lowHighItem['1s20'] = -1;
      console.log(coin.instId, `${tag} 最新K线创新高`, r.high, ">", r.prevHigh);
      lowHighArr.push(lowHighItem);
  });
  redis.set("okx:lowhigh", JSON.stringify(lowHighArr));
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

main();