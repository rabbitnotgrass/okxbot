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

// ==================== 核心监控 ====================

function monitorPosition(position) {
  const { instId } = position;
  const ratio = Number(position.uplRatio);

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

  // 2. 超过固定长度，删除最早的数据
  if (queue.length > QUEUE_LENGTH) {
    queue.shift();
  }

  // 队列未满，不进行判断
  if (queue.length < QUEUE_CHECK_LENGTH) {
    return;
  }

  // 3. 找出最高值、最低值及其位置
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

  // 4. 计算最高和最低收益率的差值
  const diff = maxValue - minValue;

  // 5. 未达到阈值，重置触发状态
  if (diff < DIFF_THRESHOLD) {
    monitor.lastTriggeredDirection = null;
    return;
  }

  // 6. 根据最高值和最低值的先后顺序判断方向
  let direction;

  if (maxIndex < minIndex) {
    direction = "high-to-low";
  } else {
    direction = "low-to-high";
  }

  // 7. 同一个方向持续满足条件，只输出一次
  if (monitor.lastTriggeredDirection === direction) {
    return;
  }

  monitor.lastTriggeredDirection = direction;

  // 8. 输出一句话
  const diffPercent = (diff * 100).toFixed(4);

  const message =
    direction === "high-to-low"
      ? `${instId} 收益率由高到低，最高 ${(maxValue * 100).toFixed(
          4,
        )}%，最低 ${(minValue * 100).toFixed(
          4,
        )}%，差值 ${diffPercent} 个百分点。`
      : `${instId} 收益率由低到高，最低 ${(minValue * 100).toFixed(
          4,
        )}%，最高 ${(maxValue * 100).toFixed(
          4,
        )}%，差值 ${diffPercent} 个百分点。`;

  console.log(message);
  return;
  if(direction == "low-to-high") {
    positionQueues.delete(instId);
  }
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
        // positionsData.forEach((e) =>
        //   args.push({
        //     channel: "positions",
        //     instType: "SWAP",
        //     instId: e.instId,
        //     extraParams: '{"updateInterval": "1000"}',
        //   }),
        // );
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
