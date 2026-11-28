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
function getAll() {
  return db.prepare(`
    SELECT * FROM pins
    ORDER BY ts DESC
  `).all();
}

// 查询某条分析记录
function getAnalysisByPinId(pinId) {
  return db.prepare(`
    SELECT * FROM pin_analysis WHERE pin_id = ?
  `).get(pinId);
}

module.exports = {
  db,
  insert,
  insertAnalysis,
  saveAnalysisBatch,
  updateAnalyseStatus,
  getAll,
  getAnalysisByPinId,
};