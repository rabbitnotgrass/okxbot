const WebSocket = require("ws");

let ws;
let heartbeatIntervalId;
const reconnectInterval = 5000; // 5 seconds
const heartbeatInterval = 30000; // 30 seconds

function connect() {
  ws = new WebSocket("wss://ws.a-j.top");

  ws.on("open", () => {
    console.log("Connected to WebSocket server");
    startHeartbeat();
  });

  ws.on("error", (error) => {
    console.error("WebSocket error:", error);
  });

  ws.on("close", () => {
    console.log("WebSocket connection closed. Reconnecting...");
    stopHeartbeat();
    setTimeout(connect, reconnectInterval);
  });
}

function startHeartbeat() {
  heartbeatIntervalId = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send("heartbeat");
    }
  }, heartbeatInterval);
}

function stopHeartbeat() {
  clearInterval(heartbeatIntervalId);
}
connect();

module.exports = ws;
