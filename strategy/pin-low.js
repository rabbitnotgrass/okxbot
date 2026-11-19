require("dotenv").config();
const Bottleneck = require("bottleneck");
const {
  instrumentsPlus,
  order,
} = require("../okxapis");

const limiter = new Bottleneck({
  maxConcurrent: 5,
  reservoir: 80,
  reservoirRefreshAmount: 80,
  reservoirRefreshInterval: 2000,
  minTime: 10,
});

async function main() {
    
}

main()