import { beforeEach, describe, expect, it } from "vitest";
import {
  applyPeriodParams,
  autoTradeDefaults,
  loadActivePeriod,
  loadScopeParams,
  periodParamsFrom,
  saveActivePeriod,
  saveAutoTradeSettings,
  saveScopeParams,
  scopeKey,
} from "./autoTradeSettings";

describe("按证券 + 周期隔离的做T参数", () => {
  beforeEach(() => localStorage.clear());

  it("不同证券、不同周期的参数互不污染", () => {
    const base = periodParamsFrom(autoTradeDefaults());
    const a5 = { ...base, deviation: "0.3", baseQuantity: "2000" };
    const a60 = { ...base, deviation: "1.2" };
    const b5 = { ...base, deviation: "0.9", tradableQuantity: "800" };
    saveScopeParams("sh600519", "5", a5);
    saveScopeParams("sh600519", "60", a60);
    saveScopeParams("sh600975", "5", b5);

    expect(loadScopeParams("sh600519", "5")?.deviation).toBe("0.3");
    expect(loadScopeParams("sh600519", "5")?.baseQuantity).toBe("2000");
    expect(loadScopeParams("sh600519", "60")?.deviation).toBe("1.2");
    expect(loadScopeParams("sh600975", "5")?.deviation).toBe("0.9");
    expect(loadScopeParams("sh600975", "5")?.tradableQuantity).toBe("800");
    expect(loadScopeParams("sh600975", "15")).toBeNull();
    expect(scopeKey("sh600975", "15")).toBe("sh600975|15");
  });

  it("同一证券同一周期再次保存会覆盖", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    p.deviation = "0.3";
    saveScopeParams("sh600519", "5", p);
    p.deviation = "0.8";
    saveScopeParams("sh600519", "5", p);
    expect(loadScopeParams("sh600519", "5")?.deviation).toBe("0.8");
  });

  it("应用参数只改策略字段，不动证券与现金", () => {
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

  it("每个作用域都保存做T池与规则开关", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    p.tradableQuantity = "800";
    p.ruleChange = "0";
    p.ruleVolume = "1";
    p.volumeMultiple = "4";
    saveScopeParams("sh600975", "15", p);
    const saved = loadScopeParams("sh600975", "15");
    expect(saved?.tradableQuantity).toBe("800");
    expect(saved?.ruleChange).toBe("0");
    expect(saved?.ruleVolume).toBe("1");
    expect(saved?.volumeMultiple).toBe("4");
    expect(saved?.changeThreshold).toBe("2.5");
    expect(loadScopeParams("sh600519", "15")?.tradableQuantity).toBeUndefined();
  });

  it("活动周期可保存与读取，非法值回退默认", () => {
    expect(loadActivePeriod()).toBe("5");
    saveActivePeriod("60");
    expect(loadActivePeriod()).toBe("60");
    localStorage.setItem("t-calculator.autotrade.period.v1", "week");
    expect(loadActivePeriod()).toBe("5");
  });

  it("损坏的作用域存储不会抛错", () => {
    localStorage.setItem("t-calculator.autotrade.scopes.v1", "not json");
    expect(loadScopeParams("sh600519", "5")).toBeNull();
    localStorage.setItem(
      "t-calculator.autotrade.scopes.v1",
      JSON.stringify({ "sh600519|5": { deviation: "0.3" } }),
    );
    expect(loadScopeParams("sh600519", "5")).toBeNull();
  });

  it("旧版按周期存储自动迁移到最后使用的证券", () => {
    saveAutoTradeSettings(autoTradeDefaults("sh600975"));
    const p = periodParamsFrom(autoTradeDefaults());
    p.deviation = "0.6";
    p.baseQuantity = "2500";
    localStorage.setItem("t-calculator.autotrade.periods.v1", JSON.stringify({ 5: p }));
    expect(loadScopeParams("sh600975", "5")?.deviation).toBe("0.6");
    expect(loadScopeParams("sh600975", "5")?.baseQuantity).toBe("2500");
    expect(loadScopeParams("sh600519", "5")).toBeNull();
    // 迁移结果落盘，后续即使旧数据被清也不丢。
    localStorage.removeItem("t-calculator.autotrade.periods.v1");
    expect(loadScopeParams("sh600975", "5")?.deviation).toBe("0.6");
  });

  it("已有新作用域存储时不再受旧数据影响", () => {
    saveAutoTradeSettings(autoTradeDefaults("sh600975"));
    const legacy = periodParamsFrom(autoTradeDefaults());
    legacy.deviation = "9.9";
    localStorage.setItem("t-calculator.autotrade.periods.v1", JSON.stringify({ 5: legacy }));
    const fresh = periodParamsFrom(autoTradeDefaults());
    fresh.deviation = "0.4";
    saveScopeParams("sh600975", "5", fresh);
    expect(loadScopeParams("sh600975", "5")?.deviation).toBe("0.4");
  });
});
