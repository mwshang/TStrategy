import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import { averageLine, cyclePairKey, demoPoints, formatTradeTime, positionExitPrice, positionProfitPrice, removePairedCycles, runAutoT, splitBatchQuantities, timeWindowLabel, parseTimeWindows, encodeTimeWindows, setOpenExitPrices, type AutoTConfig, type AutoTRules, type PricePoint } from "./autoT";
import { calculateRoundTrip, type FeeProfile } from "../core/calculator";

const fees: FeeProfile = {
  commissionWan: "2.5",
  minimum: "5",
  stampPercent: "0.05",
  transferPercent: "0.001",
};
const base: Omit<AutoTConfig, "direction"> = {
  asset: "stock",
  fees,
  quantity: "100",
  baseQuantity: "1000",
  cash: "50000",
  deviation: "0.5",
  movePercent: "2",
  maxCycles: 0,
  maxHoldBars: 0,
};
const cfg = (over: Partial<AutoTConfig> = {}): AutoTConfig => ({ ...base, direction: "both", ...over });

function points(prices: string[]): PricePoint[] {
  return prices.map((price, i) => ({ time: `T${i}`, price }));
}

describe("均价线", () => {
  it("无成交量时按简单移动均价计算", () => {
    expect(averageLine(points(["10", "11", "12"]))).toEqual(["10.0000", "10.5000", "11.0000"]);
  });
  it("有累计成交额与成交量时按成交额口径计算", () => {
    const p: PricePoint[] = [
      { time: "a", price: "10", volume: "100", amount: "100000" },
      { time: "b", price: "12", volume: "200", amount: "220000" },
    ];
    expect(averageLine(p)[1]).toBe("11.0000");
  });
});

describe("正T回测", () => {
  it("低开探底后冲高，买入再卖出形成一次盈利配对", () => {
    const price = points(["10", "10", "9.8", "9.9", "10.2", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "2" }), price);
    expect(r.cycles.length).toBe(1);
    const c = r.cycles[0];
    expect(c.type).toBe("forward");
    expect(c.openPrice).toBe("9.80");
    expect(c.openReason).toContain("正T买入");
    expect(Number(c.gross)).toBeGreaterThan(0);
    expect(Number(c.net)).toBeLessThan(Number(c.gross));
    const trip = calculateRoundTrip({
      asset: "stock", buyPrice: c.openPrice, sellPrice: c.closePrice,
      quantity: "100", fees,
    });
    expect(c.net).toBe(trip.net);
    expect(c.fees).toBe(trip.totalFees);
  });

  it("涨跌幅度未达到时不平仓，直到收盘强制平仓", () => {
    const price = points(["10", "9.9", "9.91", "9.92", "9.93"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "50" }), price);
    expect(r.cycles.length).toBe(1);
    expect(r.cycles[0].closeReason).toBe("收盘平仓");
    expect(Number(r.cycles[0].net)).toBeLessThan(0);
    expect(r.summary.losses).toBe(1);
  });
});

describe("反T回测", () => {
  it("冲高后回落，先卖后买形成盈利配对并扣费", () => {
    const price = points(["10", "10.1", "10.2", "10.1", "9.95", "9.9"]);
    const r = runAutoT(cfg({ direction: "reverse", deviation: "0.5", movePercent: "2" }), price);
    expect(r.cycles.length).toBeGreaterThanOrEqual(1);
    const c = r.cycles[0];
    expect(c.type).toBe("reverse");
    expect(Number(c.openPrice)).toBeGreaterThan(Number(c.closePrice));
    expect(Number(c.net)).toBeGreaterThan(0);
    expect(r.trades[0].side).toBe("sell");
  });
});

describe("T+1 与仓位约束", () => {
  it("每完成一次配对可卖数量减少一个T仓数量", () => {
    const price = points(["10", "9.8", "10.3", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1", baseQuantity: "200" }), price);
    expect(r.cycles.length).toBe(2);
    expect(r.summary.finalAvailable).toBe("0");
    const r2 = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1", baseQuantity: "400" }), price);
    expect(r2.summary.finalAvailable).toBe("200");
  });

  it("最多做T次数限制生效", () => {
    const price = points(["10", "9.8", "10.3", "9.8", "10.3", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1", maxCycles: 1 }), price);
    expect(r.cycles.length).toBe(1);
  });

  it("底仓小于T仓数量时拒绝回测", () => {
    expect(() => runAutoT(cfg({ quantity: "1000", baseQuantity: "500" }), points(["10", "11"]))).toThrow(/底仓/);
  });

  it("现金不足时正T信号不执行", () => {
    const price = points(["10", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", cash: "1", deviation: "0.5" }), price);
    expect(r.cycles.length).toBe(0);
    expect(r.notes.some((n) => n.includes("现金不足"))).toBe(true);
  });
});

describe("绩效统计", () => {
  it("胜率、累计净利与逐笔相加一致", () => {
    const price = points(["10", "9.8", "10.3", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1" }), price);
    const sum = r.cycles.reduce((s, c) => s.plus(c.net), new Decimal(0));
    expect(r.summary.totalNet).toBe(sum.toFixed(2));
    expect(r.summary.wins).toBe(r.cycles.filter((c) => Number(c.net) > 0).length);
    expect(r.summary.winRate).toBe(
      new Decimal(r.summary.wins).div(r.cycles.length).mul(100).toFixed(1),
    );
  });

  it("最大回撤为非负数且不超过累计净利波动", () => {
    const r = runAutoT(cfg(), demoPoints({ count: 100 }));
    expect(Number(r.summary.maxDrawdown)).toBeGreaterThanOrEqual(0);
    expect(r.equity.length).toBe(100);
  });

  it("买入持有基准按完整往返费用计算", () => {
    const price = points(["10", "11", "12"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "5" }), price);
    const trip = calculateRoundTrip({
      asset: "stock", buyPrice: "10", sellPrice: "12", quantity: "1000", fees,
    });
    expect(r.summary.buyHoldNet).toBe(trip.net);
  });

  it("回测收盘平仓后浮动为零，累计收益等于已配对净收益", () => {
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1" }), points(["10", "9.8", "10.3"]));
    expect(r.cycles.length).toBeGreaterThan(0);
    expect(r.summary.floatingNet).toBe("0.00");
    expect(r.summary.cumulativeWithFloating).toBe(r.summary.totalNet);
    for (const e of r.equity) {
      expect(e.cumulativeWithFloating).toBe(
        new Decimal(e.cumulativeNet).plus(e.openLegValue).toFixed(2),
      );
    }
  });

  it("相同单股涨跌幅度下，数量越大毛利与净利越大", () => {
    const price = points(["10", "9.8", "10.2"]);
    const small = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1", quantity: "100" }), price);
    const large = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "1", quantity: "1000", cash: "500000" }), price);
    expect(small.cycles).toHaveLength(1);
    expect(large.cycles).toHaveLength(1);
    expect(small.cycles[0].openPrice).toBe(large.cycles[0].openPrice);
    expect(small.cycles[0].closePrice).toBe(large.cycles[0].closePrice);
    expect(Number(large.cycles[0].gross)).toBeGreaterThan(Number(small.cycles[0].gross) * 5);
    expect(Number(large.cycles[0].net)).toBeGreaterThan(Number(small.cycles[0].net));
  });

  it("实时模式保留未平仓腿时，累计收益含浮动盈亏", () => {
    const r = runAutoT(
      cfg({
        direction: "forward",
        deviation: "0.5",
        movePercent: "50",
        forceCloseAtEnd: false,
      }),
      points(["10", "9.8", "10"]),
    );
    expect(r.cycles.length).toBe(0);
    expect(r.summary.floatingNet).toBe("20.00");
    expect(r.summary.cumulativeWithFloating).toBe(
      new Decimal(r.summary.totalNet).plus(r.summary.floatingNet).toFixed(2),
    );
    expect(r.equity.at(-1)?.cumulativeWithFloating).toBe("20.00");
  });

  it("序列结束时未平仓的腿提供明细，平仓后该明细为空", () => {
    const r = runAutoT(
      cfg({
        direction: "forward",
        deviation: "0.5",
        movePercent: "50",
        forceCloseAtEnd: false,
      }),
      points(["10", "9.8", "10"]),
    );
    expect(r.cycles).toHaveLength(0);
    expect(r.openPosition).not.toBeNull();
    expect(r.openPosition).toMatchObject({
      cycle: 1,
      type: "forward",
      quantity: "100",
      openTime: "T1",
      openPrice: "9.80",
      lastTime: "T2",
      lastPrice: "10",
      floating: "20.00",
      calendarDays: 0,
    });
    expect(r.openPosition!.reason).toContain("实时模式");
    expect(r.openPosition!.openReason).toContain("正T买入");

    const closed = runAutoT(
      cfg({ direction: "forward", deviation: "0.5", movePercent: "2" }),
      points(["10", "9.8", "10.2"]),
    );
    expect(closed.cycles).toHaveLength(1);
    expect(closed.openPosition).toBeNull();
  });
});

describe("边界与校验", () => {
  it("非法价格、空序列、超范围参数均被拒绝", () => {
    expect(() => runAutoT(cfg(), [])).toThrow(/空/);
    expect(() => runAutoT(cfg(), points(["9.995"]))).toThrow(/价格/);
    expect(() => runAutoT(cfg({ deviation: "50" }), points(["10", "11"]))).toThrow(/偏离/);
    expect(() => runAutoT(cfg({ movePercent: "-1" }), points(["10", "11"]))).toThrow(/涨跌幅度/);
  });

  it("演示数据落在交易时段内且价格合法", () => {
    const p = demoPoints({ count: 30, seed: 7 });
    expect(p).toHaveLength(30);
    expect(p.every((x) => /^\d{2}:\d{2}$/.test(x.time))).toBe(true);
    expect(p.every((x) => Number(x.price) > 0)).toBe(true);
  });

  it("收盘前不会在最后一根价格开新仓", () => {
    const price = points(["10", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", movePercent: "50" }), price);
    expect(r.trades.at(-1)?.side).toBe("sell");
  });
});

describe("底仓与做T池拆分", () => {
  const legacy = { change: false, changeThreshold: "0", volume: false, volumeMultiple: "0", deviation: true };

  it("底仓不被消耗，可卖数量来自做T池", () => {
    const r = runAutoT(
      cfg({
        baseQuantity: "1000",
        tradableQuantity: "300",
        rules: { change: true, changeThreshold: "50", volume: false, volumeMultiple: "0", deviation: false },
        movePercent: "50",
      }),
      points(["10", "9", "11"]),
    );
    expect(r.summary.tradableStart).toBe("300");
    expect(r.summary.baseRetained).toBe("1000");
    expect(r.summary.finalAvailable).toBe("300");
    expect(r.summary.maxSharedCycles).toBe(3);
  });

  it("买入持有基准按底仓加做T池计算", () => {
    const r = runAutoT(
      cfg({ baseQuantity: "1000", tradableQuantity: "300", rules: legacy, deviation: "20" }),
      points(["10", "11", "12"]),
    );
    const trip = calculateRoundTrip({
      asset: "stock", buyPrice: "10", sellPrice: "12", quantity: "1300", fees,
    });
    expect(r.summary.buyHoldNet).toBe(trip.net);
  });

  it("做T池小于单次数量时拒绝", () => {
    expect(() =>
      runAutoT(
        cfg({ baseQuantity: "1000", tradableQuantity: "50", rules: legacy }),
        points(["10", "11"]),
      ),
    ).toThrow(/数量/);
  });
});

describe("可组合做T规则", () => {
  const changeOnly = { change: true, changeThreshold: "2.5", volume: false, volumeMultiple: "0", deviation: false };
  const volumeOnly = { change: false, changeThreshold: "0", volume: true, volumeMultiple: "3", deviation: false };
  const both = { ...changeOnly, volume: true, volumeMultiple: "3" };

  it("单根跌幅达阈值触发正T买入，涨幅达阈值触发反T卖出", () => {
    const down = runAutoT(
      cfg({ direction: "forward", movePercent: "0", maxCycles: 1, rules: changeOnly }),
      points(["10", "9.7", "10.5"]),
    );
    expect(down.cycles).toHaveLength(1);
    expect(down.cycles[0]).toMatchObject({ type: "forward", openPrice: "9.70" });
    expect(down.trades[0].reason).toContain("跌幅");

    const up = runAutoT(
      cfg({ direction: "reverse", movePercent: "0", maxCycles: 1, rules: changeOnly }),
      points(["10", "10.4", "9.6"]),
    );
    expect(up.cycles).toHaveLength(1);
    expect(up.cycles[0]).toMatchObject({ type: "reverse", openPrice: "10.40" });
    expect(up.trades[0].reason).toContain("涨幅");
  });

  it("成交量按每根增量计算，达到倍数才触发", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "9.7", volume: "400" },
      { time: "T2", price: "10.5", volume: "500" },
    ];
    const hit = runAutoT(
      cfg({ direction: "forward", movePercent: "0", maxCycles: 1, rules: volumeOnly }),
      bars,
    );
    expect(hit.cycles).toHaveLength(1);
    expect(hit.trades[0].reason).toContain("当根下跌");

    const thin: PricePoint[] = [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "9.7", volume: "150" },
      { time: "T2", price: "10.5", volume: "200" },
    ];
    const miss = runAutoT(
      cfg({ direction: "forward", movePercent: "0", maxCycles: 1, rules: volumeOnly }),
      thin,
    );
    expect(miss.cycles).toHaveLength(0);
  });

  it("同时勾选涨跌幅与成交量时，必须在同一根K线上都满足", () => {
    const bars = (v1: string): PricePoint[] => [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "9.7", volume: v1 },
      { time: "T2", price: "10.5", volume: "500" },
    ];
    const hit = runAutoT(
      cfg({ direction: "forward", movePercent: "0", maxCycles: 1, rules: both }),
      bars("400"),
    );
    expect(hit.cycles).toHaveLength(1);
    expect(hit.trades[0].reason).toContain("量3.00倍");

    const miss = runAutoT(
      cfg({ direction: "forward", movePercent: "0", maxCycles: 1, rules: both }),
      bars("150"),
    );
    expect(miss.cycles).toHaveLength(0);
  });

  it("未启用任何规则时拒绝运行", () => {
    const none = { change: false, changeThreshold: "0", volume: false, volumeMultiple: "0", deviation: false };
    expect(() => runAutoT(cfg({ rules: none }), points(["10", "11"]))).toThrow(/规则/);
  });
});

describe("首根种子与成交量口径回归", () => {
  const changeOnly = { change: true, changeThreshold: "2.5", volume: false, volumeMultiple: "0", deviation: false };
  const volumeOnly = { change: false, changeThreshold: "0", volume: true, volumeMultiple: "3", deviation: false };
  const both = { change: true, changeThreshold: "2.5", volume: true, volumeMultiple: "3", deviation: false };

  it("成交量倍数按每根增量之比，而非增量除以累计量", () => {
    // 累计量 100->1400->1500：第二根增量 1300 是第一根 100 的 13 倍；
    // 旧的错误口径 1300/1400=0.93 倍永远达不到 3。
    const bars: PricePoint[] = [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "10.3", volume: "1400" },
      { time: "T2", price: "10.4", volume: "1500" },
    ];
    const hit = runAutoT(
      cfg({ direction: "reverse", movePercent: "0", maxCycles: 1, rules: volumeOnly }),
      bars,
    );
    expect(hit.cycles).toHaveLength(1);
    expect(hit.trades[0].reason).toContain("量13.00倍");
  });

  it("首根用种子价格与种子量判定，9:45 相对前一日收盘与量能可触发", () => {
    // 前一日收盘 4.71、前一日末根量为 9850；今日首根收 4.84(+2.76%)、量增量 57344(5.82倍)
    const bars: PricePoint[] = [
      { time: "09:45", price: "4.84", volume: "57344" },
      { time: "10:00", price: "4.80", volume: "70000" },
      { time: "10:15", price: "4.78", volume: "80000" },
    ];
    const r = runAutoT(
      cfg({
        direction: "reverse", movePercent: "0", maxCycles: 1, rules: both,
        seed: { price: "4.71", volume: "9850" },
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.trades[0].reason).toContain("涨幅2.76%");
    expect(r.trades[0].reason).toContain("量5.82倍");
  });

  it("无种子时首根不产生信号", () => {
    const bars: PricePoint[] = [
      { time: "09:45", price: "4.84", volume: "57344" },
      { time: "10:00", price: "4.80", volume: "70000" },
    ];
    const r = runAutoT(
      cfg({ direction: "reverse", movePercent: "0", maxCycles: 1, rules: changeOnly }),
      bars,
    );
    expect(r.cycles).toHaveLength(0);
  });
});

describe("开平仓时间与持仓目标价", () => {
  it("开平仓时间显示年份，旧的月日时间只在能唯一对上K线时补年份", () => {
    expect(formatTradeTime("2026/12/14 10:45")).toBe("2026/12/14 10:45");
    expect(formatTradeTime("2026-12-14")).toBe("2026/12/14");
    expect(
      formatTradeTime("12/14 10:45", [{ time: "2026/12/14 10:45" }, { time: "2026/12/14 10:50" }]),
    ).toBe("2026/12/14 10:45");
    expect(
      formatTradeTime("12/14 10:45", [{ time: "2025/12/14 10:45" }, { time: "2026/12/14 10:45" }]),
    ).toBe("2026/12/14 10:45");
    expect(formatTradeTime("2026/12/14 10:45", [])).toBe("2026/12/14 10:45");
  });

  it("持仓改过的止盈价按绝对价格平仓，不再套用规则浮度", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10.00" },
      { time: "T1", price: "9.80", high: "9.85", low: "9.75" },
      { time: "T2", price: "9.86", high: "9.92", low: "9.82" },
    ];
    const opened = runAutoT(
      cfg({ direction: "forward", movePercent: "50", forceCloseAtEnd: false }),
      bars.slice(0, 2),
    );
    expect(opened.openPosition).not.toBeNull();
    const patched = setOpenExitPrices(opened, opened.openPosition!.cycle, { takeProfitPrice: "9.90" });
    expect(patched?.openPosition?.customTakeProfitPrice).toBe("9.90");
    const closed = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        forceCloseAtEnd: false,
        resume: { ...patched!.checkpoint, startIndex: 2 },
      }),
      bars,
    );
    expect(closed.cycles).toHaveLength(1);
    expect(closed.cycles[0].closePrice).toBe("9.90");
  });

  it("平仓规则组下，改过的止盈价按绝对价格平仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10.00" },
      { time: "T1", price: "9.80", high: "9.85", low: "9.75" },
      { time: "T2", price: "9.86", high: "9.92", low: "9.82" },
    ];
    const rules = {
      direction: "forward" as const,
      movePercent: "50",
      forceCloseAtEnd: false,
      exitComposite: true,
      exitGroups: [
        {
          logic: "or" as const,
          rules: [
            { kind: "move" as const, threshold: "50" },
            { kind: "stop" as const, threshold: "50", cooldownBars: 2 },
          ],
        },
      ],
    };
    const opened = runAutoT(cfg(rules), bars.slice(0, 2));
    expect(opened.openPosition).not.toBeNull();
    const patched = setOpenExitPrices(opened, opened.openPosition!.cycle, { takeProfitPrice: "9.90" });
    const closed = runAutoT(
      cfg({ ...rules, resume: { ...patched!.checkpoint, startIndex: 2 } }),
      bars,
    );
    expect(closed.cycles).toHaveLength(1);
    expect(closed.cycles[0].closePrice).toBe("9.90");
  });

  it("改过的止损价仍遵守冷却，冷却结束后按绝对价格平仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10.00" },
      { time: "T1", price: "9.80", high: "9.85", low: "9.75" },
      { time: "T2", price: "9.78", high: "9.82", low: "9.74" },
      { time: "T3", price: "9.76", high: "9.80", low: "9.72" },
    ];
    const rules = {
      direction: "forward" as const,
      movePercent: "50",
      forceCloseAtEnd: false,
      exitComposite: true,
      exitGroups: [
        {
          logic: "or" as const,
          rules: [
            { kind: "move" as const, threshold: "50" },
            { kind: "stop" as const, threshold: "50", cooldownBars: 2 },
          ],
        },
      ],
    };
    const opened = runAutoT(cfg(rules), bars.slice(0, 2));
    const patched = setOpenExitPrices(opened, opened.openPosition!.cycle, { stopPrice: "9.76" });
    const cooling = runAutoT(
      cfg({ ...rules, resume: { ...patched!.checkpoint, startIndex: 2 } }),
      bars.slice(0, 3),
    );
    expect(cooling.openPosition).not.toBeNull();
    expect(cooling.cycles).toHaveLength(0);
    const closed = runAutoT(
      cfg({ ...rules, resume: { ...cooling.checkpoint, startIndex: 3 } }),
      bars,
    );
    expect(closed.cycles).toHaveLength(1);
    expect(closed.cycles[0].closePrice).toBe("9.76");
  });

  it("合批加仓后清掉改过的止盈价，改回按新成本计算", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10.00" },
      { time: "T1", price: "9.80", high: "9.82", low: "9.78" },
      { time: "T2", price: "9.70", high: "9.72", low: "9.68" },
    ];
    const rules = {
      direction: "forward" as const,
      quantity: "200",
      movePercent: "50",
      forceCloseAtEnd: false,
      batchOpen: { count: 2, stepPercent: "1" },
    };
    const opened = runAutoT(cfg(rules), bars.slice(0, 2));
    expect(opened.openPosition?.quantity).toBe("100");
    const patched = setOpenExitPrices(opened, opened.openPosition!.cycle, { takeProfitPrice: "9.90" });
    const merged = runAutoT(
      cfg({ ...rules, resume: { ...patched!.checkpoint, startIndex: 2 } }),
      bars,
    );
    expect(merged.openPosition?.quantity).toBe("200");
    expect(merged.openPosition?.customTakeProfitPrice).toBeUndefined();
  });

  it("止盈价和止损价按正T、反T方向取整", () => {
    expect(positionExitPrice("9.80", "1.5", "forward", "stock")).toBe("9.95");
    expect(positionExitPrice("9.80", "1", "forward", "stock", true)).toBe("9.70");
    expect(positionExitPrice("10.00", "1.5", "reverse", "stock")).toBe("9.85");
    expect(positionExitPrice("10.00", "1", "reverse", "stock", true)).toBe("10.10");
  });
});

describe("开仓时间段规则", () => {
  const bars: PricePoint[] = [
    { time: "12/14 09:35", price: "10" },
    { time: "12/14 09:38", price: "9.7" },
    { time: "12/14 09:45", price: "9.6" },
    { time: "12/14 15:00", price: "9.8" },
  ];
  const timed = (timeFrom: string, timeTo: string) => ({
    change: true,
    changeThreshold: "2",
    volume: false,
    volumeMultiple: "0",
    deviation: false,
    time: true,
    timeFrom,
    timeTo,
  });

  it("起始与结束端点都包含，时段内的跌幅信号可开仓", () => {
    const r = runAutoT(
      cfg({ direction: "forward", rules: timed("09:38", "09:38"), movePercent: "50" }),
      bars,
    );
    expect(r.trades[0].time).toBe("12/14 09:38");
    expect(r.cycles).toHaveLength(1);
    expect(r.diagnostics[1].action).toBe("正T买入");
    expect(r.diagnostics[1].detail).toContain("时段 09:38–09:38 ✓");
    expect(r.notes.some((n) => n.includes("开仓时间段 09:38–09:38"))).toBe(true);
  });

  it("时段外不触发开仓，诊断显示具体拦截原因", () => {
    const r = runAutoT(
      cfg({ direction: "forward", rules: timed("09:40", "15:00"), movePercent: "50" }),
      bars,
    );
    expect(r.cycles).toHaveLength(0);
    expect(r.diagnostics[1].blocked).toBe("不在开仓时间段");
    expect(r.diagnostics[1].detail).toContain("时段 09:40–15:00 ✗");
  });

  it("时间格式与先后顺序会被校验", () => {
    expect(() =>
      runAutoT(cfg({ rules: timed("9:8", "15:00") }), bars),
    ).toThrow(/HH:MM/);
    expect(() =>
      runAutoT(cfg({ rules: timed("15:00", "09:38") }), bars),
    ).toThrow(/不能晚于/);
  });

  it("开仓时间允许 9:48 这种一位小时，并按 09:48 判断窗口", () => {
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: false,
          groups: [
            {
              logic: "and",
              rules: [
                { kind: "change", threshold: "1.7" },
                { kind: "time", windows: "09:38~9:48;13:04~13:20" },
              ],
            },
          ],
        },
      }),
      bars,
    );
    expect(r.cycles.length).toBeGreaterThan(0);
    expect(r.diagnostics[1].detail).toContain("时间09:38–09:48,13:04–13:20✓");
  });
});

describe("盘中最高/最低价触发平仓", () => {
  const forward = () => cfg({ direction: "forward", deviation: "0.5", movePercent: "2" });

  it("收盘价未达标但K线最高价达标时按目标价平仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8", high: "9.85", low: "9.75" },
      { time: "T2", price: "9.85", high: "10.1", low: "9.82" },
    ];
    const r = runAutoT(forward(), bars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0]).toMatchObject({
      openPrice: "9.80",
      closeTime: "T2",
      closePrice: "10.00",
      closeReason: "达到涨跌幅度（盘中触价）",
    });
    expect(Number(r.cycles[0].gross)).toBeGreaterThan(0);
    expect(r.diagnostics[2].exitDetail).toContain("盘中最高 10.10/目标 10.00 ✓");
    expect(r.diagnostics[2].high).toBe("10.1");
    expect(r.notes.some((n) => n.includes("触发价"))).toBe(true);
  });

  it("无最高/最低价时仍按收盘价判定", () => {
    const r = runAutoT(forward(), points(["10", "9.8", "9.85"]));
    expect(r.cycles[0].closePrice).toBe("9.85");
    expect(r.cycles[0].closeReason).toBe("收盘平仓");
  });

  it("没有更小周期时，开仓当根即使触及止盈也不平仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8", high: "10.5", low: "9.7" },
      { time: "T2", price: "9.85", high: "9.9", low: "9.82" },
    ];
    const r = runAutoT(forward(), bars);
    expect(r.diagnostics[1].action).toBe("正T买入");
    expect(r.diagnostics[1].closed).toBeNull();
    expect(r.diagnostics[1].exitDetail).toContain("缺少更小周期");
    expect(r.diagnostics[1].exitDetail).toContain("开仓当根不止损");
    expect(r.cycles[0].openTime).toBe("T1");
    expect(r.cycles[0].closeTime).toBe("T2");
  });

  it("券商开仓未成交前，实盘达到盈利也不平仓、不写入配对", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8", high: "10.5", low: "9.7" },
      { time: "T2", price: "10.3", high: "10.4", low: "9.9" },
    ];
    const held = runAutoT(
      { ...forward(), forceCloseAtEnd: false, holdLiveExit: true, liveFilledOpens: [] },
      bars,
    );
    expect(held.cycles).toHaveLength(0);
    expect(held.openPosition).not.toBeNull();
    expect(held.diagnostics.some((row) => row.detail.includes("等待券商开仓成交，暂不平仓"))).toBe(true);

    const open = held.openPosition!;
    const filled = runAutoT(
      {
        ...forward(),
        forceCloseAtEnd: false,
        holdLiveExit: true,
        liveFilledOpens: [`${open.openTime}|${open.openPrice}|${open.type}`],
      },
      bars,
    );
    expect(filled.cycles).toHaveLength(1);
    expect(filled.cycles[0].closeReason).toContain("达到涨跌幅度");
  });

  it("实时模式不依赖更小周期，开仓当根可以按已走出的价格止盈", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8", high: "10.5", low: "9.7" },
      { time: "T2", price: "9.85", high: "9.9", low: "9.82" },
    ];
    const r = runAutoT({ ...forward(), forceCloseAtEnd: false }, bars);
    expect(r.cycles[0].closeTime).toBe("T1");
    expect(r.cycles[0].closeReason).toBe("达到涨跌幅度（盘中触价）");
    expect(r.diagnostics[1].closed).toBe("达到涨跌幅度（盘中触价）");
    expect(r.diagnostics[1].exitDetail).toContain("开仓当根不止损");
    expect(r.diagnostics[1].exitDetail).not.toContain("缺少更小周期");
  });

  it("更小周期确认开仓之后的价格走向时，开仓当根可以止盈", () => {
    const bars: PricePoint[] = [
      { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "12/01 09:45", price: "9.80", high: "10.20", low: "9.70", open: "9.90" },
      { time: "12/01 10:00", price: "9.85", high: "9.90", low: "9.82", open: "9.85" },
    ];
    const pathSeries: PricePoint[] = [
      { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "12/01 09:35", price: "9.80", high: "9.88", low: "9.70", open: "9.90" },
      { time: "12/01 09:40", price: "10.10", high: "10.20", low: "9.90", open: "9.90" },
      { time: "12/01 09:45", price: "9.80", high: "9.90", low: "9.75", open: "10.10" },
    ];
    const r = runAutoT({ ...forward(), pathSeries }, bars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].openTime).toBe("12/01 09:35");
    expect(r.cycles[0].closeTime).toBe("12/01 09:40");
    expect(r.cycles[0].closeReason).toBe("达到涨跌幅度（盘中触价）");
    expect(r.diagnostics[1].closed).toBe("达到涨跌幅度（盘中触价）");
  });

  it("多档小周期按1分钟优先、缺数据时回退5分钟，并记录确认开仓的周期与具体时间", () => {
    const bars: PricePoint[] = [
      { time: "2026/11/17 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "2026/11/17 09:45", price: "9.80", high: "10.20", low: "9.70", open: "9.90" },
      { time: "2026/11/17 15:00", price: "9.85", high: "9.90", low: "9.82", open: "9.85" },
      { time: "2026/11/18 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "2026/11/18 09:45", price: "9.80", high: "10.20", low: "9.70", open: "9.90" },
      { time: "2026/11/18 15:00", price: "9.85", high: "9.90", low: "9.82", open: "9.85" },
    ];
    // 1分钟只覆盖 11/18，11/17 需要回退到 5分钟
    const oneMin: PricePoint[] = [
      { time: "2026/11/18 09:31", price: "9.95", high: "9.98", low: "9.92", open: "9.98" },
      { time: "2026/11/18 09:33", price: "9.75", high: "9.85", low: "9.70", open: "9.88" },
      { time: "2026/11/18 09:38", price: "10.12", high: "10.20", low: "9.90", open: "9.90" },
      { time: "2026/11/18 09:45", price: "9.80", high: "9.90", low: "9.78", open: "10.12" },
    ];
    const fiveMin: PricePoint[] = [
      { time: "2026/11/17 09:35", price: "9.78", high: "9.86", low: "9.70", open: "9.90" },
      { time: "2026/11/17 09:40", price: "10.15", high: "10.20", low: "9.90", open: "9.90" },
      { time: "2026/11/17 09:45", price: "9.80", high: "9.90", low: "9.78", open: "10.15" },
    ];
    const r = runAutoT(
      {
        ...forward(),
        sessionEnds: [2],
        pathSeriesList: [
          { period: "1", points: oneMin },
          { period: "5", points: fiveMin },
        ],
      },
      bars,
    );
    expect(r.cycles).toHaveLength(2);
    expect(r.cycles[0]).toMatchObject({
      openTime: "2026/11/17 09:35",
      closeTime: "2026/11/17 09:40",
      openPathPeriod: "5",
    });
    expect(r.cycles[1]).toMatchObject({
      openTime: "2026/11/18 09:33",
      closeTime: "2026/11/18 09:38",
      openPathPeriod: "1",
    });
  });

  it("实盘未走完的K线按当前成交时间判断开仓窗口，09:34不能因K线标成09:45而提前开仓", () => {
    const bars: PricePoint[] = [
      { time: "2026/12/28 09:30", price: "10.00", open: "10.00", high: "10.00", low: "10.00" },
      { time: "2026/12/28 09:45", price: "10.20", open: "10.00", high: "10.25", low: "10.00" },
    ];
    const groups = [
      {
        logic: "and" as const,
        rules: [
          { kind: "change" as const, threshold: "1.7" },
          { kind: "time" as const, windows: "09:38~09:45;13:04~13:20" },
        ],
      },
    ];
    const liveCfg = (liveExecutionTime: string) =>
      cfg({
        direction: "reverse",
        movePercent: "50",
        maxCycles: 1,
        forceCloseAtEnd: false,
        liveExecutionTime,
        rules: { change: false, changeThreshold: "0", volume: false, volumeMultiple: "0", deviation: false, groups },
      });
    const early = runAutoT(liveCfg("2026/12/28 09:34"), bars);
    expect(early.trades).toHaveLength(0);
    expect(early.diagnostics[1].action).toBe("");
    expect(early.diagnostics[1].detail).toContain("时间09:38–09:45,13:04–13:20✗");

    const inside = runAutoT(liveCfg("2026/12/28 09:40"), bars);
    expect(inside.trades).toHaveLength(1);
    expect(inside.trades[0].time).toBe("2026/12/28 09:40");
    expect(inside.diagnostics[1].detail).toContain("时间09:38–09:45,13:04–13:20✓");

    const after = runAutoT(liveCfg("2026/12/28 09:46"), bars);
    expect(after.trades).toHaveLength(0);
    expect(after.diagnostics[1].detail).toContain("时间09:38–09:45,13:04–13:20✗");
  });

  it("实盘模式使用当前成交时间作为开仓和平仓时间，不记录小周期确认周期", () => {
    const bars: PricePoint[] = [
      { time: "2026/12/18 09:30", price: "10.00" },
      { time: "2026/12/18 09:45", price: "9.80", high: "10.50", low: "9.70" },
    ];
    const r = runAutoT(
      { ...forward(), forceCloseAtEnd: false, liveExecutionTime: "2026/12/18 09:37" },
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].openTime).toBe("2026/12/18 09:37");
    expect(r.cycles[0].closeTime).toBe("2026/12/18 09:37");
    expect(r.cycles[0].openPathPeriod).toBeUndefined();
  });

  it("实盘模式重算历史K线时，历史开平仓保留各自K线时间，不被当前系统时间覆盖", () => {
    const bars: PricePoint[] = [
      { time: "2026/12/24 09:30", price: "10.00" },
      { time: "2026/12/24 09:45", price: "9.80", high: "10.50", low: "9.70" },
      { time: "2026/12/24 15:00", price: "10.10", high: "10.15", low: "10.05" },
    ];
    const r = runAutoT(
      { ...forward(), forceCloseAtEnd: false, liveExecutionTime: "2026/12/24 15:20" },
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].openTime).toBe("2026/12/24 09:45");
    expect(r.cycles[0].closeTime).toBe("2026/12/24 09:45");
  });

  it("登录后逐根回放历史K线时，开平仓时间不被当前系统时间覆盖", () => {
    const bars: PricePoint[] = [
      { time: "2026/12/24 09:30", price: "10.00" },
      { time: "2026/12/24 09:45", price: "9.80", high: "10.50", low: "9.70" },
      { time: "2026/12/24 15:00", price: "10.10", high: "10.15", low: "10.05" },
    ];
    let resume: AutoTConfig["resume"];
    let last = runAutoT(
      { ...forward(), forceCloseAtEnd: false, liveExecutionTime: "2026/12/24 16:17", liveSeriesLength: bars.length },
      bars.slice(0, 1),
    );
    for (let index = 1; index < bars.length; index++) {
      resume = { ...last.checkpoint, startIndex: index };
      last = runAutoT(
        {
          ...forward(),
          forceCloseAtEnd: false,
          liveExecutionTime: "2026/12/24 16:17",
          liveSeriesLength: bars.length,
          resume,
        },
        bars.slice(0, index + 1),
      );
    }
    expect(last.cycles).toHaveLength(1);
    expect(last.cycles[0].openTime).toBe("2026/12/24 09:45");
    expect(last.cycles[0].closeTime).toBe("2026/12/24 09:45");
  });

  it("止盈只出现在开仓那根更小周期时，开仓当根不平仓", () => {
    const bars: PricePoint[] = [
      { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "12/01 09:45", price: "9.80", high: "10.20", low: "9.70", open: "9.90" },
      { time: "12/01 10:00", price: "9.85", high: "9.90", low: "9.82", open: "9.85" },
    ];
    const pathSeries: PricePoint[] = [
      { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "12/01 09:35", price: "9.80", high: "10.20", low: "9.70", open: "9.90" },
      { time: "12/01 09:40", price: "9.82", high: "9.90", low: "9.78", open: "9.80" },
      { time: "12/01 09:45", price: "9.80", high: "9.88", low: "9.76", open: "9.82" },
    ];
    const r = runAutoT({ ...forward(), pathSeries }, bars);
    expect(r.diagnostics[1].action).toBe("正T买入");
    expect(r.diagnostics[1].closed).toBeNull();
    expect(r.diagnostics[1].exitDetail).toContain("开仓当根不止盈");
    expect(r.diagnostics[1].exitDetail).toContain("更小周期未确认开仓后的价格走向");
    expect(r.cycles[0]?.closeTime).not.toBe("12/01 09:45");
  });

  it("更小周期没有覆盖到主周期结束时刻时，开仓当根不平仓", () => {
    const bars: PricePoint[] = [
      { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "12/01 09:45", price: "9.80", high: "10.20", low: "9.70", open: "9.90" },
      { time: "12/01 10:00", price: "9.85", high: "9.90", low: "9.82", open: "9.85" },
    ];
    const pathSeries: PricePoint[] = [
      { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
      { time: "12/01 09:35", price: "9.80", high: "9.88", low: "9.70", open: "9.90" },
      { time: "12/01 09:40", price: "10.10", high: "10.20", low: "9.90", open: "9.90" },
    ];
    const r = runAutoT({ ...forward(), pathSeries }, bars);
    expect(r.diagnostics[1].action).toBe("正T买入");
    expect(r.diagnostics[1].closed).toBeNull();
    expect(r.diagnostics[1].exitDetail).toContain("缺少更小周期");
    expect(r.diagnostics[1].exitDetail).toContain("开仓当根不止损");
  });

  it("开仓当根即使触及止损也不平仓，默认冷却2根后才允许止损", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8", high: "9.85", low: "9.60" },
      { time: "T2", price: "9.7", high: "9.75", low: "9.60" },
      { time: "T3", price: "9.65", high: "9.70", low: "9.60" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        deviation: "0.5",
        movePercent: "2",
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: true,
          stop: true,
          stopPercent: "1",
        },
      }),
      bars,
    );
    expect(r.trades[0].time).toBe("T1");
    expect(r.diagnostics[1].closed).toBeNull();
    expect(r.diagnostics[1].exitDetail).toContain("开仓当根不止损");
    expect(r.diagnostics[2].closed).toBeNull();
    expect(r.cycles[0].closeTime).toBe("T3");
    expect(r.cycles[0].closeReason).toBe("达到逆向止损");
  });

  it("反T用K线最低价判定并按目标价回补", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "10.2", high: "10.25", low: "10.1" },
      { time: "T2", price: "10.15", high: "10.18", low: "9.9" },
    ];
    const r = runAutoT(cfg({ direction: "reverse", deviation: "0.5", movePercent: "2" }), bars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0]).toMatchObject({
      type: "reverse",
      closePrice: "9.99",
      closeReason: "达到涨跌幅度（盘中触价）",
    });
    expect(r.diagnostics[2].exitDetail).toContain("盘中最低 9.90/目标 9.99 ✓");
  });

  it("均价线偏离：开盘先低后拉升时，不会用收盘后抬高的均价线在09:30误触发正T买入", () => {
    const bars: PricePoint[] = [
      {
        time: "2026/12/18 09:45",
        open: "4.61",
        high: "4.74",
        low: "4.61",
        price: "4.72",
        volume: "1000",
        amount: "468000.00",
      },
      {
        time: "2026/12/18 15:00",
        open: "4.72",
        high: "4.75",
        low: "4.70",
        price: "4.73",
        volume: "2000",
        amount: "940000.00",
      },
    ];
    const oneMin: PricePoint[] = [
      { time: "2026/12/18 09:30", open: "4.61", high: "4.63", low: "4.61", price: "4.62", volume: "100", amount: "46150.00" },
      { time: "2026/12/18 09:33", open: "4.62", high: "4.68", low: "4.62", price: "4.67", volume: "350", amount: "162650.00" },
      { time: "2026/12/18 09:36", open: "4.67", high: "4.72", low: "4.67", price: "4.70", volume: "650", amount: "303650.00" },
      { time: "2026/12/18 09:45", open: "4.70", high: "4.74", low: "4.70", price: "4.72", volume: "1000", amount: "468000.00" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: false,
          groups: [
            {
              logic: "and",
              rules: [
                { kind: "deviation", threshold: "1" },
                { kind: "time", windows: "09:30~14:45" },
              ],
            },
          ],
        },
        pathSeriesList: [{ period: "1", points: oneMin }],
      }),
      bars,
    );
    expect(r.trades).toHaveLength(0);
    expect(r.cycles).toHaveLength(0);
  });

  it("均价线偏离：更小周期盘中真实跌破当时实时均价线时才触发，并展示真实偏离幅度", () => {
    const bars: PricePoint[] = [
      {
        time: "2026/12/18 09:45",
        open: "5.00",
        high: "5.02",
        low: "4.99",
        price: "5.00",
        volume: "1000",
        amount: "500000.00",
      },
      {
        time: "2026/12/18 10:00",
        open: "5.00",
        high: "5.06",
        low: "4.90",
        price: "5.01",
        volume: "1400",
        amount: "699600.00",
      },
      {
        time: "2026/12/18 15:00",
        open: "5.01",
        high: "5.02",
        low: "5.00",
        price: "5.01",
        volume: "1600",
        amount: "799800.00",
      },
    ];
    // 10:00 这根 15 分钟在 09:50 急跌至 4.90（当时实时均价约 4.995，偏离约 -1.90%），随后 09:58 拉升至 5.05 止盈
    const oneMin: PricePoint[] = [
      { time: "2026/12/18 09:45", open: "5.00", high: "5.02", low: "4.99", price: "5.00", volume: "1000", amount: "500000.00" },
      { time: "2026/12/18 09:46", open: "5.00", high: "5.01", low: "4.98", price: "4.99", volume: "1050", amount: "524950.00" },
      { time: "2026/12/18 09:50", open: "4.99", high: "4.99", low: "4.90", price: "4.90", volume: "1100", amount: "549450.00" },
      { time: "2026/12/18 09:58", open: "4.92", high: "5.06", low: "4.92", price: "5.05", volume: "1300", amount: "649450.00" },
      { time: "2026/12/18 10:00", open: "5.05", high: "5.05", low: "5.00", price: "5.01", volume: "1400", amount: "699600.00" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "2",
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: false,
          groups: [
            {
              logic: "and",
              rules: [
                { kind: "deviation", threshold: "1" },
                { kind: "time", windows: "09:30~14:45" },
              ],
            },
          ],
        },
        pathSeriesList: [{ period: "1", points: oneMin }],
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0]).toMatchObject({
      openTime: "2026/12/18 09:50",
      openPrice: "4.90",
      openPathPeriod: "1",
      closeTime: "2026/12/18 09:58",
    });
    expect(r.cycles[0].openReason).toContain("偏离-1.90%");
    expect(r.cycles[0].openReason).not.toContain("·1.00%·");
  });

  it("均价线偏离：实时模式按当前最新价对比实时均价，不用过去最低价误触发", () => {
    const risingBar: PricePoint[] = [
      {
        time: "2026/12/18 09:45",
        open: "4.61",
        high: "4.70",
        low: "4.61",
        price: "4.70",
        volume: "650",
        amount: "303650.00",
      },
    ];
    const baseCfg = cfg({
      direction: "forward",
      movePercent: "50",
      forceCloseAtEnd: false,
      liveExecutionTime: "2026/12/18 09:36",
      rules: {
        change: false,
        changeThreshold: "0",
        volume: false,
        volumeMultiple: "0",
        deviation: false,
        groups: [{ logic: "and", rules: [{ kind: "deviation", threshold: "1" }] }],
      },
    });
    const noHit = runAutoT(baseCfg, risingBar);
    expect(noHit.trades).toHaveLength(0);

    // 当现价真正跌破实时均价 1% 时才按现价成交
    const fallingBar: PricePoint[] = [
      {
        time: "2026/12/18 09:45",
        open: "4.70",
        high: "4.72",
        low: "4.60",
        price: "4.60",
        volume: "700",
        amount: "326900.00",
      },
    ];
    const hit = runAutoT(baseCfg, fallingBar);
    expect(hit.trades).toHaveLength(1);
    expect(hit.trades[0]).toMatchObject({
      side: "buy",
      time: "2026/12/18 09:36",
      price: "4.60",
    });
  });

  it("均价线偏离：无更小周期回测时，开盘低走但收盘高于均价的阳线不误触发正T", () => {
    const bars: PricePoint[] = [
      {
        time: "2026/12/18 09:45",
        open: "4.61",
        high: "4.72",
        low: "4.61",
        price: "4.70",
        volume: "1000",
        amount: "468000.00",
      },
      {
        time: "2026/12/18 15:00",
        open: "4.70",
        high: "4.72",
        low: "4.69",
        price: "4.71",
        volume: "1500",
        amount: "703500.00",
      },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: false,
          groups: [{ logic: "and", rules: [{ kind: "deviation", threshold: "1" }] }],
        },
      }),
      bars,
    );
    expect(r.trades).toHaveLength(0);
  });

  it("开仓时间窗口过滤更小周期：09:38后才能开仓时，跳过09:35并优先用窗口内小周期确认", () => {
    const bars: PricePoint[] = [
      { time: "2026/12/11 15:00", open: "4.70", high: "4.72", low: "4.68", price: "4.70" },
      { time: "2026/12/14 09:45", open: "4.75", high: "4.82", low: "4.74", price: "4.80" },
      { time: "2026/12/14 15:00", open: "4.80", high: "4.82", low: "4.78", price: "4.79" },
    ];
    // 5分钟回退：09:35 在 09:38 之前触及 4.78，09:40 在窗口内再次触及 4.78
    const fiveMin: PricePoint[] = [
      { time: "2026/12/14 09:35", open: "4.75", high: "4.82", low: "4.74", price: "4.76" },
      { time: "2026/12/14 09:40", open: "4.76", high: "4.81", low: "4.76", price: "4.80" },
      { time: "2026/12/14 09:45", open: "4.80", high: "4.80", low: "4.78", price: "4.79" },
    ];
    const base = cfg({
      direction: "reverse",
      movePercent: "50",
      rules: {
        change: false,
        changeThreshold: "0",
        volume: false,
        volumeMultiple: "0",
        deviation: false,
        groups: [
          {
            logic: "and",
            rules: [
              { kind: "change", threshold: "1.5" },
              { kind: "time", windows: "09:38~09:55" },
            ],
          },
        ],
      },
      pathSeriesList: [{ period: "5", points: fiveMin }],
    });
    const r = runAutoT(base, bars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].openTime).toBe("2026/12/14 09:40");
    expect(r.cycles[0].openPathPeriod).toBe("5");

    // 若只有 09:35（窗口外）触及，09:40/09:45 未触及，则不成交
    const onlyBeforeWindow: PricePoint[] = [
      { time: "2026/12/14 09:35", open: "4.75", high: "4.82", low: "4.74", price: "4.74" },
      { time: "2026/12/14 09:40", open: "4.74", high: "4.76", low: "4.73", price: "4.75" },
      { time: "2026/12/14 09:45", open: "4.75", high: "4.76", low: "4.74", price: "4.75" },
    ];
    const skipped = runAutoT({ ...base, pathSeriesList: [{ period: "5", points: onlyBeforeWindow }] }, bars);
    expect(skipped.cycles).toHaveLength(0);
  });

  it("收盘价已达标时仍按盘中触发价平仓，不用收盘价", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8" },
      { time: "T2", price: "10.3", high: "10.5", low: "9.8" },
    ];
    const r = runAutoT(forward(), bars);
    expect(r.cycles[0].closePrice).toBe("10.00");
    expect(r.cycles[0].closeReason).toBe("达到涨跌幅度（盘中触价）");
  });

  it("收盘涨幅不足但最高价已达反T阈值时按触发价卖出", () => {
    const bars: PricePoint[] = [
      { time: "11/13 10:15", price: "4.88", high: "4.88", low: "4.80", open: "4.80" },
      { time: "11/13 10:30", price: "4.94", high: "5.13", low: "4.87", open: "4.87" },
      { time: "11/13 10:45", price: "4.97", high: "5.00", low: "4.93", open: "4.94" },
    ];
    const r = runAutoT(
      cfg({
        direction: "reverse",
        movePercent: "50",
        maxCycles: 1,
        rules: { change: true, changeThreshold: "1.5", volume: false, volumeMultiple: "0", deviation: false },
      }),
      bars,
    );
    expect(r.trades[0]).toMatchObject({ side: "sell", time: "11/13 10:30", price: "4.96" });
    expect(r.diagnostics[1].action).toBe("反T卖出");
    expect(r.diagnostics[1].detail).toContain("最高5.12%");
    expect(new Decimal("4.94").minus("4.88").div("4.88").mul(100).lt(1.5)).toBe(true);
  });

  it("收盘跌幅不足但最低价已达正T阈值时按触发价买入", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10.00", high: "10.00", low: "9.98", open: "10.00" },
      { time: "T1", price: "9.95", high: "9.98", low: "9.80", open: "9.97" },
      { time: "T2", price: "9.96", high: "9.97", low: "9.94", open: "9.95" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        maxCycles: 1,
        rules: { change: true, changeThreshold: "1.5", volume: false, volumeMultiple: "0", deviation: false },
      }),
      bars,
    );
    expect(r.trades[0]).toMatchObject({ side: "buy", time: "T1", price: "9.85" });
    expect(r.diagnostics[1].action).toBe("正T买入");
  });

  it("开盘已越过反T触发价时按开盘价卖出", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10.00", open: "10.00", high: "10.00", low: "10.00" },
      { time: "T1", price: "10.20", open: "10.30", high: "10.40", low: "10.18" },
    ];
    const r = runAutoT(
      cfg({
        direction: "reverse",
        movePercent: "50",
        maxCycles: 1,
        forceCloseAtEnd: false,
        rules: { change: true, changeThreshold: "2", volume: false, volumeMultiple: "0", deviation: false },
      }),
      bars,
    );
    expect(r.trades[0].price).toBe("10.30");
  });
});

describe("多开仓/平仓时间段与盈利回落平仓", () => {
  const changeRules = {
    change: true,
    changeThreshold: "0.1",
    volume: false,
    volumeMultiple: "0",
    deviation: false,
    time: true,
    timeFrom: "00:00",
    timeTo: "23:59",
  };

  it("时间段字符串可往返解析，空或 - 的结束时间显示为收盘", () => {
    const rows = parseTimeWindows("09:38~-;13:30~14:00");
    expect(rows).toEqual([
      { from: "09:38", to: "-" },
      { from: "13:30", to: "14:00" },
    ]);
    expect(encodeTimeWindows(rows)).toBe("09:38~-;13:30~14:00");
    expect(encodeTimeWindows([{ from: "9:48", to: "9:48" }])).toBe("09:48~09:48");
    expect(parseTimeWindows("09:38~9:48")).toEqual([{ from: "09:38", to: "09:48" }]);
    expect(timeWindowLabel(rows[0])).toBe("09:38–15:00");
    expect(timeWindowLabel({ from: "9:48", to: "9:48" })).toBe("09:48–09:48");
    expect(timeWindowLabel({ from: "13:30", to: "" })).toBe("13:30–15:00");
  });

  it("可添加多个开仓时间段，任一时段内均可开仓", () => {
    const bars: PricePoint[] = [
      { time: "12/15 09:35", price: "10" },
      { time: "12/15 09:40", price: "9.9" },
      { time: "12/15 10:15", price: "9.8" },
      { time: "12/15 13:35", price: "9.7" },
      { time: "12/15 14:00", price: "9.6" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: changeRules,
        entryWindows: "09:38~10:00;13:30~-",
        movePercent: "50",
        maxHoldBars: 1,
      }),
      bars,
    );
    expect(r.diagnostics[0].blocked).toBe("不在开仓时间段");
    expect(r.diagnostics[0].detail).toContain("开仓时段 09:38–10:00,13:30–15:00 ✗");
    expect(r.diagnostics[1].action).toBe("正T买入");
    expect(r.diagnostics[2].closed).toBe("时间止损");
    expect(r.diagnostics[3].action).toBe("正T买入");
    expect(r.notes.some((n) => n.includes("09:38–10:00、13:30–15:00"))).toBe(true);
  });

  it("平仓时间默认不添加；添加后到点按收盘价强平", () => {
    const bars: PricePoint[] = [
      { time: "12/15 09:35", price: "10" },
      { time: "12/15 09:45", price: "9.9" },
      { time: "12/15 10:00", price: "9.88" },
      { time: "12/15 10:15", price: "9.87" },
      { time: "12/15 15:00", price: "9.86" },
    ];
    const base = cfg({ direction: "forward", rules: changeRules, movePercent: "50" });
    const without = runAutoT(base, bars);
    expect(without.notes.some((n) => n.includes("平仓时间段"))).toBe(false);
    expect(without.cycles[0].closeReason).toBe("收盘平仓");

    const withExit = runAutoT({ ...base, exitWindows: "10:15~10:30" }, bars);
    expect(withExit.cycles[0].closeTime).toBe("12/15 10:15");
    expect(withExit.cycles[0].closePrice).toBe("9.87");
    expect(withExit.cycles[0].closeReason).toBe("到达平仓时间");
  });

  it("盈利回落：盘中出现盈利价后连续 X 根未达浮度即平仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8" },
      { time: "T2", price: "9.81", high: "9.85", low: "9.78" },
      { time: "T3", price: "9.82", high: "9.86", low: "9.79" },
      { time: "T4", price: "9.83", high: "9.87", low: "9.80" },
      { time: "T5", price: "9.84", high: "9.88", low: "9.80" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        deviation: "0.5",
        movePercent: "2",
        stagnation: { enabled: true, startBar: 1, bars: 3 },
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0]).toMatchObject({
      closeTime: "T4",
      closePrice: "9.83",
      closeReason: "盈利回落平仓（连续3根未达浮度）",
    });
    expect(r.diagnostics[4].exitDetail).toContain("盈利回落 3/3");
    expect(r.notes.some((n) => n.includes("盈利回落平仓"))).toBe(true);
  });

  it("未出现盈利价或起始根数未到时不触发盈利回落", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8" },
      { time: "T2", price: "9.78", high: "9.79", low: "9.75" },
      { time: "T3", price: "9.77", high: "9.78", low: "9.74" },
      { time: "T4", price: "9.76", high: "9.77", low: "9.73" },
      { time: "T5", price: "9.75", high: "9.76", low: "9.72" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        deviation: "0.5",
        movePercent: "50",
        stagnation: { enabled: true, startBar: 1, bars: 3 },
      }),
      bars,
    );
    expect(r.cycles[0].closeReason).toBe("收盘平仓");
    expect(r.diagnostics[3].exitDetail).toContain("未出现盈利价");
  });

  it("时间段格式与盈利回落参数会被校验", () => {
    expect(() => runAutoT(cfg({ entryWindows: "bad~10:00" }), points(["10", "11"])))
      .toThrow(/开仓时间段/);
    expect(() => runAutoT(cfg({ exitWindows: "14:00~13:00" }), points(["10", "11"])))
      .toThrow(/起始时间不能晚于结束时间/);
    expect(() => runAutoT(cfg({ stagnation: { enabled: true, startBar: 0, bars: 3 } }), points(["10", "11"])))
      .toThrow(/起始根数/);
  });
});

describe("多日日内独立回测", () => {
  const changeOnly = { change: true, changeThreshold: "2.5", volume: false, volumeMultiple: "0", deviation: false };
  const volumeOnly = { change: false, changeThreshold: "0", volume: true, volumeMultiple: "3", deviation: false };
  // 两个交易日各3根，sessionEnds 为第一日末根的全局索引。
  const twoDays = points(["10", "9.7", "9.8", "9.5", "9.6", "9.65"]);
  const cfg2 = (over: Partial<AutoTConfig> = {}) =>
    cfg({ direction: "forward", rules: changeOnly, movePercent: "50", sessionEnds: [2], ...over });

  it("每日末根按收盘价强制平仓，隔夜不持仓", () => {
    const r = runAutoT(cfg2(), twoDays);
    expect(r.summary.sessions).toBe(2);
    expect(r.sessionEnds).toEqual([2]);
    expect(r.cycles).toHaveLength(2);
    expect(r.cycles[0]).toMatchObject({ openTime: "T1", closeTime: "T2", closePrice: "9.8", closeReason: "当日收盘平仓" });
    expect(r.cycles[1]).toMatchObject({ openTime: "T3", closePrice: "9.65", closeReason: "当日收盘平仓" });
    expect(r.cycles[0].index).toBe(1);
    expect(r.cycles[1].index).toBe(2);
    expect(r.summary.floatingNet).toBe("0.00");
    expect(r.equity.at(-1)?.openLegValue).toBe("0.00");
  });

  it("不会在当日最后一根K线开新仓", () => {
    const r = runAutoT(cfg2(), twoDays);
    for (const t of r.trades.filter((t) => t.side === "buy")) {
      expect([0, 1, 3, 4]).toContain(t.index);
    }
  });

  it("T+1 做T池在次日恢复，不会因前一日耗尽而停做", () => {
    const r = runAutoT(
      cfg2({ baseQuantity: "1000", tradableQuantity: "100", quantity: "100" }),
      twoDays,
    );
    expect(r.cycles).toHaveLength(2);
    expect(r.summary.finalAvailable).toBe("0");
  });

  it("首根涨跌幅以昨日收盘为基准，成交量倍数按每日重置后的增量", () => {
    const bars: PricePoint[] = [
      { time: "12/13 14:45", price: "10", volume: "100" },
      { time: "12/13 14:50", price: "9.9", volume: "150" },
      { time: "12/13 15:00", price: "9.8", volume: "200" },
      { time: "12/14 09:45", price: "9.7", volume: "300" },
      { time: "12/14 10:00", price: "9.6", volume: "400" },
      { time: "12/14 10:15", price: "9.5", volume: "500" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward", rules: volumeOnly, movePercent: "0", maxCycles: 1,
        sessionEnds: [2],
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.trades[0].reason).toContain("量6.00倍");
    expect(r.cycles[0].openTime).toBe("12/14 09:45");
  });

  it("多日累计净利等于各笔配对之和，且结果带上交易日分隔", () => {
    const r = runAutoT(cfg2(), twoDays);
    const sum = r.cycles.reduce((s, c) => s.plus(c.net), new Decimal(0));
    expect(r.summary.totalNet).toBe(sum.toFixed(2));
    expect(r.notes.some((n) => n.includes("多日日内回测"))).toBe(true);
  });

  it("当日未收盘时不强制平仓，未平仓腿按最新价计入浮动", () => {
    const running = runAutoT(cfg2({ lastSessionOpen: true }), twoDays);
    const closed = runAutoT(cfg2(), twoDays);
    expect(closed.cycles).toHaveLength(2);
    expect(closed.summary.floatingNet).toBe("0.00");
    expect(running.cycles).toHaveLength(1);
    expect(running.cycles[0].closeReason).toBe("当日收盘平仓");
    expect(new Decimal(running.summary.floatingNet).gt(0)).toBe(true);
    expect(running.summary.cumulativeWithFloating).toBe(
      new Decimal(running.summary.totalNet).plus(running.summary.floatingNet).toFixed(2),
    );
    expect(running.diagnostics[5].closed).toBeNull();
    expect(running.diagnostics[5].blocked).toBe("已有未平仓腿");
    expect(running.notes.some((n) => n.includes("尚未收盘"))).toBe(true);
  });

  it("逐根返回规则判定，命中根标注开仓动作与昨收/昨日末根基准", () => {
    const bars: PricePoint[] = [
      { time: "12/13 14:50", price: "10", volume: "100" },
      { time: "12/13 15:00", price: "10", volume: "180" },
      { time: "12/14 09:45", price: "9.7", volume: "400" },
      { time: "12/14 10:00", price: "9.8", volume: "450" },
    ];
    const r = runAutoT(
      cfg({
        direction: "both",
        rules: { change: true, changeThreshold: "2", volume: true, volumeMultiple: "2", deviation: false },
        movePercent: "50",
        sessionEnds: [1],
      }),
      bars,
    );
    expect(r.diagnostics).toHaveLength(bars.length);
    const hit = r.diagnostics[2];
    expect(hit.action).toBe("正T买入");
    expect(hit.changePct).toBe("-3.00");
    expect(hit.changeBase).toBe("昨收");
    expect(hit.volumeBase).toBe("昨日末根");
    expect(hit.detail).toContain("✓");
    expect(r.diagnostics[1].blocked).toBe("当日末根禁止开仓");
    expect(r.diagnostics[3].closed).toBe("当日收盘平仓");
  });
});

describe("规则组合、逆向止损与尾盘禁开", () => {
  const changeOrVolume = {
    change: true,
    changeThreshold: "2",
    volume: true,
    volumeMultiple: "2",
    deviation: false,
  };

  it("组合为或时任一规则满足即可开仓，且仍要求量比单独触发的价格方向", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "9.9", volume: "400" },
      { time: "T2", price: "9.9", volume: "400" },
    ];
    const config = (logic: "and" | "or") =>
      cfg({
        direction: "forward",
        rules: { ...changeOrVolume, logic },
        movePercent: "50",
        maxCycles: 1,
      });
    const or = runAutoT(config("or"), bars);
    expect(or.trades.filter((t) => t.side === "buy")).toHaveLength(1);
    expect(or.trades[0].reason).toContain("量3.00倍");
    expect(or.trades[0].reason).not.toContain("跌幅");

    const and = runAutoT(config("and"), bars);
    expect(and.trades).toHaveLength(0);
    expect(and.diagnostics[1].detail).toContain("组合 且");
  });

  it("自定义规则组：组内且/或可不同，任一组命中即可开仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "9.8", volume: "100" },
      { time: "T2", price: "9.8", volume: "100" },
    ];
    const rules = {
      ...changeOrVolume,
      deviation: true,
      groups: [
        { logic: "and" as const, change: true, volume: true, deviation: false },
        { logic: "or" as const, change: true, volume: false, deviation: true },
      ],
    };
    const grouped = runAutoT(
      cfg({ direction: "forward", rules, movePercent: "50", maxCycles: 1 }),
      bars,
    );
    expect(grouped.trades.filter((t) => t.side === "buy")).toHaveLength(1);
    expect(grouped.trades[0].reason).toContain("组[涨跌幅或均价线偏离]");
    expect(grouped.trades[0].reason).toContain("低于均价线");
    expect(grouped.diagnostics[1].detail).toContain("规则组");

    // 同样的数据下，单一「且」组合要求涨跌幅与量倍数同时成立，不会开仓。
    const single = runAutoT(
      cfg({
        direction: "forward",
        rules: { ...changeOrVolume, deviation: false, logic: "and" },
        movePercent: "50",
        maxCycles: 1,
      }),
      bars,
    );
    expect(single.trades).toHaveLength(0);
  });

  it("规则组内被全局关闭的信号不参与判断，所有组无可用规则时不开仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10", volume: "100" },
      { time: "T1", price: "9.8", volume: "400" },
      { time: "T2", price: "9.8", volume: "100" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: {
          ...changeOrVolume,
          deviation: false,
          groups: [{ logic: "and", change: false, volume: false, deviation: true }],
        },
        movePercent: "50",
        maxCycles: 1,
      }),
      bars,
    );
    expect(r.trades).toHaveLength(0);
    expect(r.diagnostics[1].detail).toContain("规则组无可用规则");
  });

  it("开仓全局规则未满足时，组合规则命中也不开仓", () => {
    const bars: PricePoint[] = [
      { time: "2026/12/28 09:30", price: "10", volume: "100" },
      { time: "2026/12/28 09:34", price: "9.8", volume: "100" },
      { time: "2026/12/28 09:40", price: "9.6", volume: "100" },
      { time: "2026/12/28 09:45", price: "9.6", volume: "100" },
    ];
    const groups = [{ logic: "and" as const, rules: [{ kind: "change" as const, threshold: "1.5" }] }];
    const blocked = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        maxCycles: 1,
        rules: { change: false, changeThreshold: "0", volume: false, volumeMultiple: "0", deviation: false, groups },
        globalEntry: {
          logic: "and",
          type: "entry",
          name: "全局开仓",
          rules: [{ kind: "time", windows: "09:38~09:45" }],
        },
      }),
      bars,
    );
    expect(blocked.trades.filter((trade) => trade.side === "buy")).toHaveLength(1);
    expect(blocked.trades[0].time).toBe("2026/12/28 09:40");
    expect(blocked.diagnostics[1].action).toBe("");

    const opened = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        maxCycles: 1,
        rules: { change: false, changeThreshold: "0", volume: false, volumeMultiple: "0", deviation: false, groups },
      }),
      bars,
    );
    expect(opened.trades[0].time).toBe("2026/12/28 09:34");
  });

  it("平仓全局规则命中即平仓，不依赖平仓组合", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.8", high: "9.85", low: "9.75" },
      { time: "T2", price: "9.7", high: "9.72", low: "9.68" },
      { time: "T3", price: "9.6", high: "9.65", low: "9.55" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        maxCycles: 1,
        exitComposite: true,
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: false,
          groups: [{ logic: "and", rules: [{ kind: "change", threshold: "1.5" }] }],
        },
        globalExit: {
          logic: "or",
          type: "exit",
          name: "全局平仓",
          rules: [{ kind: "stop", threshold: "1", cooldownBars: 0 }],
        },
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toContain("全局平仓");
    expect(r.cycles[0].closeReason).toContain("逆向止损");
  });

  it("独立规则各自带参数，开仓时间可作为组内规则参与判断", () => {
    const bars: PricePoint[] = [
      { time: "09/15 09:30", price: "10", volume: "100" },
      { time: "09/15 09:45", price: "9.8", volume: "400" },
      { time: "09/15 10:00", price: "9.8", volume: "400" },
      { time: "09/15 14:00", price: "9.7", volume: "400" },
    ];
    const groups = [
      {
        logic: "and" as const,
        rules: [
          { kind: "change" as const, threshold: "1.5" },
          { kind: "volume" as const, threshold: "3" },
          { kind: "time" as const, windows: "09:38~10:00" },
        ],
      },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: { ...changeOrVolume, deviation: false, groups },
        movePercent: "50",
        maxCycles: 2,
      }),
      bars,
    );
    expect(r.trades.filter((t) => t.side === "buy")).toHaveLength(1);
    expect(r.trades[0].reason).toContain("组[涨跌幅 1.5且量倍数 3且开仓时间]");
    expect(r.diagnostics[1].detail).toContain("时间09:38–10:00✓");
    expect(r.diagnostics[3].detail).toContain("时间09:38–10:00✗");
    expect(r.notes.some((n) => n.includes("多规则组合"))).toBe(true);

    const noTime = runAutoT(
      cfg({
        direction: "forward",
        rules: {
          ...changeOrVolume,
          deviation: false,
          groups: [{ logic: "and", rules: [{ kind: "change", threshold: "1.5" }] }],
        },
        movePercent: "50",
        maxCycles: 2,
      }),
      bars,
    );
    expect(noTime.trades.filter((t) => t.side === "buy")).toHaveLength(1);
  });

  it("逆向止损按盘中最低价成交，并优先于盈利触价", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.9" },
      { time: "T2", price: "9.92", high: "9.95", low: "9.90" },
      { time: "T3", price: "9.95", high: "10", low: "9.78" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: {
          change: false,
          changeThreshold: "0",
          volume: false,
          volumeMultiple: "0",
          deviation: true,
          stop: true,
          stopPercent: "1",
        },
        deviation: "0.5",
        movePercent: "2",
        maxCycles: 1,
      }),
      bars,
    );
    expect(r.trades.filter((t) => t.side === "buy")).toHaveLength(1);
    expect(r.diagnostics[2].closed).toBeNull();
    expect(r.diagnostics[3].exitDetail).toContain("止损最低");
    expect(r.diagnostics[3].closed).toBe("达到逆向止损");
    expect(r.cycles[0].closePrice).toBe("9.80");
    expect(new Decimal(r.cycles[0].net).lt(0)).toBe(true);
    expect(r.notes.some((n) => n.includes("逆向止损"))).toBe(true);
  });

  it("逆向止损冷却根数未满时不触发平仓", () => {
    const bars: PricePoint[] = [
      { time: "T0", price: "10" },
      { time: "T1", price: "9.7" },
      { time: "T2", price: "9.68", low: "9.55" },
      { time: "T3", price: "9.6", low: "9.55" },
    ];
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        forceCloseAtEnd: false,
        rules: {
          change: true,
          changeThreshold: "2",
          volume: false,
          volumeMultiple: "0",
          deviation: false,
          logic: "and",
        },
        maxCycles: 1,
        exitComposite: true,
        exitGroups: [
          {
            logic: "or",
            rules: [{ kind: "stop", threshold: "1", cooldownBars: 2 }],
          },
        ],
      }),
      bars,
    );
    expect(r.trades.some((t) => t.side === "buy")).toBe(true);
    expect(r.diagnostics[2].closed).toBeNull();
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toContain("达到逆向止损");
    expect(r.cycles[0].closeTime).toBe("T3");
  });

  it("尾盘禁开只挡住每个交易日最后N根，下一日首段仍可开仓", () => {
    const bars = [
      "10", "10", "9.7", "10", "10",
      "10", "9.7", "10", "10", "10",
    ].map((price, i) => ({ time: `T${i}`, price }));
    const r = runAutoT(
      cfg({
        direction: "forward",
        rules: { ...changeOrVolume, volume: false, lateBars: 3 },
        movePercent: "50",
        maxCycles: 1,
        sessionEnds: [4],
      }),
      bars,
    );
    expect(r.diagnostics[2].blocked).toBe("临近收盘（最后3根）禁止开仓");
    expect(r.diagnostics[6].action).toBe("正T买入");
    expect(r.trades.filter((t) => t.side === "buy")).toHaveLength(1);
    expect(r.notes.some((n) => n.includes("尾盘禁开"))).toBe(true);
  });
});

describe("平仓规则组（独立规则参数）", () => {
  const entry = {
    change: false,
    changeThreshold: "0",
    volume: false,
    volumeMultiple: "0",
    deviation: true,
  };
  const bars: PricePoint[] = [
    { time: "09/15 09:30", price: "10" },
    { time: "09/15 09:45", price: "9.9" },
    { time: "09/15 10:00", price: "9.95", high: "10.20", low: "9.88" },
    { time: "09/15 10:15", price: "9.95", high: "10.20", low: "9.88" },
    { time: "09/15 10:30", price: "9.95" },
  ];
  const withRules = (over: Partial<AutoTConfig> = {}) =>
    cfg({ direction: "forward", rules: entry, deviation: "0.5", maxCycles: 1, ...over });

  it("没有更小周期时，开仓当根止盈也不平仓，止损仍留到后续K线", () => {
    const r = runAutoT(
      withRules({
        exitComposite: true,
        exitGroups: [
          {
            logic: "or",
            rules: [
              { kind: "move", threshold: "1.5" },
              { kind: "stop", threshold: "1" },
            ],
          },
        ],
      }),
      [
        { time: "09/15 09:30", price: "10" },
        { time: "09/15 09:45", price: "9.9", high: "10.20", low: "9.70", open: "9.85" },
        { time: "09/15 10:00", price: "9.95", high: "10.00", low: "9.90" },
      ],
    );
    expect(r.diagnostics[1].action).toBe("正T买入");
    expect(r.diagnostics[1].closed).toBeNull();
    expect(r.cycles[0]?.closeTime).not.toBe("09/15 09:45");
    expect(r.cycles[0]?.closeReason ?? "").not.toContain("止损");
  });

  it("更小周期在开仓之后确认止盈时，同根触及止损也不改为止损", () => {
    const r = runAutoT(
      withRules({
        exitComposite: true,
        pathSeries: [
          { time: "09/15 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
          { time: "09/15 09:40", price: "9.80", high: "9.86", low: "9.70", open: "9.85" },
          { time: "09/15 09:45", price: "10.10", high: "10.20", low: "9.90", open: "9.90" },
        ],
        exitGroups: [
          {
            logic: "or",
            rules: [
              { kind: "move", threshold: "1.5" },
              { kind: "stop", threshold: "1" },
            ],
          },
        ],
      }),
      [
        { time: "09/15 09:30", price: "10" },
        { time: "09/15 09:45", price: "9.9", high: "10.20", low: "9.70", open: "9.85" },
        { time: "09/15 10:00", price: "9.95", high: "10.00", low: "9.90" },
      ],
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].openTime).toBe("09/15 09:40");
    expect(r.cycles[0].closeTime).toBe("09/15 09:45");
    expect(r.cycles[0].closeReason).toContain("达到涨跌幅度");
    expect(r.cycles[0].closeReason).not.toContain("止损");
    expect(r.diagnostics[1].closed).toContain("达到涨跌幅度");
  });

  it("盈利规则按开仓价起算的扣费净盈亏平仓，价格浮度够了也不提前平", () => {
    const openPrice = "9.85";
    const priceTarget = positionExitPrice(openPrice, "1.5", "forward", "stock");
    const profitTarget = positionProfitPrice(openPrice, "1.5", "forward", "stock", "100", fees);
    expect(profitTarget).toBeTruthy();
    expect(Number(profitTarget)).toBeGreaterThan(Number(priceTarget));
    const r = runAutoT(
      withRules({
        quantity: "100",
        rules: { change: true, changeThreshold: "1.5", volume: false, volumeMultiple: "0", deviation: false },
        exitGroups: [{ logic: "or", rules: [{ kind: "profit", threshold: "1.5" }] }],
      }),
      [
        { time: "09/15 09:30", price: "10", high: "10.00", low: "10.00", open: "10.00" },
        { time: "09/15 09:45", price: "9.90", high: "9.95", low: "9.80", open: "9.97" },
        { time: "09/15 10:00", price: "9.95", high: priceTarget, low: "9.90", open: "9.90" },
        { time: "09/15 10:15", price: profitTarget!, high: profitTarget!, low: "9.95", open: "9.95" },
      ],
    );
    expect(r.trades[0]).toMatchObject({ side: "buy", price: openPrice });
    expect(r.diagnostics[2].closed).toBeNull();
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeTime).toBe("09/15 10:15");
    expect(r.cycles[0].closePrice).toBe(profitTarget);
    expect(r.cycles[0].closeReason).toContain("盈利");
    expect(r.diagnostics[3].exitDetail).toContain("盈利");
  });

  it("开仓组合不能只放盈利规则", () => {
    expect(() =>
      runAutoT(
        withRules({
          rules: {
            ...entry,
            groups: [{ logic: "or", type: "entry", rules: [{ kind: "profit", threshold: "1.5" }] }],
          },
        }),
        bars,
      ),
    ).toThrow("规则组1至少要有一条适用于开仓的规则");
  });

  it("组内「或」任一条命中即按该组规则平仓，盘中触价按目标价成交", () => {
    const r = runAutoT(
      withRules({
        exitGroups: [
          {
            logic: "or",
            rules: [
              { kind: "move", threshold: "1.5" },
              { kind: "stop", threshold: "1" },
            ],
          },
        ],
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toContain("组1[达到涨跌幅度]");
    expect(r.cycles[0].closePrice).toBe("10.05");
    expect(r.diagnostics[2].exitDetail).toContain("平仓规则组");
    expect(r.notes.some((n) => n.includes("平仓规则组"))).toBe(true);
  });

  it("组内「且」必须全部满足，未满足时不会被其他旧平仓条件抢先平仓", () => {
    const r = runAutoT(
      withRules({
        exitWindows: "09:45~-",
        stagnation: { enabled: true, startBar: 1, bars: 1 },
        maxHoldBars: 1,
        exitGroups: [
          {
            logic: "and",
            rules: [
              { kind: "move", threshold: "1.5" },
              { kind: "exitTime", windows: "10:15~10:45" },
            ],
          },
        ],
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toContain("组1[达到涨跌幅度且到达平仓时间]");
    expect(r.cycles[0].closeTime).toBe("09/15 10:15");
    expect(r.diagnostics[2].exitDetail).toContain("到达平仓时间✗");
  });

  it("组间为「或」：第二组命中也能平仓，并标注命中组", () => {
    const r = runAutoT(
      withRules({
        exitGroups: [
          { logic: "or", rules: [{ kind: "hold", bars: 8 }] },
          { logic: "or", rules: [{ kind: "move", threshold: "1.5" }] },
        ],
      }),
      bars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toContain("组2[达到涨跌幅度]");
  });

  it("逆向止损规则组内优先按不利目标价成交", () => {
    const r = runAutoT(
      withRules({
        exitGroups: [
          {
            logic: "or",
            rules: [
              { kind: "move", threshold: "5" },
              { kind: "stop", threshold: "0.2", cooldownBars: 1 },
            ],
          },
        ],
      }),
      [
        { time: "09/15 09:30", price: "10" },
        { time: "09/15 09:45", price: "9.9" },
        { time: "09/15 10:00", price: "9.95", high: "10.20", low: "9.88" },
      ],
    );
    expect(r.cycles[0].closeReason).toContain("达到逆向止损");
    expect(r.cycles[0].closePrice).toBe("9.88");
  });

  it("盈利回落作为独立规则自带起始根数与连续根数", () => {
    const r = runAutoT(
      withRules({
        exitGroups: [
          {
            logic: "or",
            rules: [{ kind: "stagnation", startBar: 1, bars: 2 }],
          },
        ],
      }),
      [
        { time: "09/15 09:30", price: "10" },
        { time: "09/15 09:45", price: "9.9" },
        { time: "09/15 10:00", price: "9.90", high: "9.95", low: "9.89" },
        { time: "09/15 10:15", price: "9.90", high: "9.95", low: "9.89" },
      ],
    );
    expect(r.cycles[0].closeReason).toContain("组1[盈利回落平仓]");
    expect(r.cycles[0].closeTime).toBe("09/15 10:15");
    expect(r.diagnostics[3].exitDetail).toContain("盈利回落平仓✓");
  });

  it("规则组参数无效时给出明确校验错误", () => {
    expect(() =>
      runAutoT(
        withRules({
          exitGroups: [{ logic: "or", rules: [{ kind: "stop", threshold: "0" }] }],
        }),
        bars,
      ),
    ).toThrow("止损浮度须大于 0");
    expect(() =>
      runAutoT(
        withRules({
          exitGroups: [{ logic: "and", rules: [{ kind: "hold", bars: 0 }] }],
        }),
        bars,
      ),
    ).toThrow("根数须为不小于1的整数");
  });
});

describe("规则组诊断的方向说明", () => {
  const groupRules = {
    change: true,
    changeThreshold: "1.2",
    volume: true,
    volumeMultiple: "2.4",
    deviation: false,
    groups: [
      {
        logic: "and" as const,
        rules: [
          { kind: "change" as const, threshold: "1.2" },
          { kind: "volume" as const, threshold: "2.4" },
          { kind: "time" as const, windows: "09:38~-" },
        ],
      },
    ],
  };
  // 09:45 上涨 2.06%、量比 2.48、时间 09:38–15:00：数值条件全部满足。
  const bars: PricePoint[] = [
    { time: "09/15 09:30", price: "10", volume: "100" },
    { time: "09/15 09:45", price: "10.21", volume: "348" },
    { time: "09/15 10:00", price: "10.21", volume: "500" },
  ];

  it("日志的涨跌✓只是数值判定；仅正T时上涨不符合方向要求，明确给出未开仓原因", () => {
    const r = runAutoT(
      cfg({ direction: "forward", rules: groupRules, movePercent: "50" }),
      bars,
    );
    expect(r.trades).toHaveLength(0);
    const detail = r.diagnostics[1].detail;
    expect(detail).toContain("涨跌最高+2.10%/最低+2.10%/1.2%✓");
    expect(detail).toContain("时间09:38–15:00✓");
    expect(detail).toContain("方向[仅正T] 正T✗");
    expect(detail).toContain("正T需当根下跌、反T需当根上涨");
    expect(r.diagnostics[1].blocked).toBe("涨跌方向与做T方向不符（正T需跌/反T需涨）");
  });

  it("同一根上涨K线在双向模式下由反T腿命中，诊断同步显示反T✓", () => {
    const r = runAutoT(
      cfg({ direction: "both", rules: groupRules, movePercent: "50" }),
      bars,
    );
    expect(r.trades[0].side).toBe("sell");
    expect(r.diagnostics[1].detail).toContain("方向[双向] 正T✗/反T✓");
  });
});

describe("独立规则组（旧开关全部关闭）", () => {
  // 界面上的规则组模式：change/volume/deviation 旧开关均为 false，
  // 信号完全由 groups 提供；这里保证不会被旧开关的空检查提前拦截。
  const groupRules = {
    change: false,
    changeThreshold: "1.2",
    volume: false,
    volumeMultiple: "2",
    deviation: false,
    logic: "and" as const,
    groups: [
      {
        logic: "and" as const,
        rules: [
          { kind: "change" as const, threshold: "2" },
          { kind: "volume" as const, threshold: "2" },
          { kind: "time" as const, windows: "09:38~-" },
        ],
      },
    ],
    stop: false,
    stopPercent: "1",
    lateBars: 0,
    time: false,
  };
  // 09:45 收盘 4.75：相对昨收 4.85 下跌 2.06%，量比 248/100 = 2.48 倍。
  const bars: PricePoint[] = [
    { time: "09/15 09:30", price: "4.85", volume: "100" },
    { time: "09/15 09:45", price: "4.75", volume: "348" },
    { time: "09/15 10:00", price: "4.75", volume: "400" },
  ];

  it("旧开关全关时规则组仍能触发正T买入", () => {
    const r = runAutoT(
      cfg({ direction: "forward", rules: groupRules, movePercent: "50" }),
      bars,
    );
    expect(r.trades.filter((t) => t.side === "buy")).toHaveLength(1);
    expect(r.trades[0].side).toBe("buy");
    expect(r.trades[0].time).toBe("09/15 09:45");
    expect(r.trades[0].reason).toContain("组[涨跌幅 2且量倍数 2且开仓时间]");
    expect(r.diagnostics[1].detail).toContain("方向[仅正T] 正T✓");
    expect(r.diagnostics[1].blocked).toBeNull();
  });

  it("双向模式下同一根下跌K线只由正T腿开仓，诊断不再误报方向不符", () => {
    const r = runAutoT(
      cfg({ direction: "both", rules: groupRules, movePercent: "50" }),
      bars,
    );
    expect(r.trades[0].side).toBe("buy");
    expect(r.diagnostics[1].detail).toContain("方向[双向] 正T✓/反T✗");
  });
});

describe("连续涨跌开仓规则", () => {
  const streakRules = (threshold = "5", bars = 3) => ({
    change: false,
    changeThreshold: "2",
    volume: false,
    volumeMultiple: "2",
    deviation: false,
    logic: "and" as const,
    groups: [
      {
        logic: "and" as const,
        rules: [{ kind: "streak" as const, threshold, bars }],
      },
    ],
    stop: false,
    stopPercent: "1",
    lateBars: 0,
    time: false,
  });
  // 3 根连续上涨（+2.00%、+1.96%、+1.15%），累计 +5.20%。
  const rising = points(["10.00", "10.20", "10.40", "10.52", "10.52"]);
  // 3 根连续下跌，累计 -5.20%。
  const falling = points(["10.00", "9.80", "9.60", "9.48", "9.48"]);
  const streakCfg = (over: Partial<AutoTConfig> = {}) =>
    cfg({ rules: streakRules(), movePercent: "50", forceCloseAtEnd: true, ...over });

  it("连续上涨达到幅度时触发反T卖出，正T不触发", () => {
    const r = runAutoT(streakCfg({ direction: "reverse" }), rising);
    expect(r.trades[0].side).toBe("sell");
    expect(r.trades[0].price).toBe("10.52");
    expect(r.trades[0].reason).toContain("连涨3根");
    expect(r.diagnostics[3].detail).toContain("连续涨5.20%/5%/3根·当前周期✓");
    expect(runAutoT(streakCfg({ direction: "forward" }), rising).trades).toHaveLength(0);
  });

  it("连续下跌达到幅度时触发正T买入，反T不触发", () => {
    const r = runAutoT(streakCfg({ direction: "forward" }), falling);
    expect(r.trades[0].side).toBe("buy");
    expect(r.trades[0].price).toBe("9.48");
    expect(r.trades[0].reason).toContain("连跌3根");
    expect(runAutoT(streakCfg({ direction: "reverse" }), falling).trades).toHaveLength(0);
  });

  it("双向模式下按连涨/连跌各自选择反T/正T", () => {
    expect(runAutoT(streakCfg({ direction: "both" }), rising).trades[0].side).toBe("sell");
    expect(runAutoT(streakCfg({ direction: "both" }), falling).trades[0].side).toBe("buy");
  });

  it("累计幅度未达阈值或连续根数不足时不开仓", () => {
    expect(
      runAutoT(streakCfg({ rules: streakRules("6") }), rising).trades,
    ).toHaveLength(0);
    expect(
      runAutoT(streakCfg({ rules: streakRules("5", 4) }), rising).trades,
    ).toHaveLength(0);
  });

  it("连续根数不允许跨交易日，且参数越界时给出明确错误", () => {
    const crossDay = points([
      "10.00", "10.20", "10.40", "10.60", "10.80", "11.00", "11.20",
    ]);
    expect(
      runAutoT(streakCfg({ direction: "reverse", sessionEnds: [2] }), crossDay).trades,
    ).toHaveLength(0);
    expect(() => runAutoT(streakCfg({ rules: streakRules("5", 0) }), rising)).toThrow(
      "连续根数须为 1 至 16 的整数",
    );
    expect(() => runAutoT(streakCfg({ rules: streakRules("60") }), rising)).toThrow(
      "涨跌幅须在 0 至 50 之间",
    );
  });

  it("说明与诊断中标注连续涨跌规则的方向语义", () => {
    const r = runAutoT(streakCfg({ direction: "reverse" }), rising);
    expect(r.notes.some((n) => n.includes("连续涨跌规则"))).toBe(true);
    expect(r.notes.some((n) => n.includes("连续涨跌 5%/3根"))).toBe(true);
    expect(r.diagnostics[3].detail).toContain("方向[仅反T] 反T✓");
  });

  it("第三根盘中最高价已延续连涨且幅度达标时触发，收盘回落不影响", () => {
    const bars: PricePoint[] = [
      { time: "11/19", price: "4.49", high: "4.69", low: "4.44", volume: "146418", barVolume: "146418" },
      { time: "11/20", price: "4.56", high: "4.68", low: "4.33", volume: "190150", barVolume: "190150" },
      { time: "11/23", price: "4.83", high: "4.84", low: "4.48", volume: "215659", barVolume: "215659" },
      { time: "11/24", price: "4.79", high: "4.97", low: "4.71", open: "4.78", volume: "222179", barVolume: "222179" },
      { time: "11/25", price: "4.67", high: "4.88", low: "4.64", volume: "191553", barVolume: "191553" },
    ];
    const r = runAutoT(
      streakCfg({
        direction: "reverse",
        rules: streakRules("5", 3),
        exitComposite: true,
        exitGroups: [{ logic: "or", rules: [{ kind: "move", threshold: "50" }] }],
      }),
      bars,
    );
    expect(r.trades[0]?.time).toBe("11/24");
    expect(r.trades[0]?.side).toBe("sell");
    expect(r.trades[0]?.reason).toContain("连涨3根");
    expect(r.diagnostics[3].detail).toContain("连续涨");
    expect(r.diagnostics[3].detail).toContain("/5%/3根");
  });

  it("日线成交量按当日量比较，跨年重复的MM/DD仍对齐到当前这根", () => {
    const bars: PricePoint[] = [
      { time: "11/26", price: "5.20", high: "5.22", low: "5.10", volume: "1000", barVolume: "1000" },
      { time: "11/27", price: "5.00", high: "5.18", low: "4.98", volume: "1000", barVolume: "1000" },
      { time: "11/19", price: "4.49", high: "4.69", low: "4.44", volume: "146418", barVolume: "146418" },
      { time: "11/20", price: "4.56", high: "4.68", low: "4.33", volume: "190150", barVolume: "190150" },
      { time: "11/23", price: "4.83", high: "4.84", low: "4.48", volume: "215659", barVolume: "215659" },
      { time: "11/24", price: "4.79", high: "4.97", low: "4.71", open: "4.78", volume: "222179", barVolume: "222179" },
      { time: "11/25", price: "4.67", high: "4.88", low: "4.64", volume: "191553", barVolume: "191553" },
    ];
    const r = runAutoT(
      cfg({
        direction: "reverse",
        movePercent: "50",
        rules: {
          change: false,
          changeThreshold: "1.2",
          volume: false,
          volumeMultiple: "0.2",
          deviation: false,
          logic: "and",
          groups: [{
            logic: "and",
            rules: [
              { kind: "change", threshold: "1.2" },
              { kind: "volume", threshold: "0.2" },
              { kind: "streak", threshold: "5", bars: 3, period: "day" },
            ],
          }],
          stop: false,
          stopPercent: "1",
          lateBars: 0,
          time: false,
        },
        streakSeries: { day: bars },
        exitComposite: true,
        exitGroups: [{ logic: "or", rules: [{ kind: "move", threshold: "50" }] }],
      }),
      bars,
    );
    expect(r.diagnostics[5].time).toBe("11/24");
    expect(r.diagnostics[5].detail).toContain("量1.03/0.2倍✓");
    expect(r.diagnostics[5].detail).toContain("连续涨10.69%/5%/3根");
    expect(r.trades.some((t) => t.index === 5 && t.side === "sell")).toBe(true);
  });
});

describe("连续涨跌规则独立K线周期", () => {
  const main: PricePoint[] = [
    "09:35", "09:40", "09:45", "09:50", "09:55", "10:00", "10:05",
    "10:10", "10:15", "10:20", "10:25", "10:30", "10:35", "10:40",
  ].map((t) => ({ time: `12/15 ${t}`, price: "10.52" }));
  // 15分钟序列：09:45→10:00→10:15→10:30 连续 3 根上涨，累计 +5.20%。
  const aux: PricePoint[] = [
    { time: "12/15 09:45", price: "10.00" },
    { time: "12/15 10:00", price: "10.20" },
    { time: "12/15 10:15", price: "10.40" },
    { time: "12/15 10:30", price: "10.52" },
  ];
  const streakGroup = (period = "15", name?: string) => ({
    change: false, changeThreshold: "2", volume: false, volumeMultiple: "2",
    deviation: false, logic: "and" as const,
    groups: [{ logic: "and" as const, ...(name ? { name } : {}), rules: [
      { kind: "streak" as const, threshold: "5", bars: 3, period },
    ] }],
    stop: false, stopPercent: "1", lateBars: 0, time: false,
  });
  const cfgFor = (over: Partial<AutoTConfig> = {}) =>
    cfg({ direction: "reverse", rules: streakGroup(), movePercent: "50", ...over });

  it("按已收盘的指定周期K线对齐，10:30 才触发，不提前使用 10:30 未收盘的K线", () => {
    const r = runAutoT(cfgFor({ streakSeries: { "15": aux } }), main);
    expect(r.trades[0].time).toBe("12/15 10:30");
    expect(r.trades[0].side).toBe("sell");
    expect(r.trades[0].reason).toContain("连涨3根");
    expect(r.diagnostics[10].detail).toContain("连续涨");
    expect(r.diagnostics[10].detail).toContain("·15分钟");
    expect(r.trades.every((t) => Number(t.index) >= 11)).toBe(true);
  });

  it("指定周期序列缺失时不改用当前回测周期，并在说明中提示", () => {
    const r = runAutoT(cfgFor(), main);
    expect(r.trades).toHaveLength(0);
    expect(r.notes.some((n) => n.includes("没有对应K线序列"))).toBe(true);
    expect(r.notes.some((n) => n.includes("不改用当前回测周期"))).toBe(true);
    expect(r.diagnostics[10].detail).toContain("连续无%/5%/3根·15分钟");
  });

  it("回测用15分钟、连续涨跌用日线时，当天盘中最高价达标即把当天算作第三根", () => {
    const daily: PricePoint[] = [
      { time: "11/19", price: "4.49", high: "4.69", low: "4.44" },
      { time: "11/20", price: "4.56", high: "4.68", low: "4.33" },
      { time: "11/23", price: "4.83", high: "4.84", low: "4.48" },
      { time: "11/24", price: "4.79", high: "4.97", low: "4.71" },
    ];
    const mainBars: PricePoint[] = [
      { time: "11/23 14:45", price: "4.80", high: "4.84", low: "4.78", volume: "1000", barVolume: "400" },
      { time: "11/23 15:00", price: "4.83", high: "4.84", low: "4.79", volume: "1400", barVolume: "400" },
      { time: "11/24 09:45", price: "4.92", high: "4.97", low: "4.76", open: "4.78", volume: "800", barVolume: "800" },
      { time: "11/24 10:00", price: "4.88", high: "4.94", low: "4.86", open: "4.92", volume: "1100", barVolume: "300" },
      { time: "11/24 15:00", price: "4.79", high: "4.90", low: "4.71", open: "4.82", volume: "2000", barVolume: "200" },
      { time: "11/25 09:45", price: "4.70", high: "4.80", low: "4.64", volume: "500", barVolume: "500" },
    ];
    const r = runAutoT(
      cfg({
        direction: "reverse",
        movePercent: "50",
        sessionEnds: [1, 4],
        rules: {
          change: false,
          changeThreshold: "1.2",
          volume: false,
          volumeMultiple: "0.2",
          deviation: false,
          logic: "and",
          groups: [{
            logic: "and",
            rules: [
              { kind: "change", threshold: "1.2" },
              { kind: "volume", threshold: "0.2" },
              { kind: "streak", threshold: "5", bars: 3, period: "day" },
            ],
          }],
          stop: false,
          stopPercent: "1",
          lateBars: 0,
          time: false,
        },
        streakSeries: { day: daily },
        exitComposite: true,
        exitGroups: [{ logic: "or", rules: [{ kind: "move", threshold: "50" }] }],
      }),
      mainBars,
    );
    expect(r.diagnostics[2].detail).toContain("连续涨10.69%/5%/3根·日线✓");
    expect(r.trades[0]?.time).toBe("11/24 09:45");
    expect(r.trades[0]?.side).toBe("sell");
    expect(r.trades[0]?.reason).toContain("连涨3根10.69%");
  });

  it("组名可自定义，并用于开仓理由与说明", () => {
    const r = runAutoT(cfgFor({ streakSeries: { "15": aux }, rules: streakGroup("15", "放量拉升") }), main);
    expect(r.trades[0].reason).toContain("组[放量拉升]");
    expect(r.notes.some((n) => n.includes("组1「放量拉升」"))).toBe(true);
  });

  it("周期值无效时给出明确校验错误", () => {
    expect(() => runAutoT(cfgFor({ rules: streakGroup("abc") }), main)).toThrow("K线周期无效");
  });
});

describe("组合规则统一模型（开仓 / 平仓 / 两者都适用）", () => {
  const noLegacy = {
    change: false,
    changeThreshold: "0",
    volume: false,
    volumeMultiple: "0",
    deviation: false,
  };
  // 09:45 跌 2%（触发正T买入），10:00 涨 1.53%（相对 09:45 的收盘价），量增 3 倍。
  const forwardBars: PricePoint[] = [
    { time: "09/15 09:30", price: "10", volume: "100" },
    { time: "09/15 09:45", price: "9.8", volume: "200" },
    { time: "09/15 10:00", price: "9.95", volume: "500" },
  ];
  const entry = (over: Partial<AutoTRules> = {}): AutoTRules => ({
    ...noLegacy,
    groups: [{ logic: "or", rules: [{ kind: "change", threshold: "1.5" }] }],
    ...over,
  });
  const forwardCfg = (over: Partial<AutoTConfig> = {}) =>
    cfg({ direction: "forward", movePercent: "50", maxCycles: 1, rules: entry(), ...over });

  it("未勾选启用的组合规则不参与开仓和平仓", () => {
    const opened = runAutoT(forwardCfg(), forwardBars);
    expect(opened.trades.some((t) => t.side === "buy")).toBe(true);

    const skipped = runAutoT(
      forwardCfg({
        rules: entry({
          groups: [{ logic: "or", enabled: false, rules: [{ kind: "change", threshold: "1.5" }] }],
        }),
      }),
      forwardBars,
    );
    expect(skipped.trades).toHaveLength(0);
    expect(skipped.notes.some((n) => n.includes("多规则组合"))).toBe(false);

    const closed = runAutoT(
      forwardCfg({
        exitComposite: true,
        exitGroups: [{ logic: "or", rules: [{ kind: "change", threshold: "1" }] }],
      }),
      forwardBars,
    );
    expect(closed.cycles).toHaveLength(1);

    const exitOff = runAutoT(
      forwardCfg({
        exitComposite: true,
        forceCloseAtEnd: false,
        exitGroups: [{ logic: "or", enabled: false, rules: [{ kind: "change", threshold: "1" }] }],
      }),
      forwardBars,
    );
    expect(exitOff.cycles).toHaveLength(0);
    expect(exitOff.openPosition).not.toBeNull();
  });

  it("通用子规则（单K线涨跌幅）可作为平仓条件，按有利方向收盘平仓", () => {
    const r = runAutoT(
      forwardCfg({
        exitGroups: [{ logic: "or", rules: [{ kind: "change", threshold: "1" }] }],
      }),
      forwardBars,
    );
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toBe("组1[单K线涨跌幅]");
    expect(r.cycles[0].closePrice).toBe("9.95");
    expect(r.diagnostics[2].exitDetail).toContain("单K线涨跌幅✓");
    expect(r.notes.some((n) => n.includes("平仓规则组：组1：单K线涨跌幅 1%"))).toBe(true);
  });

  it("类型为「两者都适用」的组合同一子规则可同时用于开仓与平仓", () => {
    const r = runAutoT(
      forwardCfg({
        rules: entry({
          groups: [
            {
              logic: "and",
              name: "双向组合",
              type: "both",
              rules: [
                { kind: "change", threshold: "1.5" },
                { kind: "move", threshold: "1" },
              ],
            },
          ],
        }),
      }),
      forwardBars,
    );
    expect(r.trades[0].reason).toContain("组[双向组合]");
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toBe("组[双向组合][单K线涨跌幅且达到涨跌幅度]");
    expect(r.cycles[0].closePrice).toBe("9.95");
    expect(r.notes.some((n) => n.includes("多规则组合：组1「双向组合」"))).toBe(true);
    expect(r.notes.some((n) => n.includes("平仓规则组：组1「双向组合」"))).toBe(true);
  });

  it("「两者都适用」组合内可分别限定子规则类型：开仓用涨跌幅、平仓用放量", () => {
    const r = runAutoT(
      forwardCfg({
        rules: entry({
          groups: [
            {
              logic: "or",
              name: "双向组合",
              type: "both",
              rules: [
                { kind: "change", threshold: "1.5", type: "entry" },
                { kind: "volume", threshold: "2", type: "exit" },
              ],
            },
          ],
        }),
      }),
      forwardBars,
    );
    expect(r.trades[0].reason).toContain("组[双向组合]");
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeReason).toBe("组[双向组合][成交量放大倍数]");
    expect(r.diagnostics[2].exitDetail).toContain("成交量放大倍数✓");
    expect(r.diagnostics[2].exitDetail).not.toContain("单K线涨跌幅");
  });

  it("自定义子规则名称用于开仓理由、平仓理由、诊断与说明", () => {
    const r = runAutoT(
      forwardCfg({
        rules: entry({
          groups: [
            { logic: "or", rules: [{ kind: "change", threshold: "1.5", name: "急跌" }] },
          ],
        }),
        exitGroups: [
          {
            logic: "or",
            name: "止盈组",
            rules: [{ kind: "move", threshold: "1", name: "冲高止盈" }],
          },
        ],
      }),
      forwardBars,
    );
    expect(r.trades[0].reason).toContain("组[急跌 1.5]");
    expect(r.diagnostics[1].detail).toContain("急跌最高-2.00%/最低-2.00%/1.5%✓");
    expect(r.cycles[0].closeReason).toBe("组[止盈组][冲高止盈]");
    expect(r.diagnostics[2].exitDetail).toContain("冲高止盈✓");
    expect(r.notes.some((n) => n.includes("组1：急跌 1.5%"))).toBe(true);
    expect(r.notes.some((n) => n.includes("组1「止盈组」：冲高止盈 1%"))).toBe(true);
  });

  it("exitComposite 为真且无平仓组合时只有收盘平仓，不回退旧的止损/浮度开关", () => {
    const bars: PricePoint[] = [
      { time: "09/15 09:30", price: "10", volume: "100" },
      { time: "09/15 09:45", price: "9.8", volume: "200" },
      { time: "09/15 10:00", price: "10.5", volume: "200" },
      { time: "09/15 10:15", price: "10.5", volume: "200" },
    ];
    const legacyRules = entry({ stop: true, stopPercent: "1" });
    const composite = runAutoT(
      forwardCfg({
        movePercent: "1.5",
        rules: legacyRules,
        exitComposite: true,
        exitGroups: [],
      }),
      bars,
    );
    expect(composite.cycles).toHaveLength(1);
    expect(composite.cycles[0].closeReason).toBe("收盘平仓");
    expect(composite.cycles[0].closeTime).toBe("09/15 10:15");

    // 未声明 exitComposite 且没有平仓组合时保留旧的平仓开关路径。
    const legacy = runAutoT(
      forwardCfg({ movePercent: "1.5", rules: legacyRules }),
      bars,
    );
    expect(legacy.cycles[0].closeReason).toBe("达到涨跌幅度");
    expect(legacy.cycles[0].closeTime).toBe("09/15 10:00");
  });

  it("组合与子规则的类型、适用子规则都会被校验", () => {
    expect(() =>
      runAutoT(
        forwardCfg({
          rules: entry({
            groups: [
              { logic: "or", type: "entry", rules: [{ kind: "move", threshold: "1" }] },
            ],
          }),
        }),
        forwardBars,
      ),
    ).toThrow("规则组1至少要有一条适用于开仓的规则");
    expect(() =>
      runAutoT(
        forwardCfg({
          exitGroups: [
            { logic: "or", rules: [{ kind: "change", threshold: "1", type: "entry" }] },
          ],
        }),
        forwardBars,
      ),
    ).toThrow("平仓规则组1至少要有一条适用于平仓的规则");
    expect(() =>
      runAutoT(
        forwardCfg({
          rules: entry({
            groups: [
              {
                logic: "or",
                type: "bogus" as unknown as "entry",
                rules: [{ kind: "change", threshold: "1" }],
              },
            ],
          }),
        }),
        forwardBars,
      ),
    ).toThrow("规则组1类型无效");
    expect(() =>
      runAutoT(
        forwardCfg({
          rules: entry({
            groups: [
              {
                logic: "or",
                rules: [{ kind: "change", threshold: "1", type: "bogus" as unknown as "entry" }],
              },
            ],
          }),
        }),
        forwardBars,
      ),
    ).toThrow("规则组1规则1适用类型无效");
  });
});

describe("时间平仓（天）与隔夜持仓", () => {
  const overnightBars: PricePoint[] = [
    { time: "12/01 09:45", price: "10", volume: "100" },
    { time: "12/01 10:00", price: "9.8", volume: "200" },
    { time: "12/01 15:00", price: "9.9", volume: "100" },
    { time: "12/06 09:45", price: "10.2", volume: "100" },
  ];
  const overnightCfg = (rules: Partial<AutoTRules> = {}) =>
    cfg({
      direction: "forward",
      movePercent: "50",
      maxCycles: 1,
      sessionEnds: [2],
      rules: {
        change: false,
        changeThreshold: "0",
        volume: false,
        volumeMultiple: "0",
        deviation: false,
        groups: [{ logic: "or", rules: [{ kind: "change", threshold: "1.5" }] }],
        ...rules,
      },
      exitGroups: [{ logic: "or", rules: [{ kind: "holdDays", bars: 5 }] }],
    });

  it("持有满 5 个自然日后平仓，交易日末不强制平仓", () => {
    const r = runAutoT(overnightCfg(), overnightBars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].openPrice).toBe("9.80");
    expect(r.cycles[0].closeTime).toBe("12/06 09:45");
    expect(r.cycles[0].closePrice).toBe("10.2");
    expect(r.cycles[0].closeReason).toBe("组1[时间平仓（天）]");
    expect(r.diagnostics[2].closed).toBeNull();
    expect(r.diagnostics[3].exitDetail).toContain("时间平仓（天）✓");
    expect(r.notes.some((n) => n.includes("时间平仓规则启用后可跨夜持仓"))).toBe(true);
  });

  it("未满天数时继续持有，自定义名称用于平仓理由与诊断", () => {
    const short = overnightBars.slice(0, 3);
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "50",
        maxCycles: 1,
        sessionEnds: [2],
        rules: overnightCfg().rules,
        exitGroups: [
          { logic: "or", name: "长期持有", rules: [{ kind: "holdDays", bars: 5, name: "满五天" }] },
        ],
      }),
      short,
    );
    expect(r.cycles).toHaveLength(0);
    expect(r.diagnostics[2].exitDetail).toContain("满五天✗");
    expect(r.notes.some((n) => n.includes("平仓规则组：组1「长期持有」：满五天 5天"))).toBe(true);
  });

  it("天数参数默认 5，超过 60 时给出明确校验错误", () => {
    const noBars = overnightCfg();
    noBars.exitGroups = [{ logic: "or", rules: [{ kind: "holdDays" }] }];
    expect(() => runAutoT(noBars, overnightBars.slice(0, 3))).not.toThrow();
    const invalid = overnightCfg();
    invalid.exitGroups = [{ logic: "or", rules: [{ kind: "holdDays", bars: 61 }] }];
    expect(() => runAutoT(invalid, overnightBars)).toThrow("天数须为 1 至 60 的整数");
  });
});

describe("开仓冷却", () => {
  const changeOnly = { change: true, changeThreshold: "1.5", volume: false, volumeMultiple: "0", deviation: false };
  const bars: PricePoint[] = [
    { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
    { time: "12/01 09:45", price: "9.70", high: "10.00", low: "9.65", open: "9.90" },
    { time: "12/01 10:00", price: "9.40", high: "9.70", low: "9.35", open: "9.55" },
    { time: "12/01 10:15", price: "9.10", high: "9.40", low: "9.05", open: "9.25" },
  ];
  // 每根主周期先在更小周期触及开仓价，随后的更小周期才确认止盈。
  const pathSeries: PricePoint[] = [
    { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00" },
    { time: "12/01 09:40", price: "9.70", high: "9.80", low: "9.65", open: "9.90" },
    { time: "12/01 09:45", price: "9.96", high: "10.00", low: "9.70", open: "9.72" },
    { time: "12/01 09:55", price: "9.40", high: "9.50", low: "9.35", open: "9.55" },
    { time: "12/01 10:00", price: "9.66", high: "9.70", low: "9.40", open: "9.42" },
    { time: "12/01 10:10", price: "9.10", high: "9.20", low: "9.05", open: "9.25" },
    { time: "12/01 10:15", price: "9.36", high: "9.40", low: "9.10", open: "9.12" },
  ];

  it("默认冷却1根：A根开仓后，A+1才能再开仓", () => {
    const r = runAutoT(
      cfg({ direction: "forward", movePercent: "1", rules: changeOnly, forceCloseAtEnd: false, pathSeries }),
      bars,
    );
    const opens = r.trades.filter((trade) => trade.reason.includes("正T买入"));
    expect(opens.map((trade) => trade.time)).toEqual(["12/01 09:45", "12/01 10:00", "12/01 10:15"]);
    expect(r.diagnostics[1].detail + r.diagnostics[1].action).toContain("正T买入");
  });

  it("冷却2根时，开仓后的下一根不再开仓", () => {
    const r = runAutoT(
      cfg({
        direction: "forward",
        movePercent: "1",
        rules: changeOnly,
        openCooldownBars: 2,
        forceCloseAtEnd: false,
        pathSeries,
      }),
      bars,
    );
    const opens = r.trades.filter((trade) => trade.reason.includes("正T买入"));
    expect(opens.map((trade) => trade.time)).toEqual(["12/01 09:45", "12/01 10:15"]);
    expect(r.diagnostics[2].blocked).toContain("开仓冷却中");
    expect(() =>
      runAutoT(cfg({ direction: "forward", openCooldownBars: -1 }), bars),
    ).toThrow("开仓冷却K线根数");
  });

  it("从检查点续跑不会改写已经走过的成交", () => {
    const config = cfg({
      direction: "forward",
      movePercent: "1",
      rules: changeOnly,
      forceCloseAtEnd: false,
      pathSeries,
    });
    const full = runAutoT(config, bars);
    const first = runAutoT(config, bars.slice(0, 2));
    const resumed = runAutoT(
      { ...config, resume: { ...first.checkpoint, startIndex: 2 } },
      bars,
    );
    expect(resumed.trades).toEqual(full.trades);
    expect(resumed.cycles).toEqual(full.cycles);
    expect(resumed.openPosition?.cycle ?? null).toBe(full.openPosition?.cycle ?? null);
  });
});

describe("开仓侧截止时间平仓规则", () => {
  const bars: PricePoint[] = [
    { time: "12/01 09:45", price: "10", volume: "100" },
    { time: "12/01 10:00", price: "9.8", volume: "200" },
    { time: "12/01 14:44", price: "9.9", volume: "100" },
    { time: "12/01 14:45", price: "9.95", volume: "100" },
  ];
  const deadlineCfg = (deadline = "14:45", name?: string) =>
    cfg({
      direction: "forward",
      movePercent: "50",
      maxCycles: 1,
      rules: {
        change: false,
        changeThreshold: "0",
        volume: false,
        volumeMultiple: "0",
        deviation: false,
        groups: [
          {
            logic: "or",
            rules: [
              { kind: "change", threshold: "1.5" },
              { kind: "deadline", deadline, ...(name ? { name } : {}) },
            ],
          },
        ],
      },
    });

  it("到达截止时间且平仓规则未命中时按收盘价平仓", () => {
    const r = runAutoT(deadlineCfg(), bars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeTime).toBe("12/01 14:45");
    expect(r.cycles[0].closePrice).toBe("9.95");
    expect(r.cycles[0].closeReason).toBe("到达截止时间平仓");
    expect(r.diagnostics[3].detail).toContain("截止时间 14:45 ✓");
    expect(r.notes.some((n) => n.includes("开仓侧截止时间规则"))).toBe(true);
  });

  it("平仓规则先命中时不再触发截止时间平仓", () => {
    const config = deadlineCfg();
    config.exitGroups = [{ logic: "or", rules: [{ kind: "move", threshold: "1" }] }];
    const r = runAutoT(config, bars);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].closeTime).toBe("12/01 14:44");
    expect(r.cycles[0].closeReason).toContain("达到涨跌幅度");
  });

  it("子规则自定义名称进入平仓理由，时间格式错误给出校验提示", () => {
    const r = runAutoT(deadlineCfg("14:45", "尾盘强平"), bars);
    expect(r.cycles[0].closeReason).toBe("到达截止时间平仓（尾盘强平）");
    expect(() => runAutoT(deadlineCfg("收盘"), bars)).toThrow("截止时间须为 HH:MM 格式");
  });
});

describe("分批开仓", () => {
  it("总数量按整手均分，余数放在最后一批", () => {
    expect(splitBatchQuantities("10000", 2)).toEqual(["5000", "5000"]);
    expect(splitBatchQuantities("1000", 3)).toEqual(["300", "300", "400"]);
  });

  it("关闭时仍一次开满，开启后先开第一批", () => {
    const price = points(["10", "10", "9.8", "9.85", "9.86"]);
    const full = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "50", quantity: "200", forceCloseAtEnd: false }), price);
    expect(full.trades[0].quantity).toBe("200");
    const batched = runAutoT(cfg({
      direction: "forward",
      deviation: "0.5",
      movePercent: "50",
      quantity: "200",
      forceCloseAtEnd: false,
      batchOpen: { count: 2, stepPercent: "1" },
    }), price);
    expect(batched.trades.filter((trade) => trade.side === "buy").map((trade) => trade.quantity)).toEqual(["100"]);
    expect(batched.openPosition?.quantity).toBe("100");
    expect(batched.openPosition?.openPrice).toBe("9.80");
  });

  it("正T再跌达到幅度后加仓，平仓按已成交数量和加权均价结算", () => {
    const price = points(["10", "10", "9.8", "9.70", "10.2", "10.3"]);
    const r = runAutoT(cfg({
      direction: "forward",
      deviation: "0.5",
      movePercent: "2",
      quantity: "200",
      batchOpen: { count: 2, stepPercent: "1" },
    }), price);
    const buys = r.trades.filter((trade) => trade.side === "buy");
    expect(buys.map((trade) => trade.quantity)).toEqual(["100", "100"]);
    expect(buys[1].price).toBe("9.70");
    expect(buys[1].reason).toContain("第2批");
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].quantity).toBe("200");
    expect(r.cycles[0].openPrice).toBe("9.80");
    expect(r.cycles[0].avgOpenPrice).toBe("9.75");
    expect(r.trades.find((trade) => trade.side === "sell")?.quantity).toBe("200");
  });

  it("反T再涨达到幅度后加仓", () => {
    const price = points(["10", "10.1", "10.2", "10.31", "9.9", "9.85"]);
    const r = runAutoT(cfg({
      direction: "reverse",
      deviation: "0.5",
      movePercent: "2",
      quantity: "200",
      batchOpen: { count: 2, stepPercent: "1" },
    }), price);
    const sells = r.trades.filter((trade) => trade.side === "sell");
    expect(sells.map((trade) => trade.quantity)).toEqual(["100", "100"]);
    expect(Number(sells[1].price)).toBeGreaterThan(Number(sells[0].price));
    expect(r.cycles[0]?.quantity).toBe("200");
  });

  it("第二批尚未走出加仓幅度时，平仓只处理第一批", () => {
    const price = points(["10", "10", "9.8", "10.1", "10.2"]);
    const r = runAutoT(cfg({
      direction: "forward",
      deviation: "0.5",
      movePercent: "2",
      quantity: "200",
      batchOpen: { count: 2, stepPercent: "1" },
    }), price);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].quantity).toBe("100");
    expect(r.trades.filter((trade) => trade.side === "buy")).toHaveLength(1);
  });

  it("次数或幅度不合法时拒绝回测", () => {
    expect(() => runAutoT(cfg({ quantity: "200", batchOpen: { count: 1, stepPercent: "1" } }), points(["10", "9.8"]))).toThrow(/2 至 10/);
    expect(() => runAutoT(cfg({ quantity: "100", batchOpen: { count: 2, stepPercent: "1" } }), points(["10", "9.8"]))).toThrow(/至少 100/);
  });

  it("开仓规则里的分批开仓默认合批，第二批并入后按新成本结算", () => {
    const price = points(["10", "10", "9.8", "9.70", "10.2", "10.3"]);
    const r = runAutoT(cfg({
      direction: "forward",
      movePercent: "2",
      quantity: "200",
      rules: {
        change: false,
        changeThreshold: "0",
        volume: false,
        volumeMultiple: "0",
        deviation: false,
        groups: [{
          logic: "and",
          rules: [
            { kind: "deviation", threshold: "0.5" },
            { kind: "batchOpen", bars: 2, threshold: "1" },
          ],
        }],
      },
    }), price);
    expect(r.cycles).toHaveLength(1);
    expect(r.cycles[0].quantity).toBe("200");
    expect(r.cycles[0].avgOpenPrice).toBe("9.75");
  });

  it("关闭合批后各批独立持仓，并按各自开仓价止盈", () => {
    const price = points(["10", "10", "9.8", "9.70", "9.90", "10.20"]);
    const r = runAutoT(cfg({
      direction: "forward",
      movePercent: "2",
      quantity: "200",
      forceCloseAtEnd: false,
      batchOpen: { count: 2, stepPercent: "1", merge: false },
    }), price);
    expect(r.trades.filter((trade) => trade.side === "buy").map((trade) => trade.quantity)).toEqual(["100", "100"]);
    expect(r.cycles).toHaveLength(2);
    expect(r.cycles.map((cycle) => cycle.quantity)).toEqual(["100", "100"]);
    expect(r.cycles.map((cycle) => cycle.openPrice)).toEqual(["9.70", "9.80"]);
    expect(r.cycles[0].closePrice).toBe("9.90");
    expect(r.cycles[1].closePrice).toBe("10.20");
    expect(r.openPosition).toBeNull();
  });
});

describe("删除配对明细", () => {
  it("去掉指定配对后重算净收益和次数", () => {
    const r = runAutoT(cfg({
      direction: "forward",
      deviation: "0.5",
      movePercent: "2",
      quantity: "100",
    }), points(["10", "9.8", "10.2", "10", "9.8", "10.2"]));
    expect(r.cycles.length).toBeGreaterThan(1);
    const removed = r.cycles[0];
    const next = removePairedCycles(r, [cyclePairKey(removed)]);
    expect(next.cycles).toHaveLength(r.cycles.length - 1);
    expect(next.cycles.some((cycle) => cyclePairKey(cycle) === cyclePairKey(removed))).toBe(false);
    expect(next.summary.cycles).toBe(next.cycles.length);
    expect(next.summary.totalNet).toBe(next.cycles.reduce((sum, cycle) => sum.plus(cycle.net), new Decimal(0)).toFixed(2));
    expect(next.trades.every((trade) => trade.cycle !== removed.index)).toBe(true);
  });

  it("补年份前后的同一笔配对仍视为已删除", () => {
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", movePercent: "2" }), [
      { time: "12/17 10:00", price: "10" },
      { time: "12/17 10:05", price: "9.8" },
      { time: "12/17 10:10", price: "10.2" },
    ]);
    const cycle = r.cycles[0];
    const stamped = cyclePairKey({ ...cycle, openTime: `2026/${cycle.openTime}`, closeTime: `2026/${cycle.closeTime}` });
    expect(removePairedCycles(r, [stamped]).cycles).toHaveLength(0);
    const otherYear = {
      ...r,
      cycles: [{ ...cycle, openTime: `2025/${cycle.openTime}`, closeTime: `2025/${cycle.closeTime}` }],
    };
    expect(removePairedCycles(otherYear, [stamped]).cycles).toHaveLength(1);
  });
});
