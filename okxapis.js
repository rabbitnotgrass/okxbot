const CryptoJS = require("crypto-js");
const OkxClient = require("./OkxClient");
const secretKey = process.env.SECRETKEY;

async function historyCandles(item, bar, limit, before, after) {
  let instId = `${item}`;
  let beforeParam = before ? `&before=${before}` : "";
  let afterParam = after ? `&after=${after}` : "";
  let arr = await OkxClient.get(
    `/market/history-candles?instId=${instId}&bar=${bar}&limit=${limit}${beforeParam}${afterParam}`,
  );
  return arr;
}

async function markPriceCandles(instId, bar, limit, before, after) {
  let beforeParam = before ? `&before=${before}` : "";
  let afterParam = after ? `&after=${after}` : "";
  let arr = await OkxClient.get(
    `/market/mark-price-candles?instId=${instId}&bar=${bar}&limit=${limit}${beforeParam}${afterParam}`,
  );
  return arr;
}

async function candles(item, bar, limit, before, after) {
  let instId = `${item}`;
  let beforeParam = before ? `&before=${before}` : "";
  let afterParam = after ? `&after=${after}` : "";
  let arr = await OkxClient.get(
    `/market/candles?instId=${instId}&bar=${bar}&limit=${limit}${beforeParam}${afterParam}`,
  );
  return arr;
}


async function fetchOkxCandles({
  instId,
  bar = "1D",
  before,
  after,
  limit = 100,
  adjust = "forward",
} = {}) {
  if (!instId) throw new Error("instId is required");

  const params = new URLSearchParams({
    instId,
    bar,
    limit: String(limit),
    adjust,
    t: String(Date.now()), // 防缓存
  });

  if (before != null) params.set("before", String(before));
  if (after != null) params.set("after", String(after));

  const url = `https://www.okx.com/priapi/v5/market/candles?${params}`;

  const res = await fetch(url, {
    method: "GET",
    credentials: "include", // 需要登录态时保留
    headers: {
      Accept: "application/json",
    },
  });

  if (res.status === 429) {
    const err = new Error("Rate limited (HTTP 429)");
    err.status = 429;
    throw err;
  }

  const json = await res.json();

  // OKX 常见限流码
  if (json.code === "50011" || json.code === "50026") {
    const err = new Error(json.msg || "Rate limited");
    err.code = json.code;
    err.status = res.status;
    throw err;
  }

  if (!res.ok || (json.code !== "0" && json.code !== 0)) {
    const err = new Error(json.msg || `Request failed: ${res.status}`);
    err.code = json.code;
    err.status = res.status;
    throw err;
  }

  return json.data || []; // { code, data, msg }
}

// https://www.okx.com/docs-v5/zh/#public-data-rest-api-get-instruments
async function instruments() {
  let arr = await OkxClient.get(`/public/instruments?instType=SWAP`);
  return arr;
}
const TAKER_FEE = 0.0005;
function decimals(numStr) {
  const s = String(numStr);
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
}

function valueToSz(inst, valueUsdt, price) {
  const ctSize = inst.ctVal * parseFloat(inst.ctMult);

  let sz = (valueUsdt * inst.lever) / (ctSize * price);
  sz = Math.floor(sz / inst.lotSz + 1e-9) * inst.lotSz; // 1e-9 防止浮点误差少算一格
  if (sz < inst.minSz) return null;

  return sz.toFixed(decimals(inst.lotSz)); // OKX 的 sz 要传字符串，且精度别超过 lotSz
}

async function instrumentsPlus() {
  const [arr, tickersArr] = await Promise.all([
    OkxClient.get(`/public/instruments?instType=SWAP`),
    tickers(),
  ]);

  const lastMap = new Map(
    tickersArr.map((t) => [t.instId, parseFloat(t.last)]),
  );

  return arr
    .filter(
      (e) =>
        e.instId.endsWith("-USDT-SWAP") && e.state === "live",
    )
    .map((e) => {
      const price = lastMap.get(e.instId) || 0;
      const ctMult = e.ctMult ? parseFloat(e.ctMult) : 1;
      const minSzVal = (e.minSz * e.ctVal * ctMult * price)/e.lever;
      const dp = decimals(e.tickSz);
      return {
        ...e,
        price, // 最新成交价
        dp,
        minValue: minSzVal, // 最小下单量价值(USDT)
        minSzVal: minSzVal,
        clOrdIdPrefix: `${e.instId.replaceAll("-", "")}`,
        close: (price * 0.1) / e.lever, // 10% 收盘价
        close20: (price * 0.2) / e.lever, // 20% 收盘价
        close50: (price * 0.5) / e.lever, // 50% 收盘价
        close100: (price * 1) / e.lever, // 100% 收盘价
      };
    });
}

// 获取标记价格
async function markPrice(instId) {
  let arr = await OkxClient.get(
    `/public/mark-price?instId=${instId}&instType=SWAP`,
  );
  let element = arr[0];
  return element.markPx;
}

// https://www.okx.com/docs-v5/zh/#public-data-rest-api-get-position-tiers
async function positionTiers(instFamily, instId) {
  let arr = await OkxClient.get(
    `/public/position-tiers?instFamily=${instFamily}&instId=${instId}&instType=SWAP&tdMode=isolated`,
  );
  return arr;
}



// https://www.okx.com/docs-v5/zh/#order-book-trading-copy-trading-ws-lead-trading-notification-channel
async function tickers() {
  let arr = await OkxClient.get("/market/tickers?instType=SWAP");
  return arr;
}

// 获取资金费率
async function fundingRate(item) {
  let arr = await OkxClient.get(`/public/funding-rate?instId=${item}`);
  let element = arr[0];
  let fundingRate = element.fundingRate;
  return fundingRate;
}

async function fundingRateHistory(instId, before, after) {
  let url = `/public/funding-rate-history?instId=${instId}&before=${before}&after=${after}&limit=100`;
  let arr = await OkxClient.get(url);
  return arr;
}

async function AmendOrder(instId, clOrdId, newPx) {
  const apiUrl = "/trade/amend-order";
  const msg = {
    instId,
    clOrdId,
    newPx,
  };
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(msg);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
}

// 获取深度
async function books(item, sz) {
  let arr = await OkxClient.get(`/market/books?instId=${item}&sz=${sz}`);
  let element = arr[0];
  return element;
}

// 修改订单
async function AmendOrder(instId, clOrdId, newPx) {
  const apiUrl = "/trade/amend-order";
  const msg = {
    instId,
    clOrdId,
    newPx,
  };
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(msg);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
}

// 下单
async function order(order) {
  const apiUrl = "/trade/order";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(order);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);

  let info = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  // [
  //   {
  //     clOrdId: '2ae3e2389fc144278e2ae20c54725b87',
  //     ordId: '1799696554186670080',
  //     sCode: '0',
  //     sMsg: 'Order placed',
  //     tag: '',
  //     ts: '1726137536907'
  //   }
  // ]
  return info;
}


// 市价仓位全平
async function closePosition(instId) {
  const apiUrl = "/trade/close-position";
  const msg = {
    instId,
    mgnMode: "isolated",
    autoCxl: "true",
  };
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(msg);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}

// 批量下单
async function batchOrders(orders) {
  const apiUrl = "/trade/batch-orders";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(orders);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);

  let data = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}

// 批量修改
async function amendBatchOrders(orders) {
  const apiUrl = "/trade/amend-batch-orders";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(orders);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
    source: "amend-batch-orders",
  });
  return data;
}

// 撤单
async function cancelOrder(info) {
  const apiUrl = "/trade/cancel-order";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(info);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let apiResp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return apiResp;
}

// 批量撤单
async function cancelBatchOrders(clOrdIdArr) {
  const apiUrl = "/trade/cancel-batch-orders";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(clOrdIdArr);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let apiResp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return apiResp;
}

// 查看持仓信息 https://www.okx.com/docs-v5/zh/#trading-account-rest-api-get-positions
async function positions(instId) {
  let instIdParams = instId ? `?instId=${instId}` : "";
  const apiUrl = `/account/positions${instIdParams}`;
  let timestamp = new Date().toISOString();
  const message = `${timestamp}GET/api/v5${apiUrl}`;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.get(apiUrl, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}



// 查看所有未成交订单
async function ordersPending(after, sprdId) {
  let urlParam = after ? `?after=${after}` : "";
  let urlParam2 = sprdId ? `?sprdId=${sprdId}` : "";
  const apiUrl = `/trade/orders-pending${urlParam}${urlParam2}`;
  let timestamp = new Date().toISOString();
  const message = `${timestamp}GET/api/v5${apiUrl}`;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.get(apiUrl, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}

async function ordersPendingAll() {
  let allOrders = []; // 用于存储所有数据
  let hasMore = true; // 标记是否有更多数据
  let afterId = null; // 用于分页的 after 参数

  while (hasMore) {
    try {
      const orders = await ordersPending(afterId);
      allOrders.push(...orders); // 合并当前批次的数据

      if (orders.length < 100) {
        hasMore = false; // 当前返回的数据少于 100，说明没有更多数据
      } else {
        afterId = orders[orders.length - 1].ordId; // 更新 afterId 为最后一个订单的ID
      }
    } catch (error) {
      console.error("请求失败：", error);
      hasMore = false; // 如果出现错误，退出循环
    }
  }

  return allOrders;
}

// 修改策略委托订单
async function amendAlgos(params) {
  const apiUrl = "/trade/amend-algos";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(params);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let resp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return resp;
}

async function accountLeverageInfo(instId) {
  const apiUrl = `/account/leverage-info?instId=${instId}&mgnMode=isolated`;
  let timestamp = new Date().toISOString();
  const message = `${timestamp}GET/api/v5${apiUrl}`;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.get(apiUrl, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}

// 设置杠杆倍数
async function setLeverage(params) {
  const apiUrl = "/account/set-leverage";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(params);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let resp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return resp;
}

async function userRuleAdd(params) {
  const apiUrl = "/rubik/alert/user/rule/add";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(params);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let resp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return resp;
}

async function tradeOrderAlgo(info) {
  const apiUrl = "/trade/order-algo";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(info);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let apiResp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return apiResp;
}

async function tradeCancelAlgos(info) {
  const apiUrl = "/trade/cancel-algos";
  let timestamp = new Date().toISOString();
  const body = JSON.stringify(info);
  const message = timestamp + "POST/api/v5" + apiUrl + body;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let apiResp = await OkxClient.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return apiResp;
}



// 查看策略委托订单 https://www.okx.com/docs-v5/zh/#order-book-trading-algo-trading-get-algo-order-details
async function tradeOrderAlgoGet(algoClOrdId) {
  const apiUrl = `/trade/order-algo?algoClOrdId=${algoClOrdId}`;
  let timestamp = new Date().toISOString();
  const message = `${timestamp}GET/api/v5${apiUrl}`;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.get(apiUrl, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}


// 查看策略委托订单 https://www.okx.com/docs-v5/zh/#trading-account-rest-api-get-algo-order-list
async function ordersAlgoPending(ordType = "conditional", instId) {
  let ordTypeParam = ordType ? `&ordType=${ordType}` : "";
  let instIdParam = instId ? `&instId=${instId}` : "";
  const apiUrl = `/trade/orders-algo-pending?instType=SWAP${ordTypeParam}${instIdParam}`;
  let timestamp = new Date().toISOString();
  const message = `${timestamp}GET/api/v5${apiUrl}`;
  const hmac = CryptoJS.HmacSHA256(message, secretKey);
  const signature = hmac.toString(CryptoJS.enc.Base64);
  let data = await OkxClient.get(apiUrl, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
  return data;
}

module.exports = {
  candles,
  fetchOkxCandles,
  historyCandles,
  markPriceCandles,
  AmendOrder,
  books,
  tickers,
  order,
  instruments,
  markPrice,
  fundingRate,
  ordersPendingAll,
  ordersPending,
  closePosition,
  cancelOrder,
  cancelBatchOrders,
  fundingRateHistory,
  batchOrders,
  amendBatchOrders,
  setLeverage,
  positions,
  userRuleAdd,
  amendAlgos,
  accountLeverageInfo,
  positionTiers,
  instrumentsPlus,
  valueToSz,
  tradeOrderAlgo,
  ordersAlgoPending,
  decimals,
  tradeOrderAlgoGet,
  tradeCancelAlgos
};
