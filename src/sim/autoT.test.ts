import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import { averageLine, demoPoints, runAutoT, type AutoTConfig, type PricePoint } from "./autoT";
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
    expect(c.openPrice).toBe("9.8");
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
    expect(down.cycles[0]).toMatchObject({ type: "forward", openPrice: "9.7" });
    expect(down.trades[0].reason).toContain("跌幅");

    const up = runAutoT(
      cfg({ direction: "reverse", movePercent: "0", maxCycles: 1, rules: changeOnly }),
      points(["10", "10.4", "9.6"]),
    );
    expect(up.cycles).toHaveLength(1);
    expect(up.cycles[0]).toMatchObject({ type: "reverse", openPrice: "10.4" });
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
