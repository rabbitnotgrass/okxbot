const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const dataDir = path.join(__dirname, "data");

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(path.join(dataDir, "pins.db"));

// 开启 WAL 模式与外键约束
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// 创建表
db.exec(`
CREATE TABLE IF NOT EXISTS pins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instId TEXT,
  o Text,
  h Text,
  l Text,
  c Text,
  vol Text,
  volCcy Text,
  volCcyQuote Text,
  ts INTEGER NOT NULL,
  analyse INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_pins_ts
ON pins(ts);

CREATE INDEX IF NOT EXISTS idx_pins_inst_ts
ON pins(instId, ts);

CREATE INDEX IF NOT EXISTS idx_pins_analyse
ON pins(analyse);

CREATE TABLE IF NOT EXISTS pin_analysis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pin_id INTEGER NOT NULL UNIQUE,
  instId TEXT NOT NULL,
  ts INTEGER NOT NULL,

  -- 1. 插针 K 线自身特征（无成交额）
  pin_ret REAL NOT NULL,
  upper_ratio REAL NOT NULL,
  lower_ratio REAL NOT NULL,
  body_ratio REAL NOT NULL,

  -- 2. 前 300 根 1s K 线对比特征
  pre300_ret REAL NOT NULL,
  high_break_pct REAL NOT NULL,
  low_pierce_pct REAL NOT NULL,
  pre300_range_pct REAL NOT NULL,

  -- 3. 后续 30s / 60s / 120s / 300s 收益率与方向（1: 涨, -1: 跌, 0: 平/无效）
  ret_30s REAL,
  dir_30s INTEGER,
  ret_60s REAL,
  dir_60s INTEGER,
  ret_120s REAL,
  dir_120s INTEGER,
  ret_300s REAL,
  dir_300s INTEGER,

  sample_status TEXT DEFAULT 'ok',
  created_at INTEGER NOT NULL,

  FOREIGN KEY (pin_id) REFERENCES pins(id)
);

CREATE INDEX IF NOT EXISTS idx_pin_analysis_inst_ts
ON pin_analysis(instId, ts);

CREATE INDEX IF NOT EXISTS idx_pin_analysis_300s
ON pin_analysis(dir_300s, ret_300s);
`);

const insertPinStmt = db.prepare(`
  INSERT INTO pins (instId, o, h, l, c, vol, volCcy, volCcyQuote, ts)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const insertAnalysisStmt = db.prepare(`
  INSERT INTO pin_analysis (
    pin_id, instId, ts,
    pin_ret, upper_ratio, lower_ratio, body_ratio,
    pre300_ret, high_break_pct, low_pierce_pct, pre300_range_pct,
    ret_30s, dir_30s,
    ret_60s, dir_60s,
    ret_120s, dir_120s,
    ret_300s, dir_300s,
    sample_status, created_at
  ) VALUES (
    @pin_id, @instId, @ts,
    @pin_ret, @upper_ratio, @lower_ratio, @body_ratio,
    @pre300_ret, @high_break_pct, @low_pierce_pct, @pre300_range_pct,
    @ret_30s, @dir_30s,
    @ret_60s, @dir_60s,
    @ret_120s, @dir_120s,
    @ret_300s, @dir_300s,
    @sample_status, @created_at
  )
  ON CONFLICT(pin_id) DO UPDATE SET
    pin_ret = excluded.pin_ret,
    upper_ratio = excluded.upper_ratio,
    lower_ratio = excluded.lower_ratio,
    body_ratio = excluded.body_ratio,
    pre300_ret = excluded.pre300_ret,
    high_break_pct = excluded.high_break_pct,
    low_pierce_pct = excluded.low_pierce_pct,
    pre300_range_pct = excluded.pre300_range_pct,
    ret_30s = excluded.ret_30s,
    dir_30s = excluded.dir_30s,
    ret_60s = excluded.ret_60s,
    dir_60s = excluded.dir_60s,
    ret_120s = excluded.ret_120s,
    dir_120s = excluded.dir_120s,
    ret_300s = excluded.ret_300s,
    dir_300s = excluded.dir_300s,
    sample_status = excluded.sample_status,
    created_at = excluded.created_at
`);

const markPinAnalyzedStmt = db.prepare(`
  UPDATE pins SET analyse = ? WHERE id = ?
`);

// 插入插针原始记录
function insert(instId, o, h, l, c, vol, volCcy, volCcyQuote, ts) {
  return insertPinStmt.run(instId, o, h, l, c, vol, volCcy, volCcyQuote, ts);
}

// 插入或更新单条分析结果
function insertAnalysis(analysisData) {
  return insertAnalysisStmt.run({
    ret_30s: null,
    dir_30s: null,
    ret_60s: null,
    dir_60s: null,
    ret_120s: null,
    dir_120s: null,
    ret_300s: null,
    dir_300s: null,
    sample_status: "ok",
    created_at: Date.now(),
    ...analysisData,
  });
}

// 事务批量写入分析结果并更新 pins.analyse 状态
const saveAnalysisBatch = db.transaction((items, analyseFlag = 1) => {
  for (const item of items) {
    insertAnalysis(item);
    markPinAnalyzedStmt.run(analyseFlag, item.pin_id);
  }
});

// 单独更新 pins.analyse（如 1 已分析，-1 异常/数据不足）
function updateAnalyseStatus(pinId, status = 1) {
  return markPinAnalyzedStmt.run(status, pinId);
}

// 查询全部插针
function getAll(where) {
  return db.prepare(`
    SELECT * FROM pins
    ${where}
    ORDER BY ts DESC
  `).all();
}

// 查询某条分析记录
function getAnalysisByPinId(pinId) {
  return db.prepare(`
    SELECT * FROM pin_analysis WHERE pin_id = ?
  `).get(pinId);
}

// 从单根 K 线提取插针自身特征
function calcPinSelfFeatures(pin) {
  const o = Number(pin.o);
  const h = Number(pin.h);
  const l = Number(pin.l);
  const c = Number(pin.c);

  if (![o, h, l, c].every(Number.isFinite) || o <= 0 || c <= 0) {
    return null;
  }

  const rangeAbs = Math.max(h - l, 1e-12);
  const upperWick = Math.max(h - Math.max(o, c), 0);
  const lowerWick = Math.max(Math.min(o, c) - l, 0);
  const bodyAbs = Math.abs(c - o);

  return {
    pin_ret: (c - o) / o,
    upper_ratio: upperWick / rangeAbs,
    lower_ratio: lowerWick / rangeAbs,
    body_ratio: bodyAbs / rangeAbs,
    pin_h: h,
    pin_l: l,
  };
}

// 从前 300 根 1s K 线提取对比特征
function calcPre300Features(pinSelf, rawBefore) {
  if (!pinSelf || !Array.isArray(rawBefore) || rawBefore.length === 0) {
    return null;
  }

  const beforeAsc = rawBefore
    .map((item) =>
      Array.isArray(item)
        ? { ts: Number(item[0]), o: Number(item[1]), h: Number(item[2]), l: Number(item[3]), c: Number(item[4]) }
        : { ts: Number(item.ts), o: Number(item.o), h: Number(item.h), l: Number(item.l), c: Number(item.c) }
    )
    .filter((k) => Number.isFinite(k.ts) && Number.isFinite(k.c))
    .sort((a, b) => a.ts - b.ts);

  if (beforeAsc.length === 0) return null;

  const firstPre = beforeAsc[0];
  const lastPre = beforeAsc[beforeAsc.length - 1];
  const preHigh = Math.max(...beforeAsc.map((k) => k.h));
  const preLow = Math.min(...beforeAsc.map((k) => k.l));

  return {
    pre300_ret: firstPre.o > 0 ? (lastPre.c - firstPre.o) / firstPre.o : 0,
    high_break_pct: preHigh > 0 ? (pinSelf.pin_h - preHigh) / preHigh : 0,
    low_pierce_pct: preLow > 0 ? (preLow - pinSelf.pin_l) / preLow : 0,
    pre300_range_pct: firstPre.o > 0 ? (preHigh - preLow) / firstPre.o : 0,
  };
}

/**
 * 根据当前插针 K 线 + 前 300 根 1s K 线查询后续方向建议
 * @param {Object} pin - { instId?, o, h, l, c, ts? }
 * @param {Array} beforeCandles - 前 300 根 1s K 线
 * @param {Object} options - 查询与决策参数
 */
function queryDirectionByPin(pin, beforeCandles, options = {}) {
  const {
    horizonSec = 60,      // 30 | 60 | 120 | 300
    sameInstOnly = false, // 是否限定同合约
    minSamples = 5,       // 最少相似样本数
    minWinRate = 0.6,     // 方向胜率阈值（0~1）
    feeCost = 0.001,      // 预估双边手续费+滑点（如 0.1% = 0.001）
  } = options;

  const validHorizons = [30, 60, 120, 300];
  const sec = validHorizons.includes(Number(horizonSec)) ? Number(horizonSec) : 60;
  const retCol = `ret_${sec}s`;
  const dirCol = `dir_${sec}s`;

  const selfFeat = calcPinSelfFeatures(pin);
  const preFeat = calcPre300Features(selfFeat, beforeCandles);

  if (!selfFeat || !preFeat) {
    return {
      side: "none",
      reason: "输入K线数据无效或为空",
      matchedCount: 0,
      features: null,
    };
  }

  const curFeat = { ...selfFeat, ...preFeat };

  // 1. 先做粗筛：影线结构与突破/刺穿方向尽量贴近当前插针（避免完全相反的形态混进来）
  let sql = `
    SELECT ${retCol} AS ret, ${dirCol} AS dir,
           pin_ret, upper_ratio, lower_ratio, body_ratio,
           pre300_ret, high_break_pct, low_pierce_pct, pre300_range_pct
    FROM pin_analysis
    WHERE ${retCol} IS NOT NULL
      AND ${dirCol} IS NOT NULL
      AND ABS(upper_ratio - ?) <= 0.25
      AND ABS(lower_ratio - ?) <= 0.25
      AND ABS(high_break_pct - ?) <= 0.01
      AND ABS(low_pierce_pct - ?) <= 0.01
  `;
  const params = [
    curFeat.upper_ratio,
    curFeat.lower_ratio,
    curFeat.high_break_pct,
    curFeat.low_pierce_pct,
  ];

  if (sameInstOnly && pin.instId) {
    sql += ` AND instId = ?`;
    params.push(pin.instId);
  }

  let candidates = db.prepare(sql).all(...params);

  // 如果严格粗筛样本太少，退一步按影线结构宽松匹配
  if (candidates.length < minSamples) {
    let fallbackSql = `
      SELECT ${retCol} AS ret, ${dirCol} AS dir,
             pin_ret, upper_ratio, lower_ratio, body_ratio,
             pre300_ret, high_break_pct, low_pierce_pct, pre300_range_pct
      FROM pin_analysis
      WHERE ${retCol} IS NOT NULL
        AND ${dirCol} IS NOT NULL
        AND ABS(upper_ratio - ?) <= 0.35
        AND ABS(lower_ratio - ?) <= 0.35
    `;
    const fallbackParams = [curFeat.upper_ratio, curFeat.lower_ratio];
    if (sameInstOnly && pin.instId) {
      fallbackSql += ` AND instId = ?`;
      fallbackParams.push(pin.instId);
    }
    candidates = db.prepare(fallbackSql).all(...fallbackParams);
  }

  if (candidates.length < minSamples) {
    return {
      side: "none",
      reason: `相似历史样本不足（${candidates.length}/${minSamples}）`,
      matchedCount: candidates.length,
      features: curFeat,
    };
  }

  // 2. 计算特征距离并取最相近的最多 30 条样本
  const scored = candidates
    .map((row) => {
      const dist =
        Math.abs(row.upper_ratio - curFeat.upper_ratio) * 2 +
        Math.abs(row.lower_ratio - curFeat.lower_ratio) * 2 +
        Math.abs(row.high_break_pct - curFeat.high_break_pct) * 20 +
        Math.abs(row.low_pierce_pct - curFeat.low_pierce_pct) * 20 +
        Math.abs(row.pre300_ret - curFeat.pre300_ret) * 10 +
        Math.abs(row.pin_ret - curFeat.pin_ret) * 10;
      return { ...row, dist };
    })
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 30);

  // 3. 统计涨跌占比与平均收益
  const upRows = scored.filter((r) => Number(r.dir) === 1);
  const downRows = scored.filter((r) => Number(r.dir) === -1);
  const total = scored.length;

  const upRatio = upRows.length / total;
  const downRatio = downRows.length / total;

  const avgUpRet =
    upRows.length > 0
      ? upRows.reduce((acc, r) => acc + Number(r.ret), 0) / upRows.length
      : 0;
  const avgDownRet =
    downRows.length > 0
      ? Math.abs(downRows.reduce((acc, r) => acc + Number(r.ret), 0) / downRows.length)
      : 0;

  let side = "none";
  let reason = "未达到方向胜率或收益阈值";

  if (upRatio >= minWinRate && upRatio >= downRatio && avgUpRet > feeCost) {
    side = "buy";
    reason = `看涨占比 ${(upRatio * 100).toFixed(1)}%，均涨 ${(avgUpRet * 100).toFixed(3)}%`;
  } else if (downRatio >= minWinRate && downRatio > upRatio && avgDownRet > feeCost) {
    side = "sell";
    reason = `看跌占比 ${(downRatio * 100).toFixed(1)}%，均跌 ${(avgDownRet * 100).toFixed(3)}%`;
  }

  return {
    side, // "buy" | "sell" | "none"
    reason,
    horizonSec: sec,
    matchedCount: total,
    upRatio,
    downRatio,
    avgUpRet,
    avgDownRet,
    features: curFeat,
  };
}

module.exports = {
  db,
  insert,
  insertAnalysis,
  saveAnalysisBatch,
  queryDirectionByPin,
  updateAnalyseStatus,
  getAll,
  getAnalysisByPinId,
};