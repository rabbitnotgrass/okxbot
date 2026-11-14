// redis快速设置工具
require("dotenv").config();

const { Redis } = require("@upstash/redis");
const readline = require("readline");

const redis = Redis.fromEnv();

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: "redis> ",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------- Redis 命令 -------------------------

const commands = {
  async hadd(coin, side, price) {
    const key = process.env.OKXLOWHIGH;
    if (!key) {
      return console.log("OKXLOWHIGH 环境变量未设置");
    }

    await redis.hset(key, {
      [`${coin.toUpperCase()}-USDT-SWAP`]: JSON.stringify({ side, price }),
    });
  },

  async hrem(coin) {
    const key = process.env.OKXLOWHIGH;
    if (!key) {
      return console.log("OKXLOWHIGH 环境变量未设置");
    }

    await redis.hdel(key, `${coin.toUpperCase()}-USDT-SWAP`);
  },

  async hall() {
    const key = process.env.OKXLOWHIGH;
    if (!key) {
      return console.log("OKXLOWHIGH 环境变量未设置");
    }

    const result = await redis.hgetall(key);

    console.log(`Hash 集合所有元素: ${Object.keys(result).length}`);
    console.log(result);
  },

  // 添加 Set 集合（自动追加 -USDT-SWAP）
  async skip(...values) {
    const key = process.env.OKXPINSKIP;
    if (!key || !values.length) {
      return console.log("用法: sadd <key> <coin...>");
    }

    const instIds = values.map((coin) => {
      coin = coin.toUpperCase();

      // 已经有完整合约名称则不重复追加
      if (coin.endsWith("-USDT-SWAP")) {
        return coin;
      }

      return `${coin}-USDT-SWAP`;
    });

    const result = await redis.sadd(key, ...instIds);

    console.log(`添加完成: ${result} 个新元素`);
    console.log(instIds);
  },

  // 从 Set 集合移除元素（自动追加 -USDT-SWAP）
  async rem(...values) {
    const key = process.env.OKXPINSKIP;
    if (!key || !values.length) {
      return console.log("用法: rem <key> <coin...>");
    }

    const instIds = values.map((coin) => {
      coin = coin.toUpperCase();

      // 已经有完整合约名称则不重复追加
      if (coin.endsWith("-USDT-SWAP")) {
        return coin;
      }

      return `${coin}-USDT-SWAP`;
    });

    const result = await redis.srem(key, ...instIds);

    console.log(`移除完成: ${result} 个元素`);
    console.log(instIds);
  },

  // 查看 Set 集合所有元素
  async all(key = process.env.OKXPINSKIP) {
    if (!key) {
      return console.log("用法: all <key>");
    }

    const result = await redis.smembers(key);

    console.log(`Set 集合所有元素: ${result.length}`);
    console.log(result);
  },

  // 查看帮助
  help() {
    console.log(`
========== Redis CLI 命令 ==========

  help                         查看帮助
  ping                         测试 Redis 连接
  info                         查看连接状态

  get <key>                    获取数据
  set <key> <value>            写入数据
  del <key>                    删除数据
  exists <key>                 判断 key 是否存在
  ttl <key>                    查看剩余过期时间
  expire <key> <seconds>       设置过期时间
  persist <key>                移除过期时间

  keys <pattern>               搜索 key，例如 okx:*
  type <key>                   查看数据类型
  len <key>                    查看数据长度
  json <key>                   格式化查看 JSON

  incr <key>                   数值加一
  decr <key>                   数值减一

  clear                        清空控制台
  exit                         退出

====================================
`);
  },

  async ping() {
    console.log(await redis.ping());
  },

  async info() {
    console.log("Redis 连接配置正常");
    console.log("PING:", await redis.ping());
  },

  async get(key) {
    if (!key) return console.log("缺少 key");

    const result = await redis.get(key);
    console.log(result);
  },

  async set(key, ...value) {
    if (!key || !value.length) {
      return console.log("用法: set <key> <value>");
    }

    const raw = value.join(" ");

    let parsed = raw;

    try {
      parsed = JSON.parse(raw);
    } catch {}

    await redis.set(key, parsed);
    console.log("写入成功:", key);
  },

  async del(key) {
    if (!key) return console.log("缺少 key");

    console.log("删除数量:", await redis.del(key));
  },

  async exists(key) {
    if (!key) return console.log("缺少 key");

    console.log(await redis.exists(key));
  },

  async ttl(key) {
    if (!key) return console.log("缺少 key");

    console.log(await redis.ttl(key));
  },

  async expire(key, seconds) {
    if (!key || !seconds) {
      return console.log("用法: expire <key> <seconds>");
    }

    console.log(await redis.expire(key, Number(seconds)));
  },

  async persist(key) {
    if (!key) return console.log("缺少 key");

    console.log(await redis.persist(key));
  },

  async keys(pattern = "*") {
    const result = await redis.keys(pattern);

    console.log(`共找到 ${result.length} 个 key`);

    result.forEach((key) => console.log(key));
  },

  async type(key) {
    if (!key) return console.log("缺少 key");

    console.log(await redis.type(key));
  },

  async len(key) {
    if (!key) return console.log("缺少 key");

    const type = await redis.type(key);

    if (type === "string") {
      const value = await redis.get(key);
      console.log(value == null ? 0 : Buffer.byteLength(String(value)));
    } else if (type === "list") {
      console.log(await redis.llen(key));
    } else if (type === "set") {
      console.log(await redis.scard(key));
    } else if (type === "zset") {
      console.log(await redis.zcard(key));
    } else if (type === "hash") {
      console.log(await redis.hlen(key));
    } else {
      console.log("不支持的类型:", type);
    }
  },

  async json(key) {
    if (!key) return console.log("缺少 key");

    const result = await redis.get(key);

    if (result == null) {
      return console.log("Key 不存在");
    }

    console.log(JSON.stringify(result, null, 2));
  },

  async incr(key) {
    if (!key) return console.log("缺少 key");

    console.log(await redis.incr(key));
  },

  async decr(key) {
    if (!key) return console.log("缺少 key");

    console.log(await redis.decr(key));
  },

  clear() {
    console.clear();
  },

  exit() {
    console.log("退出 Redis CLI");
    rl.close();
    process.exit(0);
  },
};

// ------------------------- 命令解析 -------------------------

async function execute(line) {
  line = line.trim();

  if (!line) return;

  const [command, ...args] = line.match(/"[^"]*"|'[^']*'|\S+/g) || [];

  if (!command) return;

  const name = command.toLowerCase();

  const handler = commands[name];

  if (!handler) {
    console.log(`未知命令: ${name}，输入 help 查看帮助`);
    return;
  }

  const parsedArgs = args.map((arg) => {
    if (
      (arg.startsWith('"') && arg.endsWith('"')) ||
      (arg.startsWith("'") && arg.endsWith("'"))
    ) {
      return arg.slice(1, -1);
    }

    return arg;
  });

  try {
    await handler(...parsedArgs);
  } catch (error) {
    console.error("执行失败:", error.message || error);
  }
}

// ------------------------- 启动 -------------------------

async function main() {
  try {
    console.log("Redis CLI 正在连接...");
    console.log("PING:", await redis.ping());
    console.log(`
skip <coin...>                 添加 Set 集合（自动追加 -USDT-SWAP）
rem <coin...>                 从 Set 集合移除元素（自动追加 -USDT-SWAP）
all                          查看 Set 集合所有元素
hadd eth buy 0.7            添加 Hash 字段值
hrem eth         从 Hash 移除字段值
hall
        `);
    rl.prompt();

    rl.on("line", async (line) => {
      await execute(line);
      rl.prompt();
    });

    rl.on("close", () => {
      console.log("\nRedis CLI 已退出");
      process.exit(0);
    });
  } catch (error) {
    console.error("Redis 连接失败:", error.message || error);
    process.exit(1);
  }
}

main();
