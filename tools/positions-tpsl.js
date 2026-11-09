require("dotenv").config();
const {
  positions,
  instrumentsPlus,
  tradeOrderAlgo,
  ordersAlgoPending,
  decimals,
} = require("../okxapis");

async function main() {
  console.log("Starting positions-tpsl loop (2s interval)...");

  while (true) {
    try {
      const [posArr, insts, algos] = await Promise.all([
        positions(),
        instrumentsPlus(),
        ordersAlgoPending("stop"),
      ]);

      if (!posArr || !insts || !algos) {
        console.warn("Skip this loop: Failed to fetch all required data");
        continue;
      }

      const instMap = new Map(insts.map((i) => [i.instId, i]));

      // 过滤出有持仓的仓位
      const activePositions = posArr.filter((p) => parseFloat(p.pos) !== 0);

      for (const pos of activePositions) {
        const inst = instMap.get(pos.instId);
        if (!inst) continue;

        // 检查是否已经存在该仓位的止损单
        // 根据 instId 和 posSide 匹配
        const hasSL = algos.some(
          (a) => a.instId === pos.instId && a.posSide === pos.posSide
        );

        if (!hasSL) {
          const posSz = Math.abs(parseFloat(pos.pos));
          const lotSz = parseFloat(inst.lotSz);

          // 计算 50% 的仓位大小，并根据 lotSz 取整
          let slSz = Math.floor(posSz * 0.5 / lotSz) * lotSz;

          if (slSz < parseFloat(inst.minSz)) {
            console.log(
              `[${pos.instId}] 仓位过小，无法进行 50% 止损 (minSz: ${inst.minSz})`
            );
            continue;
          }

          const avgPx = parseFloat(pos.avgPx);
          const lever = parseFloat(pos.lever);

          // 50% 止损价格计算：价格波动达到 0.5 / 杠杆倍数
          let triggerPx;
          if (pos.posSide === "long") {
            triggerPx = avgPx * (1 - 0.5 / lever);
          } else if (pos.posSide === "short") {
            triggerPx = avgPx * (1 + 0.5 / lever);
          } else {
            // net 模式暂不处理或按需处理
            continue;
          }

          const dp = inst.dp;
          const slSzStr = slSz.toFixed(decimals(inst.lotSz));

          console.log(
            `[${pos.instId}] 发现未止损仓位 (${pos.posSide}), 正在进行 50% 止损...`
          );
          console.log(`数量: ${slSzStr}, 触发价: ${triggerPx.toFixed(dp)}`);

          const orderParams = {
            instId: pos.instId,
            tdMode: pos.mgnMode,
            side: pos.posSide === "long" ? "sell" : "buy",
            posSide: pos.posSide,
            ordType: "stop",
            sz: slSzStr,
            slTriggerPx: triggerPx.toFixed(dp),
            slOrdPx: "-1", // 市价止损
          };

          const res = await tradeOrderAlgo(orderParams);
          if (res && res[0] && res[0].sCode === "0") {
            console.log(`[${pos.instId}] 止损单设置成功`);
          } else {
            console.error(`[${pos.instId}] 止损单设置失败:`, res);
          }
        }
      }
    } catch (error) {
      console.error("Loop Error:", error.message);
    }

    // 每 2 秒运行一次
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

main();
