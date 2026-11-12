
require("dotenv").config();

const { positions } = require("../okxapis");
const { createSocket, createLoginMessage } = require("../utils");
const EventEmitter = require("events");

const privateWsUrl = "wss://ws.okx.com/ws/v5/private";

// ==================== 监控参数 ====================

// 固定队列长度
const QUEUE_LENGTH = 10;

// 收益率差值阈值
// uplRatio 是小数：0.1 = 10个百分点
const DIFF_THRESHOLD = 0.1;

// 持仓推送间隔
const UPDATE_INTERVAL = "1000";

// 每个合约最多等待执行的事件数量
const MAX_PENDING_EVENTS = 5;

// ==================== 内存状态 ====================

// 收益率监控队列
const positionQueues = new Map();

// 事件中心
const eventBus = new EventEmitter();

// 每个合约独立的待执行事件队列
const executionQueues = new Map();

// 正在执行的合约
const executingInstruments = new Set();

// 事件编号
let eventSequence = 0;

// ==================== 事件生产者 ====================

function emitPositionEvent(position, monitor, direction, maxValue, minValue, diff) {
  const event = {
    eventId: ++eventSequence,

    instId: position.instId,

    // 持仓信息快照
    pos: position.pos,
    posSide: position.posSide,

    // 触发方向
    direction,

    // 收益率数据
    maxValue,
    minValue,
    diff,

    // 触发时的最新收益率
    currentRatio: Number(position.uplRatio),

    // 触发时间
    timestamp: Date.now(),
  };

  // 只派发事件，不在这里执行下单
  eventBus.emit("position:signal", event);
}

// ==================== 核心监控 ====================

function monitorPosition(position) {
  const { instId } = position;

  if (!instId) return;

  const pos = Number(position.pos);
  const ratio = Number(position.uplRatio);

  // 持仓关闭，清理队列
  if (Number.isFinite(pos) && pos === 0) {
    positionQueues.delete(instId);
    return;
  }

  if (!Number.isFinite(ratio)) return;

  // 获取或创建队列
  let monitor = positionQueues.get(instId);

  if (!monitor) {
    monitor = {
      samples: [],
      lastTriggeredDirection: null,
    };

    positionQueues.set(instId, monitor);
  }

  const queue = monitor.samples;

  // 1. 加入最新收益率
  queue.push(ratio);

  // 2. 保持固定长度
  if (queue.length > QUEUE_LENGTH) {
    queue.shift();
  }

  // 队列未满，不判断
  if (queue.length < QUEUE_LENGTH) {
    return;
  }

  // 3. 找最高值和最低值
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

  // 4. 计算差值
  const diff = maxValue - minValue;

  // 5. 未达到阈值，重置触发状态
  if (diff < DIFF_THRESHOLD) {
    monitor.lastTriggeredDirection = null;
    return;
  }

  // 6. 判断方向
  const direction =
    maxIndex < minIndex
      ? "high-to-low"
      : "low-to-high";

  // 7. 同一方向只触发一次
  if (monitor.lastTriggeredDirection === direction) {
    return;
  }

  monitor.lastTriggeredDirection = direction;

  // 8. 生成事件
  emitPositionEvent(
    position,
    monitor,
    direction,
    maxValue,
    minValue,
    diff,
  );
}

// ==================== 事件消费者 ====================

// 收到事件后，放进对应合约的执行队列
function enqueueExecution(event) {
  const { instId } = event;

  let queue = executionQueues.get(instId);

  if (!queue) {
    queue = [];
    executionQueues.set(instId, queue);
  }

  // 队列已满，拒绝继续堆积旧事件
  if (queue.length >= MAX_PENDING_EVENTS) {
    console.warn(
      `[执行队列已满] ${instId}，丢弃事件 ${event.eventId}`,
    );
    return;
  }

  queue.push(event);

  console.log(
    `[事件入队] ${instId} | ${event.direction} | 事件ID: ${event.eventId}`,
  );

  // 启动该合约的执行器
  runExecutionQueue(instId);
}

// ==================== 独立执行器 ====================

async function runExecutionQueue(instId) {
  // 同一个合约不能同时执行多个事件
  if (executingInstruments.has(instId)) {
    return;
  }

  const queue = executionQueues.get(instId);

  if (!queue || queue.length === 0) {
    return;
  }

  executingInstruments.add(instId);

  try {
    while (queue.length > 0) {
      const event = queue.shift();

      try {
        await executeSignalEvent(event);
      } catch (error) {
        console.error(
          `[事件执行失败] ${instId} | 事件ID: ${event.eventId}`,
          error,
        );
      }
    }
  } finally {
    executingInstruments.delete(instId);

    if (queue.length === 0) {
      executionQueues.delete(instId);
    } else {
      // 如果还有新事件，继续执行
      runExecutionQueue(instId);
    }
  }
}

// ==================== 业务执行入口 ====================

async function executeSignalEvent(event) {
  const {
    eventId,
    instId,
    direction,
    maxValue,
    minValue,
    diff,
    currentRatio,
    pos,
    timestamp,
  } = event;

  console.log("\n========== 开始处理监控事件 ==========");

  console.log("事件ID：", eventId);
  console.log("合约：", instId);

  console.log(
    "方向：",
    direction === "high-to-low"
      ? "收益率由高到低"
      : "收益率由低到高",
  );

  console.log("最高收益率：", (maxValue * 100).toFixed(4) + "%");
  console.log("最低收益率：", (minValue * 100).toFixed(4) + "%");
  console.log("差值：", (diff * 100).toFixed(4), "个百分点");
  console.log("当前收益率：", (currentRatio * 100).toFixed(4) + "%");
  console.log("持仓数量：", pos);
  console.log("触发时间：", new Date(timestamp).toLocaleString());

  console.log("======================================\n");

  // TODO 以后在这里接入自动挂单逻辑
  //
  // 建议执行顺序：
  //
  // 1. 重新查询该合约当前持仓
  // 2. 确认仓位仍然存在
  // 3. 检查是否已经有未完成的挂单
  // 4. 根据 direction 计算目标挂单价格
  // 5. 生成唯一 clOrdId
  // 6. 提交限价单
  // 7. 查询订单状态，确认是否成功
  //
  // 注意：这里暂时不真正下单。

}

// ==================== 绑定事件监听 ====================

// WebSocket 监控触发事件后，只负责入队
eventBus.on("position:signal", (event) => {
  enqueueExecution(event);
});

// ==================== WebSocket ====================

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
      let data;

      try {
        data = JSON.parse(raw);
      } catch (error) {
        return;
      }

      // 登录成功
      if (data.event === "login") {
        if (data.code !== "0") {
          console.error("private login failed", data);
          return;
        }

        const args = [
          {
            channel: "orders",
            instType: "SWAP",
          },
        ];

        positionsData.forEach((e) => {
          args.push({
            channel: "positions",
            instType: "SWAP",
            instId: e.instId,
            extraParams: JSON.stringify({
              updateInterval: UPDATE_INTERVAL,
            }),
          });
        });

        api.send({
          op: "subscribe",
          args,
        });

        console.log("private websocket login success");

        return;
      }

      if (data.event === "error") {
        console.error("private error", data);
        return;
      }

      if (!Array.isArray(data?.data)) {
        return;
      }

      const channel = data.arg?.channel;

      // 持仓推送
      if (channel === "positions") {
        for (const position of data.data) {
          monitorPosition(position);
        }

        return;
      }

      // 订单推送
      if (channel === "orders") {
        // 后续在这里处理订单状态
        return;
      }
    },
  });

  return privateSocket;
}

main().catch((error) => {
  console.error("main error:", error);
});
