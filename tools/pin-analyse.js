// 插针数据分析
require("dotenv").config();

const { historyCandles } = require("../okxapis");
const pinDB = require("../pinUtils");

// 兼容 OKX K线数组 [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm] 或对象
function normalizeCandle(item) {
  if (Array.isArray(item)) {
    return {
      ts: Number(item[0]),
      o: Number(item[1]),
      h: Number(item[2]),
      l: Number(item[3]),
      c: Number(item[4]),
    };
  }
  return {
    ts: Number(item.ts),
    o: Number(item.o),
    h: Number(item.h),
    l: Number(item.l),
    c: Number(item.c),
  };
}

// 根据收益率计算方向：1 涨，-1 跌，0 平盘噪音
function calcDirection(ret, flatThreshold = 0.0005) {
  if (ret === null || ret === undefined || !Number.isFinite(ret)) return null;
  if (ret > flatThreshold) return 1;
  if (ret < -flatThreshold) return -1;
  return 0;
}

// 从后续升序 1s K线中取第 sec 秒对应的收盘价计算收益率
function calcAfterReturn(afterAsc, basePrice, sec) {
  if (!Array.isArray(afterAsc) || afterAsc.length === 0 || !basePrice) {
    return null;
  }
  // 1s K线通常按秒对齐，优先用索引 sec - 1，若不足则取可用最接近的一根
  const idx = Math.min(sec - 1, afterAsc.length - 1);
  if (idx < 0) return null;
  const targetC = afterAsc[idx].c;
  if (!Number.isFinite(targetC)) return null;
  return (targetC - basePrice) / basePrice;
}

function analyzePinData(pin, rawBefore, rawAfter) {
  const pinO = Number(pin.o);
  const pinH = Number(pin.h);
  const pinL = Number(pin.l);
  const pinC = Number(pin.c);

  if (![pinO, pinH, pinL, pinC].every(Number.isFinite) || pinO <= 0 || pinC <= 0) {
    return null;
  }

  const beforeAsc = (Array.isArray(rawBefore) ? rawBefore : [])
    .map(normalizeCandle)
    .filter((k) => Number.isFinite(k.ts) && Number.isFinite(k.c))
    .sort((a, b) => a.ts - b.ts);

  const afterAsc = (Array.isArray(rawAfter) ? rawAfter : [])
    .map(normalizeCandle)
    .filter((k) => Number.isFinite(k.ts) && Number.isFinite(k.c))
    .sort((a, b) => a.ts - b.ts);

  if (beforeAsc.length === 0) {
    return null;
  }

  // 1. 插针 K 线自身特征
  const rangeAbs = Math.max(pinH - pinL, 1e-12);
  const upperWick = Math.max(pinH - Math.max(pinO, pinC), 0);
  const lowerWick = Math.max(Math.min(pinO, pinC) - pinL, 0);
  const bodyAbs = Math.abs(pinC - pinO);

  const pin_ret = (pinC - pinO) / pinO;
  const upper_ratio = upperWick / rangeAbs;
  const lower_ratio = lowerWick / rangeAbs;
  const body_ratio = bodyAbs / rangeAbs;

  // 2. 前 300 根 1s K 线对比特征
  const firstPre = beforeAsc[0];
  const lastPre = beforeAsc[beforeAsc.length - 1];
  const preHigh = Math.max(...beforeAsc.map((k) => k.h));
  const preLow = Math.min(...beforeAsc.map((k) => k.l));

  const pre300_ret = firstPre.o > 0 ? (lastPre.c - firstPre.o) / firstPre.o : 0;
  const high_break_pct = preHigh > 0 ? (pinH - preHigh) / preHigh : 0;
  const low_pierce_pct = preLow > 0 ? (preLow - pinL) / preLow : 0;
  const pre300_range_pct = firstPre.o > 0 ? (preHigh - preLow) / firstPre.o : 0;

  // 3. 后续 30 / 60 / 120 / 300 秒收益率与方向（以插针收盘价 pinC 为基准）
  const ret_30s = afterAsc.length >= 30 ? calcAfterReturn(afterAsc, pinC, 30) : null;
  const ret_60s = afterAsc.length >= 60 ? calcAfterReturn(afterAsc, pinC, 60) : null;
  const ret_120s = afterAsc.length >= 120 ? calcAfterReturn(afterAsc, pinC, 120) : null;
  const ret_300s = afterAsc.length >= 300 ? calcAfterReturn(afterAsc, pinC, 300) : null;

  let sample_status = "ok";
  if (afterAsc.length === 0) {
    sample_status = "missing_candles";
  } else if (afterAsc.length < 300) {
    sample_status = "incomplete_after";
  }

  return {
    pin_id: pin.id,
    instId: pin.instId,
    ts: Number(pin.ts),
    pin_ret,
    upper_ratio,
    lower_ratio,
    body_ratio,
    pre300_ret,
    high_break_pct,
    low_pierce_pct,
    pre300_range_pct,
    ret_30s,
    dir_30s: calcDirection(ret_30s),
    ret_60s,
    dir_60s: calcDirection(ret_60s),
    ret_120s,
    dir_120s: calcDirection(ret_120s),
    ret_300s,
    dir_300s: calcDirection(ret_300s),
    sample_status,
    created_at: Date.now(),
  };
}

async function main() {
  const pins = pinDB.getAll(`where analyse = 0 and ts < ${Date.now() - 1000 * 60 * 10}`);
  if (pins.length === 0) {
    console.log("没有待分析的插针数据");
    return;
  }

  for (const testPin of pins) {
  const { instId, ts } = testPin;

  const beforeCandles = await historyCandles(instId, "1s", 300, ts - 1000);
  const afterCandles = await historyCandles(instId, "1s", 300, undefined, ts + 1000);

  console.log("测试插针:", testPin.id, instId, ts);
  console.log("前1s数量:", beforeCandles?.length ?? 0, "后1s数量:", afterCandles?.length ?? 0);

  const analysisResult = analyzePinData(testPin, beforeCandles, afterCandles);
  if (!analysisResult) {
    console.log("特征计算失败，标记 analyse = -1");
    pinDB.updateAnalyseStatus(testPin.id, -1);
    return;
  }

  pinDB.saveAnalysisBatch([analysisResult], 1);
  console.log("已写入 pin_analysis:", pinDB.getAnalysisByPinId(testPin.id));
  }
}

main().catch((err) => {
  console.error("分析执行出错:", err);
});