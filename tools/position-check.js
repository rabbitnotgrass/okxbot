require("dotenv").config();

const { instruments, accountLeverageInfo, positions, order } = require("../okxapis");
const { createSocket, createLoginMessage } = require("../utils");
const { getRedis } = require("../redis/util");

const privateWsUrl = "wss://ws.okx.com/ws/v5/private";

// ==================== 监控配置 ====================

const QUEUE_CONFIGS = {
  short: {
    name: "短周期",
    length: 10,
    minSamples: 5,
    diffThreshold: 0.22,
  },
  long: {
    name: "长周期",
    length: 60,
    minSamples: 10,
    diffThreshold: 0.55,
  },
};

// 每个交易对独立维护两个队列
const positionQueues = new Map();
let redis;

// ==================== 创建队列 ====================

function createMonitor() {
  return {
    short: {
      samples: [],
      lastTriggeredDirection: null,
    },
    long: {
      samples: [],
      lastTriggeredDirection: null,
    },
  };
}

// ==================== 单个队列监控 ====================

function analyzeQueue(instId, monitor, config, ratio, pos) {

  if(ratio < - 0.34) {
    console.log("出现负利率，加入跳过列表", instId);
    redis.sAdd("low:high:skip",instId);
  }
  if(ratio > 0.82) {
    positionQueues.delete(instId);
    const info = {
      instId,
      ordType: "optimal_limit_ioc",
      tdMode: "isolated",
      sz: Math.abs(pos),
      side: Number(pos) > 0 ? "sell" : "buy",
    }
    console.log('盈利大于0.69平仓处理', info, pos);
    order(info);
    return;
  }
  const queue = monitor.samples;

  // 1. 加入最新收益率
  queue.push(ratio);

  // 2. 保持固定队列长度
  if (queue.length > config.length) {
    queue.shift();
  }

  // 3. 样本不足，不进行判断
  if (queue.length < config.minSamples) {
    return;
  }

  // 4. 查找最高值、最低值及位置
  let maxValue = queue[0];
  let minValue = queue[0];

  let maxIndex = 0;
  let minIndex = 0;

  for (let i = 1; i < queue.length; i++) {
    if (queue[i] > maxValue) {
      maxValue = queue[i];
      maxIndex = i;
    }

    if (queue[i] < minValue) {
      minValue = queue[i];
      minIndex = i;
    }
  }

  // 5. 计算差值
  const diff = maxValue - minValue;

  // 6. 未达到阈值，重置触发状态
  if (diff < config.diffThreshold) {
    monitor.lastTriggeredDirection = null;
    return;
  }

  // 7. 判断高低点先后顺序
  const direction = maxIndex < minIndex ? "high-to-low" : "low-to-high";

  // 8. 同方向不重复触发
  if (monitor.lastTriggeredDirection === direction) {
    return;
  }

  monitor.lastTriggeredDirection = direction;

  // 9. 输出监控信息
  const diffPercent = (diff * 100).toFixed(4);

  const message =
    direction === "high-to-low"
      ? `${instId} [${config.name} ${config.length}] 收益率由高到低，最高 ${(maxValue * 100).toFixed(4)}%，最低 ${(minValue * 100).toFixed(4)}%，差值 ${diffPercent} 个百分点。`
      : `${instId} [${config.name} ${config.length}] 收益率由低到高，最低 ${(minValue * 100).toFixed(4)}%，最高 ${(maxValue * 100).toFixed(4)}%，差值 ${diffPercent} 个百分点。`;

  console.log(message);
  
  if((direction == "low-to-high" && Math.abs(pos) > 0 && ratio > 0.3) || ratio > 0.75) {
    positionQueues.delete(instId);
    const info = {
      instId,
      ordType: "optimal_limit_ioc",
      tdMode: "isolated",
      sz: Math.abs(pos),
      side: Number(pos) > 0 ? "sell" : "buy",
    }
    console.log('尝试下单信息', info, pos);
    order(info);
  }
}

// ==================== 核心监控 ====================

function monitorPosition(position) {
  const { instId, pos } = position;
  const ratio = Number(position.uplRatio);

  if (!instId || !Number.isFinite(ratio)) {
    return;
  }

  // 获取或创建交易对监控器
  let monitor = positionQueues.get(instId);

  if (!monitor) {
    monitor = createMonitor();
    positionQueues.set(instId, monitor);
  }

  // 两个队列分别计算
  analyzeQueue(instId, monitor.short, QUEUE_CONFIGS.short, ratio, pos);

  // analyzeQueue(instId, monitor.long, QUEUE_CONFIGS.long, ratio);
}

// ==================== WebSocket ====================

async function main() {
  redis = await getRedis();
  const privateSocket = createSocket({
    name: "private",
    url: privateWsUrl,

    onOpen(api) {
      const timestamp = Math.floor(Date.now() / 1000);

      api.send(
        createLoginMessage(
          timestamp,
          process.env.APIKEY,
          process.env.PASSPHRASE,
          process.env.SECRETKEY,
        ),
      );
    },

    onMessage(raw, api) {
      const data = JSON.parse(raw);

      if (data.event === "login") {
        if (data.code !== "0") {
          console.log("private login failed", data);
          return;
        }

        const args = [
          {
            channel: "orders",
            instType: "SWAP",
          },
          {
            channel: "positions",
            instType: "SWAP",
            extraParams: '{"updateInterval": "1000"}',
          },
        ];

        api.send({
          op: "subscribe",
          args,
        });

        return;
      }

      if (data.event === "error") {
        console.log("private error", data);
        return;
      }

      if (!data?.data) return;

      const channel = data.arg?.channel;

      // 持仓更新
      if (channel === "positions") {
        for (const position of data.data) {
          // 持仓已经清零，删除两个队列
          if (Number(position.pos) === 0) {
            positionQueues.delete(position.instId);
            continue;
          }

          monitorPosition(position);
        }

        return;
      }

      // 订单更新
      if (channel === "orders") {
        // 后续处理订单事件
      }
    },
  });
}

main();
