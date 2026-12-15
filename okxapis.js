const CryptoJS = require("crypto-js");
const getOkxClient = require("./OkxClient");
const { getPositionTiers } = require("./tools/mmr-get");
const { calculateLongLiqPx } = require("./utils");

// 获取当前账号客户端
function getClient(accountId = "default") {
  return getOkxClient(accountId);
}

// 统一签名 GET
async function signedGet(apiUrl, accountId = "default") {
  const { client, secretKey } = getClient(accountId);

  const timestamp = new Date().toISOString();
  const message = `${timestamp}GET/api/v5${apiUrl}`;

  const signature = CryptoJS.HmacSHA256(message, secretKey).toString(
    CryptoJS.enc.Base64,
  );

  return client.get(apiUrl, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
  });
}

// 统一签名 POST
async function signedPost(
  apiUrl,
  data,
  accountId = "default",
  customHeaders = {},
) {
  const { client, secretKey } = getClient(accountId);

  const timestamp = new Date().toISOString();
  const body = JSON.stringify(data);
  const message = `${timestamp}POST/api/v5${apiUrl}${body}`;

  const signature = CryptoJS.HmacSHA256(message, secretKey).toString(
    CryptoJS.enc.Base64,
  );

  return client.post(apiUrl, body, {
    "OK-ACCESS-SIGN": signature,
    "OK-ACCESS-TIMESTAMP": timestamp,
    ...customHeaders,
  });
}

// 获取合约持仓量历史 https://www.okx.com/docs-v5/zh/#trading-statistics-rest-api-get-contract-open-interest-history
async function openInterestHistory(params, accountId = "default") {
  const qs = new URLSearchParams();

  qs.set("instId", params.instId);
  qs.set("period", params.period);
  if (params.before != null) qs.set("before", params.before);
  if (params.after != null) qs.set("after", params.after);
  if (params.limit != null) qs.set("limit", String(params.limit));

  const queryStr = qs.toString();
  const apiUrl = `/rubik/stat/contracts/open-interest-history?${queryStr}`;

  return signedGet(apiUrl, accountId);
}


// 历史 K 线
async function historyCandles(
  item,
  bar,
  limit,
  before,
  after,
  accountId = "default",
) {
  const instId = `${item}`;
  const beforeParam = before ? `&before=${before}` : "";
  const afterParam = after ? `&after=${after}` : "";

  const { client } = getClient(accountId);

  return client.get(
    `/market/history-candles?instId=${instId}&bar=${bar}&limit=${limit}${beforeParam}${afterParam}`,
  );
}

// 标记价格 K 线
async function markPriceCandles(
  instId,
  bar,
  limit,
  before,
  after,
  accountId = "default",
) {
  const beforeParam = before ? `&before=${before}` : "";
  const afterParam = after ? `&after=${after}` : "";

  const { client } = getClient(accountId);

  return client.get(
    `/market/mark-price-candles?instId=${instId}&bar=${bar}&limit=${limit}${beforeParam}${afterParam}`,
  );
}

// 最新 K 线 after是指某个时间节点之后数据
async function candles(item, bar, limit, before, after, accountId = "default") {
  const instId = `${item}`;
  const beforeParam = before ? `&before=${before}` : "";
  const afterParam = after ? `&after=${after}` : "";

  const { client } = getClient(accountId);

  return client.get(
    `/market/candles?instId=${instId}&bar=${bar}&limit=${limit}${beforeParam}${afterParam}`,
  );
}

// OKX 内部 K 线接口，不使用 API 账号凭证
async function fetchOkxCandles(
  instId,
  bar = "1D",
  limit = 300,
  before,
  after,
  adjust = "forward",
) {
  if (!instId) {
    throw new Error("instId is required");
  }

  const params = new URLSearchParams({
    instId,
    bar,
    limit: String(limit),
    adjust,
    t: String(Date.now()),
  });

  if (before != null) {
    params.set("before", String(before));
  }

  if (after != null) {
    params.set("after", String(after));
  }

  const url = `https://www.okx.com/priapi/v5/market/candles?${params}`;

  const res = await fetch(url, {
    method: "GET",
    credentials: "include",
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

  return json.data || [];
}

// 合约列表
async function instruments(accountId = "default") {
  const { client } = getClient(accountId);
  return client.get("/public/instruments?instType=SWAP");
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

  sz = Math.floor(sz / inst.lotSz + 1e-9) * inst.lotSz;

  if (sz < inst.minSz) {
    return null;
  }

  return sz.toFixed(decimals(inst.lotSz));
}

// 合约列表增强
async function instrumentsPlus(accountId = "default") {
  const [arr, tickersArr] = await Promise.all([
    instruments(accountId),
    tickers(accountId),
  ]);
  const positionTiers = await getPositionTiers();

  const lastMap = new Map(
    tickersArr.map((t) => [t.instId, parseFloat(t.last)]),
  );

  return arr
    .filter((e) => e.instId.endsWith("-USDT-SWAP") && e.state === "live" && Number(e.lever) >= 10)
    .map((e) => {
      const price = lastMap.get(e.instId) || 0;
      const ctMult = e.ctMult ? parseFloat(e.ctMult) : 1;
      const minSzVal = (e.minSz * e.ctVal * ctMult * price) / e.lever;
      const dp = decimals(e.tickSz);
      const mmr = Number(positionTiers?.data?.[e.instId]) || 0.001;
      const close100 = price - calculateLongLiqPx(price, e.lever, e.minSz * e.ctMult * e.ctVal, mmr);
      const amount = e.minSz * e.ctVal * ctMult;
      return {
        ...e,
        price,
        dp,
        minValue: minSzVal,
        minSzVal,
        clOrdIdPrefix: `${e.instId.replaceAll("-", "")}`,
        amount,
        close100,
        close10: close100 * 0.1,
        close20: close100 * 0.2,
        close30: close100 * 0.3,
        close40: close100 * 0.4,
        close50: close100 * 0.5,
        close20Old: price * 0.2 / e.lever,
        mmr: parseFloat(mmr),
      };
    });
}

// 标记价格
async function markPrice(instId, accountId = "default") {
  const { client } = getClient(accountId);

  const arr = await client.get(
    `/public/mark-price?instId=${instId}&instType=SWAP`,
  );

  const element = arr[0];
  return element.markPx;
}

// 持仓档位
async function positionTiers(instFamily, instId, accountId = "default") {
  const { client } = getClient(accountId);

  return client.get(
    `/public/position-tiers?instFamily=${instFamily}&instId=${instId}&instType=SWAP&tdMode=isolated&tier=1`,
  );
}

// 所有合约行情
async function tickers(accountId = "default") {
  const { client } = getClient(accountId);
  return client.get("/market/tickers?instType=SWAP");
}

// 资金费率 https://www.okx.com/docs-v5/zh/#public-data-rest-api-get-funding-rate
async function publicFundingRate(item = "ANY", accountId = "default") {
  const { client } = getClient(accountId);

  const arr = await client.get(`/public/funding-rate?instId=${item}`);

  return arr;
}

// 资金费率历史
async function fundingRateHistory(
  instId,
  before,
  after,
  accountId = "default",
) {
  const url =
    `/public/funding-rate-history?instId=${instId}` +
    `&before=${before}&after=${after}&limit=100`;

  const { client } = getClient(accountId);
  return client.get(url);
}

// 修改订单
async function AmendOrder(instId, clOrdId, newPx, accountId = "default") {
  const apiUrl = "/trade/amend-order";

  const msg = {
    instId,
    clOrdId,
    newPx,
  };

  return signedPost(apiUrl, msg, accountId);
}

// 深度
async function books(item, sz, accountId = "default") {
  const { client } = getClient(accountId);

  const arr = await client.get(`/market/books?instId=${item}&sz=${sz}`);

  return arr[0];
}

// 下单
async function order(order, accountId = "default") {
  return signedPost("/trade/order", order, accountId);
}

// 市价仓位全平
async function closePosition(instId, accountId = "default") {
  const msg = {
    instId,
    mgnMode: "isolated",
    autoCxl: "true",
  };

  return signedPost("/trade/close-position", msg, accountId);
}

// 批量下单
async function batchOrders(orders, accountId = "default") {
  return signedPost("/trade/batch-orders", orders, accountId);
}

// 批量修改
async function amendBatchOrders(orders, accountId = "default") {
  return signedPost("/trade/amend-batch-orders", orders, accountId, {
    source: "amend-batch-orders",
  });
}

// 撤单
async function cancelOrder(info, accountId = "default") {
  return signedPost("/trade/cancel-order", info, accountId);
}

// 批量撤单
async function cancelBatchOrders(clOrdIdArr, accountId = "default") {
  return signedPost("/trade/cancel-batch-orders", clOrdIdArr, accountId);
}

// 查看持仓 https://www.okx.com/docs-v5/zh/#trading-account-rest-api-get-positions
// 强平价格 liqPx
// 收益率 uplRatio
async function accountBalance(accountId = "default") {
  return signedGet("/account/balance", accountId);
}

async function positions(instId, accountId = "default") {
  const instIdParams = instId ? `?instId=${instId}` : "";
  const apiUrl = `/account/positions${instIdParams}`;

  return signedGet(apiUrl, accountId);
}

// 查看未成交订单
async function ordersPending(after, sprdId, accountId = "default") {
  const params = new URLSearchParams();

  if (after) {
    params.set("after", after);
  }

  if (sprdId) {
    params.set("sprdId", sprdId);
  }

  const query = params.toString();
  const apiUrl = `/trade/orders-pending${query ? `?${query}` : ""}`;

  return signedGet(apiUrl, accountId);
}

// 获取所有未成交订单
async function ordersPendingAll(accountId = "default") {
  const allOrders = [];
  let hasMore = true;
  let afterId = null;

  while (hasMore) {
    try {
      const orders = await ordersPending(afterId, undefined, accountId);

      allOrders.push(...orders);

      if (orders.length < 100) {
        hasMore = false;
      } else {
        afterId = orders[orders.length - 1].ordId;
      }
    } catch (error) {
      console.error("请求失败：", error);
      hasMore = false;
      throw error;
    }
  }

  return allOrders;
}

// 修改策略委托订单
async function amendAlgos(params, accountId = "default") {
  return signedPost("/trade/amend-algos", params, accountId);
}

// 查询杠杆信息
async function accountLeverageInfo(instId, accountId = "default") {
  const apiUrl = `/account/leverage-info?instId=${instId}&mgnMode=isolated`;

  return signedGet(apiUrl, accountId);
}

// 设置杠杆
async function setLeverage(params, accountId = "default") {
  return signedPost("/account/set-leverage", params, accountId);
}

// 添加用户规则
async function userRuleAdd(params, accountId = "default") {
  return signedPost("/rubik/alert/user/rule/add", params, accountId);
}

// 策略委托下单
async function tradeOrderAlgo(info, accountId = "default") {
  return signedPost("/trade/order-algo", info, accountId);
}

// 撤销策略委托
async function tradeCancelAlgos(info, accountId = "default") {
  return signedPost("/trade/cancel-algos", info, accountId);
}

// 查询策略委托订单
async function tradeOrderAlgoGet(algoClOrdId, accountId = "default") {
  const apiUrl = `/trade/order-algo?algoClOrdId=${algoClOrdId}`;

  return signedGet(apiUrl, accountId);
}

// 查看策略委托订单
async function ordersAlgoPending(
  ordType = "conditional",
  instId,
  accountId = "default",
) {
  const ordTypeParam = ordType ? `&ordType=${ordType}` : "";
  const instIdParam = instId ? `&instId=${instId}` : "";

  const apiUrl =
    `/trade/orders-algo-pending?instType=SWAP` +
    `${ordTypeParam}${instIdParam}`;

  return signedGet(apiUrl, accountId);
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
  publicFundingRate,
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
  accountBalance,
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
  tradeCancelAlgos,
  openInterestHistory
};
