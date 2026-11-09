require("dotenv").config();

const { positions, instrumentsPlus, tradeOrderAlgo } = require("../okxapis");

setInterval(async () => {
    const instruments = await instrumentsPlus();
    const positionsData = await positions();
}, 3000);