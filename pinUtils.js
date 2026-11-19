
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const dataDir = path.join(__dirname, "data");

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(
  path.join(dataDir, "pins.db")
);

// 开启 WAL 模式
db.pragma("journal_mode = WAL");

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
-- 按时间查询
CREATE INDEX IF NOT EXISTS idx_pins_ts
ON pins(ts);

-- 按合约和时间查询
CREATE INDEX IF NOT EXISTS idx_pins_inst_ts
ON pins(instId, ts);

-- 查询未分析数据
CREATE INDEX IF NOT EXISTS idx_pins_analyse
ON pins(analyse);
`);

// 插入数据
function insert(instId, o, h, l, c, vol, volCcy, volCcyQuote, ts) {
  return db.prepare(`
    INSERT INTO pins (instId, o, h, l, c, vol, volCcy, volCcyQuote, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(instId, o, h, l, c, vol, volCcy, volCcyQuote, ts);
}

// 查询数据
function getAll() {
  return db.prepare(`
    SELECT * FROM pins
    ORDER BY ts DESC
  `).all();
}

module.exports = {
  db,
  insert,
  getAll,
};
