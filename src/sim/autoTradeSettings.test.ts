import { beforeEach, describe, expect, it } from "vitest";
import {
  applyPeriodParams,
  autoTradeDefaults,
  loadActivePeriod,
  loadPeriodParams,
  periodParamsFrom,
  saveActivePeriod,
  savePeriodParams,
} from "./autoTradeSettings";

describe("按周期隔离的做T参数", () => {
  beforeEach(() => localStorage.clear());

  it("周期参数与全局参数互不污染", () => {
    const base = autoTradeDefaults();
    const p5 = periodParamsFrom(base);
    p5.deviation = "0.3";
    p5.baseQuantity = "2000";
    savePeriodParams("5", p5);

    const p60 = periodParamsFrom(base);
    p60.deviation = "1.2";
    savePeriodParams("60", p60);

    expect(loadPeriodParams("5")?.deviation).toBe("0.3");
    expect(loadPeriodParams("5")?.baseQuantity).toBe("2000");
    expect(loadPeriodParams("60")?.deviation).toBe("1.2");
    expect(loadPeriodParams("15")).toBeNull();
  });

  it("同一周期再次保存会覆盖", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    p.deviation = "0.3";
    savePeriodParams("5", p);
    p.deviation = "0.8";
    savePeriodParams("5", p);
    expect(loadPeriodParams("5")?.deviation).toBe("0.8");
  });

  it("应用周期参数只改策略字段，不动证券与现金", () => {
    const s = autoTradeDefaults("sh600519");
    s.cash = "99999";
    const p = periodParamsFrom(s);
    p.baseQuantity = "3000";
    p.quantity = "300";
    p.deviation = "0.7";
    applyPeriodParams(s, p);
    expect(s.securityId).toBe("sh600519");
    expect(s.cash).toBe("99999");
    expect(s.baseQuantity).toBe("3000");
    expect(s.quantity).toBe("300");
    expect(s.deviation).toBe("0.7");
  });

  it("按周期保存做T池与规则开关", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    p.tradableQuantity = "800";
    p.ruleChange = "0";
    p.ruleVolume = "1";
    p.volumeMultiple = "4";
    savePeriodParams("15", p);
    const saved = loadPeriodParams("15");
    expect(saved?.tradableQuantity).toBe("800");
    expect(saved?.ruleChange).toBe("0");
    expect(saved?.ruleVolume).toBe("1");
    expect(saved?.volumeMultiple).toBe("4");
    expect(saved?.changeThreshold).toBe("2.5");
  });

  it("活动周期可保存与读取，非法值回退默认", () => {
    expect(loadActivePeriod()).toBe("5");
    saveActivePeriod("60");
    expect(loadActivePeriod()).toBe("60");
    localStorage.setItem("t-calculator.autotrade.period.v1", "week");
    expect(loadActivePeriod()).toBe("5");
  });

  it("损坏的周期存储不会抛错", () => {
    localStorage.setItem("t-calculator.autotrade.periods.v1", "not json");
    expect(loadPeriodParams("5")).toBeNull();
    localStorage.setItem(
      "t-calculator.autotrade.periods.v1",
      JSON.stringify({ 5: { deviation: "0.3" } }),
    );
    expect(loadPeriodParams("5")).toBeNull();
  });
});
