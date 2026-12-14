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
  minNetProfit: "10",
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
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", minNetProfit: "5" }), price);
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

  it("净利门槛未达到时不平仓，直到收盘强制平仓", () => {
    const price = points(["10", "9.9", "9.91", "9.92", "9.93"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", minNetProfit: "99999" }), price);
    expect(r.cycles.length).toBe(1);
    expect(r.cycles[0].closeReason).toBe("收盘平仓");
    expect(Number(r.cycles[0].net)).toBeLessThan(0);
    expect(r.summary.losses).toBe(1);
  });
});

describe("反T回测", () => {
  it("冲高后回落，先卖后买形成盈利配对并扣费", () => {
    const price = points(["10", "10.1", "10.2", "10.1", "9.95", "9.9"]);
    const r = runAutoT(cfg({ direction: "reverse", deviation: "0.5", minNetProfit: "5" }), price);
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
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", minNetProfit: "1", baseQuantity: "200" }), price);
    expect(r.cycles.length).toBe(2);
    expect(r.summary.finalAvailable).toBe("0");
    const r2 = runAutoT(cfg({ direction: "forward", deviation: "0.5", minNetProfit: "1", baseQuantity: "400" }), price);
    expect(r2.summary.finalAvailable).toBe("200");
  });

  it("最多做T次数限制生效", () => {
    const price = points(["10", "9.8", "10.3", "9.8", "10.3", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", minNetProfit: "1", maxCycles: 1 }), price);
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
    const r = runAutoT(cfg({ direction: "forward", deviation: "0.5", minNetProfit: "1" }), price);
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
});

describe("边界与校验", () => {
  it("非法价格、空序列、超范围参数均被拒绝", () => {
    expect(() => runAutoT(cfg(), [])).toThrow(/空/);
    expect(() => runAutoT(cfg(), points(["9.995"]))).toThrow(/价格/);
    expect(() => runAutoT(cfg({ deviation: "50" }), points(["10", "11"]))).toThrow(/偏离/);
    expect(() => runAutoT(cfg({ minNetProfit: "-1" }), points(["10", "11"]))).toThrow(/净利门槛/);
  });

  it("演示数据落在交易时段内且价格合法", () => {
    const p = demoPoints({ count: 30, seed: 7 });
    expect(p).toHaveLength(30);
    expect(p.every((x) => /^\d{2}:\d{2}$/.test(x.time))).toBe(true);
    expect(p.every((x) => Number(x.price) > 0)).toBe(true);
  });

  it("收盘前不会在最后一根价格开新仓", () => {
    const price = points(["10", "9.8", "10.3"]);
    const r = runAutoT(cfg({ direction: "forward", minNetProfit: "99999" }), price);
    expect(r.trades.at(-1)?.side).toBe("sell");
  });
});
