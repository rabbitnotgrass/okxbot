// 资金费率跟随（Public/Private 双 WS 驱动 + 飞行锁防重 + 批量节流 + 强平继承首次止盈 + 止盈后 fundingTime+10s 再下单）
require("dotenv").config();
const {
  instrumentsPlus,
  cancelBatchOrders,
  tickers,
  batchOrders,
  publicFundingRate,
} = require("../okxapis");
const { getRedis } = require("../redis/util");
const {
  createSocket,
  createLoginMessage,
  publicWsUrl,
  privateWsUrl,
  calcSzByValue,
  sendEmail
} = require("../utils");

let redis;

// ================= 策略与风控配置 =================
const CONFIG = {
  MIN_LEVER: 20, // 最低杠杆过滤
  MAX_COINS: 50, // 测试阶段限制5个；全量跑时改为 Infinity
  PRICE_DEVIATION: 0.001, // 盘口价格偏离超过 0.1% 才撤单重挂，防限频
  LIQ_COOLDOWN_MS: 3000, // 强平后冷却 3 秒再重挂，避开插针剧烈波动
  AFTER_TP_FUNDING_DELAY_MS: 10000, // 止盈后需等待 fundingTime + 10s 才允许下次下单
  MAX_LIQ_RETRIES: 3, // 单轮最大强平重挂次数，防单边连环爆仓
  BLACKLIST_SEC: 3600, // 触发熔断后拉黑 1 小时
  BATCH_SIZE: 20, // OKX 批量接口单次上限 20
  BATCH_DELAY_MS: 120, // 每批请求间隔 120ms 节流防限频
  LOOP_INTERVAL_MS: 1500, // 批量发单队列刷新间隔 1.5 秒
};

// 内存实时缓存
const coinMap = new Map(); // 合约基础信息
const rateMap = new Map(); // 实时资金费率
const fundingTimeMap = new Map(); // 资金费结算时间戳 (ms)
const tickerMap = new Map(); // 实时盘口价格
const markPxMap = new Map(); // 实时标记价格
const posLiqMap = new Map(); // 实时持仓强平价 (由 private positions 维护)
let targetInstIds = [];

// 待处理的批量任务队列与同步飞行锁（彻底杜绝重复下单）
const pendingOrdersMap = new Map(); // instId -> { orderObj, nextState }
const pendingCancelsMap = new Map(); // instId -> { instId, clOrdId, resetTp }
const inflightSet = new Set(); // 同步锁：正在评估、正在发单、或正在撤单的合约

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chunkArray(arr, size = CONFIG.BATCH_SIZE) {
  const res = [];
  for (let i = 0; i < arr.length; i += size) {
    res.push(arr.slice(i, i + size));
  }
  return res;
}

// 生成符合 OKX 规范的唯一 clOrdId（纯字母数字，最长32位，防历史订单推送冲突）
function genClOrdId(prefix) {
  const suffix =
    Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  return (prefix + "f" + suffix).slice(0, 32);
}

// ================= Redis 状态机 =================
// status: IDLE(空闲) | PENDING_OPEN(已挂开仓单) | HOLDING(已持仓等止盈)
const getStateKey = (instId) => `follow:state:${instId}`;
const getBlacklistKey = (instId) => `follow:blacklist:${instId}`;

async function getCoinState(instId) {
  const data = await redis.hGetAll(getStateKey(instId));
  if (!data || !data.status) {
    return { status: "IDLE" };
  }
  return {
    status: data.status,
    side: data.side || "",
    firstTpPx: data.firstTpPx || "",
    orderPx: data.orderPx || "",
    clOrdId: data.clOrdId || "",
    liqCount: Number(data.liqCount || 0),
    cooldownUntil: Number(data.cooldownUntil || 0),
    nextAllowedAt: Number(data.nextAllowedAt || 0),
  };
}

async function setCoinState(instId, stateObj) {
  const payload = {};
  for (const [k, v] of Object.entries(stateObj)) {
    payload[k] = String(v);
  }
  await redis.hSet(getStateKey(instId), payload);
}

async function resetCoinState(instId) {
  await redis.del(getStateKey(instId));
  posLiqMap.delete(instId);
}

// ================= 核心状态评估函数（带同步锁防并发重入） =================
async function evaluateInstrument(instId) {
  if (!coinMap.has(instId)) return;

  // 同步锁拦截：只要正在评估、已在队列中、或正在网络发单/撤单，一律直接返回
  if (
    inflightSet.has(instId) ||
    pendingOrdersMap.has(instId) ||
    pendingCancelsMap.has(instId)
  ) {
    return;
  }

  inflightSet.add(instId);
  try {
    // 1. 黑名单熔断检查
    const isBlacklisted = await redis.exists(getBlacklistKey(instId));
    if (isBlacklisted) return;

    const coinInfo = coinMap.get(instId);
    const coinTicker = tickerMap.get(instId);
    const rateInfo = rateMap.get(instId);
    if (!coinInfo || !coinTicker || !rateInfo) return;

    const state = await getCoinState(instId);
    const now = Date.now();

    // 2. 强平冷却期内跳过
    if (state.cooldownUntil && now < state.cooldownUntil) return;

    // 2.1 止盈后需等待 fundingTime + 10s 才允许下次下单
    if (state.nextAllowedAt && now < state.nextAllowedAt) return;
    if (state.nextAllowedAt && now >= state.nextAllowedAt) {
      state.nextAllowedAt = 0;
      await setCoinState(instId, { ...state, nextAllowedAt: 0 });
    }

    // 3. 持仓中跳过（等待止盈或强平）
    if (state.status === "HOLDING") return;

    const { askPx, bidPx } = coinTicker;
    const fundingRate = Number(rateInfo.fundingRate);

    // 判断是否为强平重挂周期（已有锁定的 firstTpPx）
    const isLiqRecovery = Boolean(state.firstTpPx);
    const targetSide = isLiqRecovery
      ? state.side
      : fundingRate > 0
        ? "sell"
        : "buy";
    const targetPx = targetSide === "buy" ? bidPx : askPx;

    // 4. 强平重挂的利润空间校验（防止最新价已越过首次止盈价）
    if (isLiqRecovery) {
      const tpNum = Number(state.firstTpPx);
      const pxNum = Number(targetPx);
      const invalidSpace =
        (targetSide === "buy" && pxNum >= tpNum) ||
        (targetSide === "sell" && pxNum <= tpNum);
      if (invalidSpace) {
        console.log(
          `[放弃重挂] ${instId} 当前盘口(${targetPx})已越过首次止盈价(${state.firstTpPx})，结束本轮周期`
        );
        await resetCoinState(instId);
        return;
      }
    }

    // 5. 若当前已有挂单（PENDING_OPEN），检查是否需要撤单重挂
    if (state.status === "PENDING_OPEN") {
      const sideReversed = !isLiqRecovery && state.side !== targetSide;
      const priceDiffRatio =
        Math.abs(Number(targetPx) - Number(state.orderPx)) /
        Number(state.orderPx);

      // 只有【费率方向反转】或【盘口偏离超过阈值】才加入撤单队列
      if (sideReversed || priceDiffRatio >= CONFIG.PRICE_DEVIATION) {
        pendingCancelsMap.set(instId, {
          instId,
          clOrdId: state.clOrdId,
          resetTp: sideReversed,
        });
      }
      return;
    }

    // 6. 状态为 IDLE：构造开仓限价单 + 附带止盈单，放入批量下单队列
    const clOrdId = genClOrdId(coinInfo.clOrdIdPrefix);
    // 强平重挂严格沿用首次止盈价 firstTpPx；首单按 close50 计算
    const tpPx = isLiqRecovery
      ? state.firstTpPx
      : targetSide === "buy"
        ? (Number(bidPx) + Number(coinInfo.close100)).toFixed(coinInfo.dp)
        : (Number(askPx) - Number(coinInfo.close100)).toFixed(coinInfo.dp);

        // const sz = calcSzByValue(coinInfo, 0.02).sz;
    const orderObj = {
      clOrdId,
      instId,
      ordType: "limit",
      side: targetSide,
      px: targetPx,
      sz: coinInfo.minSz,
      tdMode: "isolated",
      attachAlgoOrds: [
        {
          tpTriggerPx: tpPx,
          tpOrdPx: tpPx,
          tpTriggerPxType: "last",
        },
      ],
    };

    pendingOrdersMap.set(instId, {
      orderObj,
      nextState: {
        status: "PENDING_OPEN",
        side: targetSide,
        firstTpPx: tpPx,
        orderPx: targetPx,
        clOrdId,
        liqCount: state.liqCount || 0,
        cooldownUntil: 0,
        nextAllowedAt: 0,
      },
    });
  } finally {
    inflightSet.delete(instId);
  }
}

// ================= 公共 WebSocket（tickers + funding-rate + mark-price） =================
function initPublicSocket(instIds) {
  return createSocket({
    name: "public",
    url: publicWsUrl,

    onOpen(api) {
      const args = [];
      instIds.forEach((instId) => {
        args.push({ channel: "mark-price", instId });
        args.push({ channel: "tickers", instId });
        args.push({ channel: "funding-rate", instId });
      });

      // 按 50 个频道分批发送订阅，防止全市场合约过多时单帧超限
      for (const chunk of chunkArray(args, 50)) {
        api.send({ op: "subscribe", args: chunk });
      }
      console.log(`[Public WS] 已订阅 ${instIds.length} 个合约的盘口/费率/标记价`);
    },

    async onMessage(raw) {
      const data = JSON.parse(raw);
      if (data.event === "error") {
        console.log("public error", data);
        return;
      }
      if (!data?.data) return;

      const channel = data.arg?.channel;
      const item = data.data[0];
      const instId = item?.instId || data.arg?.instId;
      if (!instId) return;

      if (channel === "mark-price") {
        const markPx = Number(item.markPx);
        markPxMap.set(instId, markPx);

        const liqPx = posLiqMap.get(instId);
        if (liqPx) {
          const state = await getCoinState(instId);
          const nearLiq =
            (state.side === "buy" && markPx <= liqPx) ||
            (state.side === "sell" && markPx >= liqPx);
          if (nearLiq) {
            console.warn(
              `[标记价触及强平线] ${instId} markPx:${markPx} liqPx:${liqPx}`
            );
          }
        }
      } else if (channel === "tickers") {
        tickerMap.set(instId, item);
        await evaluateInstrument(instId);
      } else if (channel === "funding-rate") {
        rateMap.set(instId, item);
        if (item.fundingTime) {
          fundingTimeMap.set(instId, Number(item.fundingTime));
        }
        await evaluateInstrument(instId);
      }
    },
  });
}

// ================= 私有 WebSocket（orders + positions） =================
function initPrivateSocket() {
  return createSocket({
    name: "private",
    url: privateWsUrl,

    onOpen(api) {
      const timestamp = Math.floor(Date.now() / 1000);
      api.send(
        createLoginMessage(
          timestamp,
          process.env.APIKEY,
          process.env.PASSPHRASE,
          process.env.SECRETKEY
        )
      );
    },

    async onMessage(raw, api) {
      const data = JSON.parse(raw);

      if (data.event === "login") {
        if (data.code !== "0") {
          console.log("private login failed", data);
          return;
        }
        api.send({
          op: "subscribe",
          args: [
            { channel: "orders", instType: "SWAP" },
            {
              channel: "positions",
              instType: "SWAP",
              extraParams: '{"updateInterval": "1000"}',
            },
          ],
        });
        return;
      }

      if (data.event === "error") {
        console.log("private error", data);
        return;
      }

      if (!data?.data) return;
      const channel = data.arg?.channel;

      // 持仓更新：仅维护实时强平价 posLiqMap
      if (channel === "positions") {
        for (const pos of data.data) {
          const { instId, pos: posSz, liqPx } = pos;
          if (!coinMap.has(instId)) continue;

          if (Number(posSz) !== 0 && Number(liqPx) > 0) {
            posLiqMap.set(instId, Number(liqPx));
          } else if (Number(posSz) === 0) {
            posLiqMap.delete(instId);
          }
        }
        return;
      }

      // 订单更新：成交记录、止盈平仓、撤单释放、强平捕获
      if (channel === "orders") {
        for (const ord of data.data) {
          const { instId, clOrdId, state, category, avgPx, reduceOnly } = ord;
          if (!coinMap.has(instId)) continue;

          const current = await getCoinState(instId);

          // 1. 强平单捕获
          if (category && category.includes("liquidation")) {
            await handleLiquidation(instId, current);
            continue;
          }

          // 2. 正常止盈平仓成交（只减仓订单成交，说明本轮止盈完成）
          if (
            current.status === "HOLDING" &&
            state === "filled" &&
            (reduceOnly === "true" || reduceOnly === true)
          ) {
            const rawFundingTime =
              fundingTimeMap.get(instId) ||
              Number(rateMap.get(instId)?.fundingTime || 0);
            const nextAllowedAt =
              rawFundingTime > 0
                ? rawFundingTime + CONFIG.AFTER_TP_FUNDING_DELAY_MS
                : Date.now();

            posLiqMap.delete(instId);
            console.log(
              `[止盈触发成功] ${instId} 平仓均价:${avgPx}，本轮结束；最早下次下单时间:${new Date(nextAllowedAt).toISOString()}`
            );

            await setCoinState(instId, {
              status: "IDLE",
              side: "",
              firstTpPx: "",
              orderPx: "",
              clOrdId: "",
              liqCount: 0,
              cooldownUntil: 0,
              nextAllowedAt,
            });
            continue;
          }

          // 3. 开仓单状态流转
          if (current.status === "PENDING_OPEN" && current.clOrdId === clOrdId) {
            if (state === "filled") {
              console.log(
                `[开仓成交] ${instId} 方向:${current.side} 成交价:${avgPx} 锁定止盈:${current.firstTpPx}`
              );
              await setCoinState(instId, {
                ...current,
                status: "HOLDING",
              });
              await redis.sAdd(
                "follow:filled_records",
                JSON.stringify({
                  instId,
                  clOrdId,
                  side: current.side,
                  avgPx,
                  firstTpPx: current.firstTpPx,
                  liqCount: current.liqCount,
                  time: Date.now(),
                })
              );
            } else if (state === "canceled") {
              await setCoinState(instId, {
                ...current,
                status: "IDLE",
                clOrdId: "",
                orderPx: "",
              });
              await evaluateInstrument(instId);
            }
          }
        }
      }
    },
  });
}

// 强平恢复处理
async function handleLiquidation(instId, current) {
  if (current.cooldownUntil > Date.now()) return;

  const nextLiqCount = (current.liqCount || 0) + 1;
  if (nextLiqCount > CONFIG.MAX_LIQ_RETRIES) {
    console.warn(
      `[熔断拉黑] ${instId} 连续强平超过 ${CONFIG.MAX_LIQ_RETRIES} 次，暂停 ${CONFIG.BLACKLIST_SEC} 秒`
    );
    sendEmail('资金费率强平警告', `[熔断拉黑] ${instId} 连续强平超过 ${CONFIG.MAX_LIQ_RETRIES} 次，暂停 ${CONFIG.BLACKLIST_SEC} 秒`);
    await resetCoinState(instId);
    await redis.set(getBlacklistKey(instId), "1", { EX: CONFIG.BLACKLIST_SEC });
    return;
  }

  console.warn(
    `[强平触发] ${instId} 第 ${nextLiqCount} 次强平，冷却 ${CONFIG.LIQ_COOLDOWN_MS}ms 后继续按首次止盈 ${current.firstTpPx} 挂单`
  );

  await setCoinState(instId, {
    status: "IDLE",
    side: current.side,
    firstTpPx: current.firstTpPx,
    clOrdId: "",
    orderPx: "",
    liqCount: nextLiqCount,
    cooldownUntil: Date.now() + CONFIG.LIQ_COOLDOWN_MS,
    nextAllowedAt: current.nextAllowedAt || 0,
  });
}

// ================= 批量队列消费循环（飞行锁全程保护 + 20条分片节流） =================
async function flushBatchQueues() {
  while (true) {
    try {
      // 1. 优先消费撤单队列
      if (pendingCancelsMap.size > 0) {
        const cancelItems = Array.from(pendingCancelsMap.values());
        cancelItems.forEach((item) => inflightSet.add(item.instId));
        pendingCancelsMap.clear();

        try {
          for (const chunk of chunkArray(cancelItems)) {
            const reqArr = chunk.map(({ instId, clOrdId }) => ({
              instId,
              clOrdId,
            }));
            const cancelRes = await cancelBatchOrders(reqArr);

            for (let i = 0; i < (cancelRes || []).length; i++) {
              const res = cancelRes[i];
              const item = chunk[i];
              if (res.sCode === "51400" || item.resetTp) {
                if (item.resetTp) {
                  await resetCoinState(item.instId);
                } else {
                  const st = await getCoinState(item.instId);
                  if (st.status === "PENDING_OPEN") {
                    await setCoinState(item.instId, {
                      ...st,
                      status: "IDLE",
                      clOrdId: "",
                      orderPx: "",
                    });
                  }
                }
              }
            }
            await sleep(CONFIG.BATCH_DELAY_MS);
          }
        } finally {
          cancelItems.forEach((item) => inflightSet.delete(item.instId));
        }
      }

      // 2. 消费开仓下单队列
      if (pendingOrdersMap.size > 0) {
        const orderItems = Array.from(pendingOrdersMap.values());
        orderItems.forEach((item) => inflightSet.add(item.orderObj.instId));
        pendingOrdersMap.clear();

        try {
          for (const chunk of chunkArray(orderItems)) {
            const reqArr = chunk.map((e) => e.orderObj);
            const batchRes = await batchOrders(reqArr);

            for (let i = 0; i < (batchRes || []).length; i++) {
              const res = batchRes[i];
              const item = chunk[i];
              if (res.sCode === "0") {
                await setCoinState(item.orderObj.instId, item.nextState);
              } else {
                console.warn(
                  `[下单失败] ${item.orderObj.instId} (${res.sCode}): ${res.sMsg}`
                );
              }
            }
            await sleep(CONFIG.BATCH_DELAY_MS);
          }
        } finally {
          orderItems.forEach((item) => inflightSet.delete(item.orderObj.instId));
        }
      }

      // 3. 定时巡检所有合约（确保冷却结束或到达 fundingTime+10s 的单子能及时触发）
      for (const instId of targetInstIds) {
        await evaluateInstrument(instId);
      }
    } catch (err) {
      console.error("[批量队列消费异常]:", err);
    }

    await sleep(CONFIG.LOOP_INTERVAL_MS);
  }
}

// ================= 启动入口 =================
async function main() {
  redis = await getRedis();

  const [instruments, fundingRates, tickersData] = await Promise.all([
    instrumentsPlus(),
    publicFundingRate(),
    tickers(),
  ]);

  fundingRates.forEach((e) => {
    rateMap.set(e.instId, e);
    if (e.fundingTime) {
      fundingTimeMap.set(e.instId, Number(e.fundingTime));
    }
  });
  tickersData.forEach((e) => tickerMap.set(e.instId, e));

  const filtered = instruments
    .filter(
      (e) =>
        Number(e.lever) > CONFIG.MIN_LEVER &&
        Math.abs(rateMap.get(e.instId)?.fundingRate) > 0.0001
    )
    .sort((a, b) => a.minValue - b.minValue)
    .slice(0, CONFIG.MAX_COINS);

  // 去重写入目标合约列表
  for (const inst of filtered) {
    if (!coinMap.has(inst.instId)) {
      coinMap.set(inst.instId, inst);
      targetInstIds.push(inst.instId);
    }
  }

  console.log(`初始化完成，目标合约数: ${targetInstIds.length}`);

  initPrivateSocket();
  initPublicSocket(targetInstIds);

  await sleep(1500);
  await flushBatchQueues();
}

main();