
require("dotenv").config();

const http = require("http");
const { getRedis } = require("./util");
const pinDB = require("../pinUtils");

const PORT = Number(process.env.REDIS_HTTP_PORT || 3001);
const HOST = process.env.REDIS_HTTP_HOST || "0.0.0.0";

// 统一返回 JSON
function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });

  res.end(JSON.stringify(data));
}

// 读取 POST 请求体
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", chunk => {
      body += chunk;

      if (body.length > 1024 * 1024) {
        reject(new Error("请求数据不能超过 1MB"));
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("JSON 格式错误"));
      }
    });

    req.on("error", reject);
  });
}

// 校验日期格式
function validateDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
    throw new Error("日期格式必须是 YYYY-MM-DD");
  }

  const [year, month, day] = date.split("-").map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));

  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error("无效的日期");
  }

  return date;
}

// 按北京时间计算当天时间范围
function getBeijingDateRange(date) {
  validateDate(date);

  const [year, month, day] = date.split("-").map(Number);

  // 北京时间 00:00 对应 UTC 前一天 16:00
  const start = Date.UTC(year, month - 1, day) - 8 * 60 * 60 * 1000;
  const end = start + 24 * 60 * 60 * 1000;

  return { start, end };
}

// 自动识别数据库时间戳是秒还是毫秒
function getTimestampScale() {
  const row = pinDB.db.prepare(
    "SELECT MAX(ts) AS latest FROM pins"
  ).get();

  return Number(row?.latest || 0) > 1e12 ? 1 : 1000;
}

// 获取某一天的数据库查询范围
function getQueryRange(date) {
  const { start, end } = getBeijingDateRange(date);
  const scale = getTimestampScale();

  return {
    start: Math.floor(start / scale),
    end: Math.floor(end / scale),
    scale,
  };
}

// 获取当天概览统计
function getPinOverview(date) {
  const { start, end, scale } = getQueryRange(date);

  const where = "ts >= ? AND ts < ?";
  const params = [start, end];

  // 总体统计
  const summary = pinDB.db.prepare(`
    SELECT
      COUNT(*) AS total,
      COUNT(DISTINCT instId) AS instruments,
      SUM(CASE WHEN analyse = 1 THEN 1 ELSE 0 END) AS analysed,
      SUM(CASE WHEN COALESCE(analyse, 0) = 0 THEN 1 ELSE 0 END) AS pending
    FROM pins
    WHERE ${where}
  `).get(...params);

  // 合约排行榜
  const instruments = pinDB.db.prepare(`
    SELECT
      instId,
      COUNT(*) AS total,
      SUM(CASE WHEN analyse = 1 THEN 1 ELSE 0 END) AS analysed,
      MAX(ts) AS latest
    FROM pins
    WHERE ${where}
    GROUP BY instId
    ORDER BY total DESC
    LIMIT 30
  `).all(...params);

  // 每小时记录数量
  const hourlyRows = pinDB.db.prepare(`
    SELECT
      CAST(strftime(
        '%H',
        datetime(
          CASE WHEN ? = 1 THEN ts ELSE ts / 1000 END,
          'unixepoch',
          '+8 hours'
        )
      ) AS INTEGER) AS hour,
      COUNT(*) AS total
    FROM pins
    WHERE ${where}
    GROUP BY hour
    ORDER BY hour
  `).all(scale, ...params);

  const hourlyMap = new Map(
    hourlyRows.map(item => [Number(item.hour), Number(item.total)])
  );

  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    total: hourlyMap.get(hour) || 0,
  }));

  // 价格区间幅度分布
  const amplitudeRows = pinDB.db.prepare(`
    SELECT
      CASE
        WHEN CAST(o AS REAL) <= 0 THEN -1
        WHEN (CAST(h AS REAL) - CAST(l AS REAL))
          / CAST(o AS REAL) * 100 < 0.1 THEN 0
        WHEN (CAST(h AS REAL) - CAST(l AS REAL))
          / CAST(o AS REAL) * 100 < 0.3 THEN 1
        WHEN (CAST(h AS REAL) - CAST(l AS REAL))
          / CAST(o AS REAL) * 100 < 0.5 THEN 2
        WHEN (CAST(h AS REAL) - CAST(l AS REAL))
          / CAST(o AS REAL) * 100 < 1 THEN 3
        ELSE 4
      END AS bucket,
      COUNT(*) AS total
    FROM pins
    WHERE ${where}
    GROUP BY bucket
  `).all(...params);

  const amplitudeLabels = [
    "0% - 0.1%",
    "0.1% - 0.3%",
    "0.3% - 0.5%",
    "0.5% - 1%",
    "1% 以上",
  ];

  const amplitudeMap = new Map(
    amplitudeRows.map(item => [
      Number(item.bucket),
      Number(item.total),
    ])
  );

  const amplitude = amplitudeLabels.map((label, index) => ({
    label,
    total: amplitudeMap.get(index) || 0,
  }));

  return {
    date,
    timezone: "Asia/Shanghai",
    timestampUnit: scale === 1 ? "seconds" : "milliseconds",
    summary: {
      total: Number(summary.total || 0),
      instruments: Number(summary.instruments || 0),
      analysed: Number(summary.analysed || 0),
      pending: Number(summary.pending || 0),
    },
    instruments,
    hourly,
    amplitude,
  };
}

// 获取最新记录
function getLatestPin() {
  const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;

  const row = pinDB.db.prepare(
    `SELECT * FROM pins
     WHERE ts >= ?
     ORDER BY ts DESC, id DESC
     LIMIT 10`
  ).all(fiveMinutesAgo);

  if (row.length === 0) {
    throw new Error("最近5分钟内没有记录");
  }

  return row;
}

// 获取某一天、某个合约的记录
function getPinList(date, instId, limit = 3000) {
  if (!instId) {
    throw new Error("缺少 instId 参数");
  }

  const { start, end } = getQueryRange(date);

  const safeLimit = Math.min(
    Math.max(Number(limit) || 3000, 1),
    5000
  );

  const rows = pinDB.db.prepare(`
    SELECT
      id,
      instId,
      o,
      h,
      l,
      c,
      vol,
      volCcy,
      volCcyQuote,
      ts,
      analyse
    FROM pins
    WHERE ts >= ?
      AND ts < ?
      AND instId = ?
    ORDER BY ts ASC, id ASC
    LIMIT ?
  `).all(start, end, instId, safeLimit);

  return {
    date,
    instId,
    total: rows.length,
    rows,
  };
}

// 启动 HTTP 服务
function startServer() {
  const server = http.createServer(async (req, res) => {
    // 跨域预检
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });

      return res.end();
    }

    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;

    try {
      // Redis 健康检查
      if (req.method === "GET" && pathname === "/health") {
        const redis = await getRedis();
        return sendJson(res, 200, await redis.ping());
      }

      // Redis 原生命令
      if (req.method === "POST" && pathname === "/redis") {
        const { command, args = [] } = await readBody(req);

        if (
          typeof command !== "string" ||
          !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(command)
        ) {
          return sendJson(res, 400, {
            error: "无效的 Redis 命令",
          });
        }

        if (
          !Array.isArray(args) ||
          args.some(arg =>
            !["string", "number", "boolean"].includes(typeof arg)
          )
        ) {
          return sendJson(res, 400, {
            error: "args 必须是字符串、数字或布尔值组成的数组",
          });
        }

        const redis = await getRedis();

        const result = await redis.sendCommand([
          command.toUpperCase(),
          ...args.map(String),
        ]);

        return sendJson(res, 200, result ?? null);
      }

      // SQLite 健康检查
      if (req.method === "GET" && pathname === "/sqlite/health") {
        const result = pinDB.db.prepare("SELECT 1 AS ok").get();

        return sendJson(res, 200, {
          status: "ok",
          database: result.ok === 1,
        });
      }

      // SQLite 单日插针概览
      if (req.method === "GET" && pathname === "/sqlite/pin/overview") {
        const date = url.searchParams.get("date");

        return sendJson(res, 200, getPinOverview(date));
      }

      // SQLite 单日、指定合约记录
      if (req.method === "GET" && pathname === "/sqlite/pin/list") {
        const date = url.searchParams.get("date");
        const instId = url.searchParams.get("instId");
        const limit = url.searchParams.get("limit");

        return sendJson(
          res,
          200,
          getPinList(date, instId, limit)
        );
      }

      // 获取最新记录
      if (req.method === "GET" && pathname === "/sqlite/pin/latest") {
        return sendJson(res, 200, getLatestPin());
      }

      // 兼容旧的 SQLite 全量查询接口
      if (req.method === "GET" && pathname === "/sqlite/pins") {
        const instId = url.searchParams.get("instId");
        const start = url.searchParams.get("start");
        const end = url.searchParams.get("end");
        const analyse = url.searchParams.get("analyse");
        const limit = Math.min(
          Math.max(Number(url.searchParams.get("limit")) || 100, 1),
          1000
        );
        const offset = Math.max(
          Number(url.searchParams.get("offset")) || 0,
          0
        );

        const conditions = [];
        const params = [];

        if (instId) {
          conditions.push("instId = ?");
          params.push(instId);
        }

        if (start !== null) {
          conditions.push("ts >= ?");
          params.push(Number(start));
        }

        if (end !== null) {
          conditions.push("ts <= ?");
          params.push(Number(end));
        }

        if (analyse !== null) {
          conditions.push("analyse = ?");
          params.push(Number(analyse));
        }

        const where = conditions.length
          ? `WHERE ${conditions.join(" AND ")}`
          : "";

        const rows = pinDB.db.prepare(`
          SELECT *
          FROM pins
          ${where}
          ORDER BY ts DESC, id DESC
          LIMIT ? OFFSET ?
        `).all(...params, limit, offset);

        return sendJson(res, 200, {
          total: rows.length,
          data: rows,
        });
      }

      // 根据 ID 获取单条记录
      const pinMatch = pathname.match(/^\/sqlite\/pins\/(\d+)$/);

      if (req.method === "GET" && pinMatch) {
        const row = pinDB.db.prepare(
          "SELECT * FROM pins WHERE id = ?"
        ).get(Number(pinMatch[1]));

        if (!row) {
          return sendJson(res, 404, {
            error: "记录不存在",
          });
        }

        return sendJson(res, 200, row);
      }

      // SQLite 数据库统计
      if (req.method === "GET" && pathname === "/sqlite/stats") {
        const result = pinDB.db.prepare(`
          SELECT
            COUNT(*) AS total,
            COUNT(DISTINCT instId) AS instruments
          FROM pins
        `).get();

        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, {
        error: "接口不存在",
      });

    } catch (err) {
      console.error("HTTP 服务错误:", err);

      return sendJson(res, 400, {
        error: err.message || "请求失败",
      });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`Redis / SQLite HTTP 服务已启动: http://${HOST}:${PORT}`);
  });

  server.on("error", err => {
    console.error("HTTP Server 错误:", err);
  });

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
};
