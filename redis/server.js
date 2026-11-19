
require("dotenv").config();

const http = require("http");
const { getRedis } = require("./util");
const pinDB = require("../pinUtils");

const PORT = Number(process.env.REDIS_HTTP_PORT || 3001);
const HOST = process.env.REDIS_HTTP_HOST || "0.0.0.0";

// 返回 JSON 数据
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

// 验证非负整数参数
function parseInteger(value, defaultValue) {
  if (value === null) return defaultValue;

  if (!/^\d+$/.test(value)) {
    return null;
  }

  const number = Number(value);

  if (!Number.isSafeInteger(number)) {
    return null;
  }

  return number;
}

// 检查 SQLite 数据库连接
function checkSQLite() {
  return pinDB.db.prepare("SELECT 1 AS result").get();
}

// 获取 SQLite 插针历史数据
function getSQLitePins(params) {
  const instId = params.get("instId");
  const start = parseInteger(params.get("start"), null);
  const end = parseInteger(params.get("end"), null);
  const analyse = params.get("analyse");

  // 默认返回 100 条，最多返回 1000 条
  const limit = parseInteger(params.get("limit"), 100);
  const offset = parseInteger(params.get("offset"), 0);

  // 验证分页参数
  if (
    limit === null ||
    offset === null ||
    limit < 1 ||
    limit > 1000
  ) {
    throw new Error("分页参数无效，limit 范围为 1-1000");
  }

  // 验证时间参数
  if (
    (params.has("start") && start === null) ||
    (params.has("end") && end === null)
  ) {
    throw new Error("时间参数必须是有效的非负整数时间戳");
  }

  if (start !== null && end !== null && start > end) {
    throw new Error("开始时间不能大于结束时间");
  }

  // 验证分析状态
  if (
    analyse !== null &&
    !["0", "1"].includes(analyse)
  ) {
    throw new Error("analyse 只能是 0 或 1");
  }

  // 动态构建查询条件
  const conditions = [];
  const values = [];

  if (instId) {
    conditions.push("instId = ?");
    values.push(instId);
  }

  if (start !== null) {
    conditions.push("ts >= ?");
    values.push(start);
  }

  if (end !== null) {
    conditions.push("ts <= ?");
    values.push(end);
  }

  if (analyse !== null) {
    conditions.push("analyse = ?");
    values.push(Number(analyse));
  }

  const where = conditions.length
    ? `WHERE ${conditions.join(" AND ")}`
    : "";

  // 获取符合条件的数据总数
  const total = pinDB.db.prepare(`
    SELECT COUNT(*) AS total
    FROM pins
    ${where}
  `).get(...values).total;

  // 获取分页数据，按照时间倒序排列
  const data = pinDB.db.prepare(`
    SELECT *
    FROM pins
    ${where}
    ORDER BY ts DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(...values, limit, offset);

  return {
    total,
    limit,
    offset,
    data,
  };
}

// 根据 ID 获取 SQLite 单条插针记录
function getSQLitePinById(id) {
  return pinDB.db.prepare(`
    SELECT *
    FROM pins
    WHERE id = ?
  `).get(id) || null;
}

// 获取 SQLite 数据库统计信息
function getSQLiteStats() {
  return pinDB.db.prepare(`
    SELECT
      COUNT(*) AS total,
      COUNT(DISTINCT instId) AS instruments,
      MIN(ts) AS earliest,
      MAX(ts) AS latest,
      COALESCE(
        SUM(CASE WHEN analyse = 1 THEN 1 ELSE 0 END),
        0
      ) AS analysed,
      COALESCE(
        SUM(CASE WHEN analyse = 0 THEN 1 ELSE 0 END),
        0
      ) AS unanalyzed
    FROM pins
  `).get();
}

// 启动 HTTP 服务
function startServer() {
  const server = http.createServer(async (req, res) => {

    // 处理跨域预检请求
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });

      return res.end();
    }

    const pathname = new URL(
      req.url,
      `http://${req.headers.host || "localhost"}`
    ).pathname;

    try {

      // Redis 健康检查
      if (req.method === "GET" && pathname === "/health") {
        const redis = await getRedis();
        const result = await redis.ping();

        return sendJson(res, 200, result);
      }

      // Redis 原生命令接口
      if (req.method === "POST" && pathname === "/redis") {
        const { command, args = [] } = await readBody(req);

        // 验证 Redis 命令名称
        if (
          typeof command !== "string" ||
          !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(command)
        ) {
          return sendJson(res, 400, {
            error: "无效的 Redis 命令",
          });
        }

        // 验证 Redis 命令参数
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

        // 执行 Redis 原生命令
        const result = await redis.sendCommand([
          command.toUpperCase(),
          ...args.map(String),
        ]);

        return sendJson(res, 200, result ?? null);
      }

      // SQLite 健康检查
      if (req.method === "GET" && pathname === "/sqlite/health") {
        const result = checkSQLite();

        return sendJson(res, 200, {
          status: "ok",
          database: "sqlite",
          result,
        });
      }

      // SQLite 获取插针历史数据
      if (req.method === "GET" && pathname === "/sqlite/pins") {
        const params = new URL(
          req.url,
          `http://${req.headers.host || "localhost"}`
        ).searchParams;

        const result = getSQLitePins(params);

        return sendJson(res, 200, result);
      }

      // SQLite 根据 ID 获取单条插针数据
      if (
        req.method === "GET" &&
        /^\/sqlite\/pins\/\d+$/.test(pathname)
      ) {
        const id = Number(pathname.split("/").pop());

        if (!Number.isSafeInteger(id) || id < 1) {
          return sendJson(res, 400, {
            error: "无效的 ID",
          });
        }

        const result = getSQLitePinById(id);

        return sendJson(res, 200, result);
      }

      // SQLite 获取数据统计信息
      if (req.method === "GET" && pathname === "/sqlite/stats") {
        const result = getSQLiteStats();

        return sendJson(res, 200, result);
      }

      // 未匹配到任何接口
      return sendJson(res, 404, {
        error: "接口不存在",
      });

    } catch (err) {
      console.error("HTTP 服务错误:", err.message);

      return sendJson(res, 500, {
        error: err.message,
      });
    }
  });

  // 监听 HTTP 端口
  server.listen(PORT, HOST, () => {
    console.log(`Redis HTTP 服务已启动: http://${HOST}:${PORT}`);
  });

  // 监听 HTTP 服务错误
  server.on("error", err => {
    console.error("HTTP Server 错误:", err);
  });

  return server;
}

// 直接运行当前文件时启动服务
if (require.main === module) {
  startServer();
}

// 导出启动方法
module.exports = {
  startServer,
};
