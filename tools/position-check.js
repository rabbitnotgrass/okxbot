require("dotenv").config();

const { instruments, accountLeverageInfo, positions, order } = require("../okxapis");
const { createSocket, createLoginMessage } = require("../utils");

const privateWsUrl = "wss://ws.okx.com/ws/v5/private";

// ==================== 监控配置 ====================

const QUEUE_CONFIGS = {
  short: {
    name: "短周期",
    length: 15,
    minSamples: 5,
    riseThreshold: 0.17,     // 区间最低到最高需拉升至少 17%
    pullbackThreshold: 0.03, // 从最高点回撤 3% 触发平仓（尽量贴近高点）
  },
  long: {
    name: "长周期",
    length: 60,
    minSamples: 10,
    riseThreshold: 0.45,     // 长周期需拉升至少 45%
    pullbackThreshold: 0.05, // 长周期允许 5% 回撤再确认见顶
  },
};

// 每个交易对独立维护状态
const positionMonitors = new Map();

function createMonitor() {
  return {
    isClosing: false, // 防止重复下单
    short: {
      samples: [],
      armed: false,      // 是否已进入“冲高待回落”观察状态
      peakRatio: null,   // 本轮拉升记录的最高收益率
      lastAlertDir: null,
    },
    long: {
      samples: [],
      armed: false,
      peakRatio: null,
      lastAlertDir: null,
    },
  };
}

// ==================== 单个队列监控 ====================

function analyzeQueue(instId, monitor, state, config, ratio, pos) {
  const queue = state.samples;

  queue.push(ratio);
  if (queue.length > config.length) {
    queue.shift();
  }

  if (queue.length < config.minSamples) {
    return;
  }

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

  const diff = maxValue - minValue;

  // 1. 监控日志（保留原有方向提示，避免未达阈值时刷屏）
  if (diff >= config.riseThreshold) {
    const direction = minIndex < maxIndex ? "low-to-high" : "high-to-low";
    if (state.lastAlertDir !== direction) {
      state.lastAlertDir = direction;
      const diffPercent = (diff * 100).toFixed(4);
      console.log(
        `${instId} [${config.name} ${config.length}] ${
          direction === "low-to-high" ? "收益率由低到高" : "收益率由高到低"
        }，最低 ${(minValue * 100).toFixed(4)}%，最高 ${(maxValue * 100).toFixed(4)}%，差值 ${diffPercent} 个百分点。`
      );
    }

    // 2. 低点先于高点，且涨幅达标 -> 进入“冲高跟踪”状态
    if (minIndex < maxIndex) {
      if (!state.armed) {
        state.armed = true;
        state.peakRatio = ratio;
      } else if (ratio > state.peakRatio) {
        // 持续创新高，抬高跟踪峰值，继续拿着不急着平
        state.peakRatio = ratio;
      }

      // 检查是否从峰值回撤达到阈值
      const pullback = state.peakRatio - ratio;
      if (
        state.peakRatio !== null &&
        pullback >= config.pullbackThreshold &&
        !monitor.isClosing &&
        Math.abs(Number(pos)) > 0 &&
        instId !== "AKE-USDT-SWAP"
      ) {
        monitor.isClosing = true;
        state.armed = false;
        state.peakRatio = null;

        const info = {
          instId,
          ordType: "optimal_limit_ioc",
          tdMode: "isolated",
          sz: Math.abs(Number(pos)),
          side: Number(pos) > 0 ? "sell" : "buy",
        };

        console.log(
          `[触发回撤平仓] ${instId} [${config.name}] 峰值 ${(maxValue * 100).toFixed(2)}%，当前 ${(ratio * 100).toFixed(2)}%，回撤 ${(pullback * 100).toFixed(2)}%`,
          info
        );
        order(info);
      }
    }
  } else {
    state.lastAlertDir = null;
    // 如果回落太多、涨幅不再满足阈值，解除冲高锁定，等待下一波
    if (diff < config.riseThreshold * 0.5) {
      state.armed = false;
      state.peakRatio = null;
    }
  }
}

// ==================== 核心监控 ====================

function monitorPosition(position) {
  const { instId, pos } = position;
  const ratio = Number(position.uplRatio);

  if (!instId || !Number.isFinite(ratio)) {
    return;
  }

  let monitor = positionMonitors.get(instId);
  if (!monitor) {
    monitor = createMonitor();
    positionMonitors.set(instId, monitor);
  }

  // 修复：两个队列都传入 pos
  analyzeQueue(instId, monitor, monitor.short, QUEUE_CONFIGS.short, ratio, pos);
  analyzeQueue(instId, monitor, monitor.long, QUEUE_CONFIGS.long, ratio, pos);
}

// ==================== WebSocket ====================

async function main() {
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

      if (channel === "positions") {
        for (const position of data.data) {
          if (Number(position.pos) === 0) {
            positionMonitors.delete(position.instId);
            continue;
          }
          monitorPosition(position);
        }
        return;
      }

      if (channel === "orders") {
        // 如果有撤单或部分成交后不再继续平仓，可根据实际订单状态重置 isClosing
        for (const ord of data.data) {
          if (ord.instId && (ord.state === "canceled" || ord.state === "filled")) {
            const mon = positionMonitors.get(ord.instId);
            if (mon && ord.state === "canceled") {
              mon.isClosing = false;
            }
          }
        }
      }
    },
  });
}

main();