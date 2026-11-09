require("dotenv").config();

const { positionTiers, instruments } = require("../okxapis");

const { Redis } = require("@upstash/redis");
const redis = Redis.fromEnv();

const KEY = "okx:swap:position-tiers";
const GAP_MS = 220; // 限速 10次/2s，每次间隔 > 200ms

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 带一次重试（限速或网络抖动）
async function fetchTiers(instFamily, instId) {
  try {
    return await positionTiers(instFamily, instId);
  } catch (err) {
    await sleep(1000);
    return await positionTiers(instFamily, instId);
  }
}

async function refreshPositionTiers() {
  // 1. 所有 USDT 本位永续合约
  const list = await instruments();
  const insts = list.filter(
    (e) => e.ctType === "linear" && e.settleCcy === "USDT" && e.state === "live"
  );

  // 2. 逐个请求
  const data = {}; // { [instId]: tier[] }
  const failed = [];
  for (const e of insts) {
    try {
      const arr = await fetchTiers(e.instFamily, e.instId);
      data[e.instId] = arr.sort((a, b) => Number(a.tier) - Number(b.tier));
    } catch (err) {
      console.error("请求失败", e.instId, err.message || err);
      failed.push(e.instId);
    }
    await sleep(GAP_MS);
  }

  // 3. 直接 set
  await redis.set(KEY, { updatedAt: Date.now(), data });

  console.log(`合约 ${insts.length}，成功 ${Object.keys(data).length}，失败 ${failed.length}`);
  return { data, failed };
}

// 一次取出全部：{ updatedAt, data: { [instId]: tier[] } }
async function getPositionTiers() {
  return await redis.get(KEY);
}

module.exports = { refreshPositionTiers, getPositionTiers };

if (require.main === module) {
  refreshPositionTiers().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}