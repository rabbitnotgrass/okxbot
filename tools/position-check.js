require("dotenv").config();

const { instruments, accountLeverageInfo, positions } = require("../okxapis");
const { createSocket, createLoginMessage } = require("../utils");
const EventEmitter = require("events");

const privateWsUrl = "wss://ws.okx.com/ws/v5/private";


// 固定队列长度
const QUEUE_LENGTH = 11;
const QUEUE_CHECK_LENGTH = 5;
const DIFF_THRESHOLD = 0.15;
const positionQueues = new Map();

const QUEUE_CONFIGS = {
  short: {
    name: "短周期",
    length: 11,
    minSamples: 5,
    diffThreshold: 0.15,
  },
  long: {
    name: "长周期",
    length: 60,
    minSamples: 5,
    diffThreshold: 0.15,
  },
};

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

function analyzeQueue(instId, monitor, config, ratio) {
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
  const direction =
    maxIndex < minIndex
      ? "high-to-low"
      : "low-to-high";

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
}

// ==================== 核心监控 ====================
function analyzeQueue(instId, monitor, config, ratio) {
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
  const direction =
    maxIndex < minIndex
      ? "high-to-low"
      : "low-to-high";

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
}

// ==================== 核心监控 ====================

function monitorPosition(position) {
  const { instId } = position;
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
  analyzeQueue(
    instId,
    monitor.short,
    QUEUE_CONFIGS.short,
    ratio
  );

  analyzeQueue(
    instId,
    monitor.long,
    QUEUE_CONFIGS.long,
    ratio
  );
}

async function main() {
  const positionsData = await positions();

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
        const args = [{ channel: "orders", instType: "SWAP" }, { channel: "positions", instType: "SWAP", extraParams: '{"updateInterval": "1000"}' }];
        api.send({ op: "subscribe", args });
        return;
      }
      if (data.event === "error") {
        console.log("private error", data);
        return;
      }

      if (!data?.data) return;

      const channel = data.arg?.channel;
      if (channel == "positions") {
        for (const position of data.data) {
          if(position.pos == 0) {
            console.log(position)
            positionQueues.delete(position.instId);
            continue;
          }
          monitorPosition(position);
        }

        return;
      }
      if(channel == "orders"){
        // console.log(data.data)
      }
    },
  });
}

main();
