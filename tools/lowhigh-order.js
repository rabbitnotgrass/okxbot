// 自动追最高最低
require("dotenv").config();
const WebSocket = require("ws");
const { Redis } = require("@upstash/redis");

const {
  instrumentsPlus,
  accountLeverageInfo,
  setLeverage,
  order,
} = require("../okxapis");
const HEARTBEAT_MS = 20000; // N，必须小于 30s
const PIN_COOLDOWN_SECONDS = 300; // 5分钟
const redis = Redis.fromEnv();

function createSocket({ name, url, onOpen, onMessage }) {
  let sock = null;
  let pingTimer = null;
  let pongTimer = null;
  let reconnectTimer = null;
  let retry = 0;

  const api = {
    send(payload) {
      if (!sock || sock.readyState !== WebSocket.OPEN) {
        console.log(`${name} socket not open, drop message`);
        return false;
      }
      sock.send(
        typeof payload === "string" ? payload : JSON.stringify(payload),
      );
      return true;
    },
  };

  function clearHeartbeat() {
    clearTimeout(pingTimer);
    clearTimeout(pongTimer);
  }

  function connect() {
    const socket = new WebSocket(url);
    sock = socket;

    function resetHeartbeat() {
      clearHeartbeat();
      pingTimer = setTimeout(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.send("ping");
        pongTimer = setTimeout(() => {
          console.log(`${name} socket pong timeout, reconnecting...`);
          socket.terminate(); // 触发 close 事件，走重连逻辑
        }, HEARTBEAT_MS);
      }, HEARTBEAT_MS);
    }

    socket.onopen = function () {
      console.log(`${name} socket is connected.`);
      retry = 0;
      resetHeartbeat();
      onOpen(api);
    };

    socket.onmessage = function (event) {
      resetHeartbeat();
      if (!event.data || event.data === "pong") return;
      try {
        onMessage(event.data, api);
      } catch (err) {
        console.log(`${name} socket onMessage error`, err);
      }
    };

    socket.onerror = function (err) {
      console.log(`${name} socket error`, err.message || err);
    };

    socket.onclose = function (event) {
      clearHeartbeat();
      if (sock !== socket) return; // 已被新连接取代
      const delay = Math.min(1000 * 2 ** retry, 10000);
      retry++;
      console.log(
        `${name} socket closed (${event.code}), reconnect in ${delay}ms`,
      );
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, delay);
    };
  }

  connect();
  return api;
}

let publicSocket;
const publicWsUrl = "wss://ws.okx.com/ws/v5/public";

async function main() {
  const lowhighObj = await redis.hgetall(process.env.OKXLOWHIGH);

  const lowhighArr = Object.entries(lowhighObj || {}).map(([instId, value]) => {
    const data = typeof value === "string" ? JSON.parse(value) : value;

    return {
      instId,
      side: data.side,
      price: Number(data.price),
    };
  });
  console.log(lowhighArr);
  const coinBaseArr = await instrumentsPlus();
  const coinMap = new Map(coinBaseArr.map((coin) => [coin.instId, coin]));
  if(lowhighArr.length == 0) {
    return;
  }
  publicSocket = createSocket({
    name: "public",
    url: publicWsUrl,
    onOpen(api) {
      const args = [];
      lowhighArr.forEach((e) => {
        args.push({ channel: "mark-price", instId: e.instId });
        // args.push({ channel: "tickers", instId: e.instId });
        // args.push({ channel: "funding-rate", instId: e.instId });
      });
      api.send({ op: "subscribe", args });
    },
    onMessage(raw) {
      const data = JSON.parse(raw);
      if (data.event === "error") {
        console.log("public error", data);
        return;
      }
      if (!data?.data) return;

      const channel = data.arg?.channel;
      const coinObj = coinMap.get(data.data[0].instId);
      const lowhighItem = lowhighArr.find(
        (e) => e.instId == data.data[0].instId || e.instId == data.arg.instId,
      );
      if (!coinObj || !lowhighItem) return;

      const info = {
        instId: lowhighItem.instId,
        side: lowhighItem.side,
        // px: coinObj.tickSz,
        sz: coinObj.minSz,
        ordType: "limit",
        tdMode: "isolated",
      };
      if (channel == "mark-price") {
        coinObj.markPx = data.data[0].markPx;
        if (
          lowhighItem.side == "buy" &&
          Number(coinObj.markPx) <= lowhighItem.price
        ) {
          console.log("buy low price", lowhighItem, coinObj.markPx);
          lowhighItem.price = (
            Number(coinObj.markPx) -
            coinObj.close100 * 2
          ).toFixed(coinObj.dp);
          redis.hset(process.env.OKXLOWHIGH, {
            [lowhighItem.instId]: JSON.stringify({
              side: lowhighItem.side,
              price: lowhighItem.price,
            }),
          });
          // 下单处理
          info.clOrdId = `${coinObj.clOrdIdPrefix}low${lowhighItem.side}`;
          info.px = (Number(coinObj.markPx) - coinObj.close20).toFixed(
            coinObj.dp,
          );
          order(info);
          console.log("buy low price", lowhighItem);
        } else if (
          lowhighItem.side == "sell" &&
          Number(coinObj.markPx) >= lowhighItem.price
        ) {
          console.log("sell high price", lowhighItem, coinObj.markPx);
          lowhighItem.price = (
            Number(coinObj.markPx) +
            coinObj.close100 * 2
          ).toFixed(coinObj.dp);
          redis.hset(
            process.env.OKXLOWHIGH,
            lowhighItem.instId,
            JSON.stringify({
              side: lowhighItem.side,
              price: lowhighItem.price,
            }),
          );
          // 下单处理
          info.clOrdId = `${coinObj.clOrdIdPrefix}high${lowhighItem.side}`;
          info.px = (Number(coinObj.markPx) + coinObj.close20).toFixed(
            coinObj.dp,
          );
          order(info);
          console.log("sell high price", lowhighItem);
        }
      } else if (channel == "tickers") {
        coinObj.askPx = data.data[0].askPx;
        coinObj.bidPx = data.data[0].bidPx;
      } else if (channel == "funding-rate") {
        coinObj.fundingRate = data.data[0].fundingRate;
        coinObj.fundingTime = data.data[0].fundingTime;
      }
    },
  });
}

main();
