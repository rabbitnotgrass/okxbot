require("dotenv").config();

const { positionTiers, instruments } = require("../okxapis");

const { Redis } = require("@upstash/redis");
const redis = Redis.fromEnv();

const KEY = "okx:swap:position-tiers";
const BATCH = 5;           // 每次请求的 instFamily 数量上限
const GAP_MS = 220;        // 限速 10次/2s，每次请求间隔 > 200ms，留点余量

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function refreshPositionTiers() {
  // 1. 所有 USDT 本位永续的 instFamily
  const list = await instruments();
  const families = [
    ...new Set(
      list
        .filter((e) => e.ctType === "linear" && e.settleCcy === "USDT" && e.state === "live")
        .map((e) => e.instFamily)
    ),
  ];

  // 2. 分批请求，按限速间隔
  const data = {}; // { [instFamily]: tier[] }
  const failed = [];
  for (let i = 0; i < families.length; i += BATCH) {
    const chunk = families.slice(i, i + BATCH);
    try {
      const arr = await positionTiers(chunk.join(","));
      for (const t of arr) {
        const key = t.instFamily || t.uly;
        (data[key] ||= []).push(t);
      }
    } catch (err) {
      console.error("请求失败", chunk, err.message || err);
      failed.push(...chunk);
    }
    await sleep(GAP_MS);
  }

  // 3. 档位按 tier 升序
  for (const k of Object.keys(data)) {
    data[k].sort((a, b) => Number(a.tier) - Number(b.tier));
  }

  // 4. 直接 set
  await redis.set(KEY, { updatedAt: Date.now(), data });

  console.log(`品种 ${families.length}，成功 ${Object.keys(data).length}，失败 ${failed.length}`);
  return { data, failed };
}

// 一次取出全部：{ updatedAt, data: { [instFamily]: tier[] } }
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