require("dotenv").config();

const { instrumentsPlus, order } = require("../okxapis");
const { createSocket } = require("../utils");

const publicWsUrl = "wss://ws.okx.com/ws/v5/public";

// ==================== 配置 ====================

const CONFIG = {
  queueLength: 14,
  threshold: 13,
};

// ==================== 数据维护 ====================

const coinMap = new Map();
const monitorMap = new Map();

// 每个合约独立创建队列
function createMonitor(inst) {
  return {
    instId: inst.instId,

    prices: [],

    latestPrice: null,

    lastSignal: null,

    updateCount: 0,
  };
}

// ==================== 最高最低价判断 ====================

function calculateTrend(prices, lever) {
  if (prices.length < CONFIG.queueLength) {
    return null;
  }

  let high = -Infinity;
  let low = Infinity;

  let highIndex = -1;
  let lowIndex = -1;

  // 一次遍历，同时计算最高最低价及其位置
  for (let i = 0; i < prices.length; i++) {
    const price = prices[i];

    if (price > high) {
      high = price;
      highIndex = i;
    }

    if (price < low) {
      low = price;
      lowIndex = i;
    }
  }

  if (low <= 0 || high <= low) {
    return null;
  }

  // 最高最低价之间的波动幅度
  const changePct = ((high - low) / low) * 100 * lever;

  if (changePct < CONFIG.threshold) {
    return null;
  }

  // 最低价先出现，最高价后出现
  if (lowIndex < highIndex) {
    return {
      side: "buy",
      tradeSide: "sell",
      high,
      low,
      highIndex,
      lowIndex,
      changePct,
    };
  }

  // 最高价先出现，最低价后出现
  if (highIndex < lowIndex) {
    return {
      side: "sell",
      tradeSide: "buy",
      high,
      low,
      highIndex,
      lowIndex,
      changePct,
    };
  }

  return null;
}

// ==================== 更新价格队列 ====================

function updatePrice(instId, markPx) {
  const monitor = monitorMap.get(instId);

  if (!monitor) return;

  const price = Number(markPx);

  if (!Number.isFinite(price) || price <= 0) {
    return;
  }

  monitor.latestPrice = price;
  monitor.updateCount++;

  // 加入最新价格
  monitor.prices.push(price);

  // 保持固定队列长度
  if (monitor.prices.length > CONFIG.queueLength) {
    monitor.prices.shift();
  }

  // 队列不满不计算
  if (monitor.prices.length < CONFIG.queueLength) {
    return;
  }
  const lever = coinMap.get(instId).lever;
  const trend = calculateTrend(monitor.prices, lever);

  // 当前没有满足条件的信号
  if (!trend) {
    monitor.lastSignal = null;
    return;
  }

  // 同一方向不重复输出
  if (monitor.lastSignal === trend.side) {
    return;
  }

  monitor.lastSignal = trend.side;
  const tradeInfo = {
    instId,
    side:trend.tradeSide,
    sz: coinMap.get(instId).minSz,
    ordType: "optimal_limit_ioc",
    tdMode: "isolated",
  }
  order(tradeInfo).then(res => {
    console.log(res);
  })



  console.log("\n========== MARK PRICE SIGNAL ==========");

  console.log("合约:", instId);
  console.log("方向:", trend.side);

  console.log("最低价:", trend.low);
  console.log("最高价:", trend.high);

  console.log("波动幅度:", trend.changePct.toFixed(4) + "%");

  console.log("最低价位置:", trend.lowIndex);
  console.log("最高价位置:", trend.highIndex);

  console.log("价格队列:", monitor.prices.join(" → "));

  console.log("=======================================\n");
}

// ==================== 初始化合约 ====================

async function initInstruments() {
  let instruments = await instrumentsPlus();

  instruments = instruments
    .filter((e) => Number(e.lever) > 20 && Number(e.minSzVal) < 0.05)


  for (const inst of instruments) {
    coinMap.set(inst.instId, inst);

    monitorMap.set(inst.instId, createMonitor(inst));
  }

  console.log("测试合约数量:", instruments.length);
  console.log("队列长度:", CONFIG.queueLength);
  console.log("波动阈值:", CONFIG.threshold + "%");

  return instruments;
}

// ==================== WebSocket ====================

async function main() {
  let instruments = await initInstruments();

  if (!instruments.length) {
    console.log("没有符合条件的合约");
    return;
  }

  createSocket({
    name: "mark-price-test",
    url: publicWsUrl,

    onOpen(api) {
      const args = instruments.map((e) => ({
        channel: "mark-price",
        instId: e.instId,
      }));

      api.send({
        op: "subscribe",
        args,
      });

      console.log("开始订阅 Mark Price:", args.length);
    },

    onMessage(raw) {
      let data;

      try {
        data = JSON.parse(raw);
      } catch (err) {
        return;
      }

      if (data.event === "error") {
        console.error("WebSocket错误:", data);
        return;
      }

      if (data.arg?.channel !== "mark-price") {
        return;
      }

      if (!Array.isArray(data.data)) {
        return;
      }

      for (const item of data.data) {
        // console.log(item.instId, item.markPx, formatTimestamp(item.ts));
        updatePrice(item.instId, item.markPx);
      }
    },
  });
}

function formatTimestamp(ts) {
  const date = new Date(Number(ts));

  const pad = (n) => String(n).padStart(2, "0");

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// ==================== 启动 ====================

main().catch((err) => {
  console.error("策略启动失败:", err);
});
