require("dotenv").config();

const {
  instruments,
  accountLeverageInfo,
  setLeverage,
} = require("../okxapis");



// ------------------------- 配置 -------------------------
const MGN_MODE = "isolated"; // 与你下单用的 tdMode 保持一致
const BATCH = 20; // leverage-info 的 instId 最多逗号分隔 20 个
const RATE_MAX = 10; // 每个窗口最多请求数（官方 20，留一半余量）
const RATE_WINDOW_MS = 2000;
const MAX_RETRY = 3;
const DRY_RUN = false; // true 时只打印要改的，不真正设置
const accountId = process.argv[2] ? "account" + process.argv[2].toUpperCase() : "default";
console.log(accountId)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 滑动窗口限速器：任意 windowMs 内最多放行 max 个请求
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
// 获取和设置分别限速
const acquireGet = createRateLimiter(RATE_MAX, RATE_WINDOW_MS);
const acquireSet = createRateLimiter(RATE_MAX, RATE_WINDOW_MS);

// 带限速 + 重试的通用调用
async function callWithRetry(acquire, fn, label) {
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    await acquire();
    try {
      return await fn();
    } catch (err) {
      if (attempt === MAX_RETRY) {
        console.log(`${label} 失败:`, err.message || err);
        return null;
      }
      await sleep(500 * 2 ** attempt);
    }
  }
  return null;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function main() {
  // 1. 所有合约：只处理 USDT 本位、正常交易中的
  const all = await instruments();
  const coins = all.filter((e) => e.settleCcy === "USDT" && e.state === "live");
  const maxLeverMap = new Map(coins.map((c) => [c.instId, Number(c.lever)]));
  console.log(`合约数: ${coins.length}`);

  // 2. 分批获取当前杠杆
  const batches = chunk(coins.map((c) => c.instId), BATCH);
  const toSet = []; // { instId, lever, posSide? }
  let checked = 0;

  for (const ids of batches) {
    const data = await callWithRetry(
      acquireGet,
      () => accountLeverageInfo(ids.join(","), accountId),
      `get leverage [${ids[0]}...]`,
    );
    checked += ids.length;
    if (!Array.isArray(data)) continue;

    // 返回: [{ instId, mgnMode, posSide, lever }]，买卖模式 posSide=net，开平仓模式 long / short 各一条
    for (const it of data) {
      const max = maxLeverMap.get(it.instId);
      if (!max) continue;
      if (Number(it.lever) !== max) {
        toSet.push({
          instId: it.instId,
          cur: Number(it.lever),
          lever: String(max),
          posSide: it.posSide && it.posSide !== "net" ? it.posSide : undefined,
        });
      }
    }
    console.log(`已检查 ${checked}/${coins.length}，待设置 ${toSet.length}`);
  }

  console.log(`需要调整杠杆的合约数: ${toSet.length}`);
  if (DRY_RUN) {
    toSet.forEach((x) => console.log(x.instId, x.posSide || "", x.cur, "->", x.lever));
    return;
  }

  // 3. 逐个设置为最大杠杆（限速）
  let ok = 0;
  let fail = 0;
  for (const x of toSet) {
    const params = { instId: x.instId, lever: x.lever, mgnMode: MGN_MODE };
    if (x.posSide) params.posSide = x.posSide; // 逐仓开平仓模式必须带 posSide

    const res = await callWithRetry(
      acquireSet,
      () => setLeverage(params,accountId),
      `set leverage ${x.instId}`,
    );
    if (res) {
      ok++;
      console.log(`设置成功 ${x.instId} ${x.posSide || ""} ${x.cur} -> ${x.lever}`);
    } else {
      fail++;
    }
  }
  console.log(`完成：成功 ${ok}，失败 ${fail}`);
}

main().catch((e) => console.error(e));