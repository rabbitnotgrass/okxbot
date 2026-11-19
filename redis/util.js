
// redis客户端
const { createClient } = require("redis");

const redis = createClient({
  socket: {
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number(process.env.REDIS_PORT || 6379),
  },
  password: process.env.REDIS_PASSWORD || undefined,
});

redis.on("error", (err) => {
  console.error("Redis 错误:", err);
});

let connecting;

/**
 * 确保 Redis 已连接
 */
async function connectRedis() {
  if (redis.isReady) return redis;

  if (!connecting) {
    connecting = redis.connect().finally(() => {
      connecting = null;
    });
  }

  await connecting;
  return redis;
}

/**
 * 获取 Redis 客户端
 */
async function getRedis() {
  await connectRedis();
  return redis;
}

module.exports = {
  redis,
  connectRedis,
  getRedis,
};
