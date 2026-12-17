import { describe, expect, it } from "vitest";
import { defaults } from "../core/calculator";
import type { AutoTConfig, PricePoint } from "./autoT";
import { tuneAutoStrategy } from "./autoTune";

const config: AutoTConfig = {
  asset: "stock",
  fees: defaults.stock,
  quantity: "100",
  baseQuantity: "1000",
  cash: "50000",
  direction: "reverse",
  deviation: "0.5",
  movePercent: "1.5",
  maxCycles: 0,
  maxHoldBars: 0,
  forceCloseAtEnd: true,
  rules: {
    change: false,
    changeThreshold: "1.2",
    volume: false,
    volumeMultiple: "2",
    deviation: false,
    groups: [{ logic: "and", rules: [{ kind: "change", threshold: "4" }] }],
  },
  exitComposite: true,
  exitGroups: [
    {
      logic: "or",
      rules: [
        { kind: "move", threshold: "1.5" },
        { kind: "stop", threshold: "1", cooldownBars: 2 },
      ],
    },
  ],
};

const points: PricePoint[] = [
  { time: "12/01 09:30", price: "10.00", high: "10.00", low: "10.00", open: "10.00", volume: "100" },
  { time: "12/01 09:45", price: "9.70", high: "9.90", low: "9.60", open: "9.95", volume: "200" },
  { time: "12/01 10:00", price: "10.10", high: "10.20", low: "9.70", open: "9.75", volume: "200" },
  { time: "12/01 10:15", price: "10.20", high: "10.30", low: "10.00", open: "10.10", volume: "180" },
];

describe("策略调优", () => {
  it("在当前序列上找出累计收益更高的方向和开仓组合", async () => {
    const found = await tuneAutoStrategy({
      config,
      points,
      entryGroups: [{ logic: "and", type: "entry", rules: [{ kind: "change", threshold: "4" }] }],
      exitGroups: config.exitGroups ?? [],
    });
    expect(found.tried).toBeGreaterThan(10);
    expect(found.best).not.toBeNull();
    expect(found.best!.direction).not.toBe("reverse");
    expect(found.best!.cycles).toBeGreaterThan(0);
    expect(Number(found.best!.net)).toBeGreaterThan(Number(found.currentNet));
    expect(found.best!.label).not.toBe("当前参数");
  });
});
