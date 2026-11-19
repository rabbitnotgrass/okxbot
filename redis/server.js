
require('dotenv')
const http = require("http");
const { getRedis } = require("./util");
const pinDB = require("./pinUtils");

const PORT = Number(process.env.REDIS_HTTP_PORT || 3001);
const HOST = process.env.REDIS_HTTP_HOST || "0.0.0.0";

// 返回 JSON
function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });

  res.end(JSON.stringify(data));
}

// 读取请求体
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

    const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;

    try {
      // 健康检查
      if (req.method === "GET" && pathname === "/health") {
        const redis = await getRedis();
        const result = await redis.ping();

        return sendJson(res, 200, result);
      }

      // Redis 命令接口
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

        // 直接执行 Redis 原生命令
        const result = await redis.sendCommand([
          command.toUpperCase(),
          ...args.map(String),
        ]);

        // 直接返回 Redis 命令结果
        return sendJson(res, 200, result ?? null);
      }

      sendJson(res, 404, {
        error: "接口不存在",
      });

    } catch (err) {
      console.error("Redis HTTP 错误:", err.message);

      sendJson(res, 500, {
        error: err.message,
      });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`Redis HTTP 服务已启动: http://${HOST}:${PORT}`);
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
