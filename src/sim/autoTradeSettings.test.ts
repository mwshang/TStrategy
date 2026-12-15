import { beforeEach, describe, expect, it } from "vitest";
import {
  applyPeriodParams,
  autoTradeDefaults,
  loadActivePeriod,
  loadAutoTradeSettings,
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

  it("开仓时间段参数按作用域保存，旧存档缺字段时用默认值补齐", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    expect(p.ruleTime).toBe("0");
    expect(p.timeFrom).toBe("09:38");
    expect(p.timeTo).toBe("15:00");
    p.ruleTime = "1";
    p.timeFrom = "09:45";
    p.timeTo = "14:30";
    saveScopeParams("sh600975", "15", p);
    const saved = loadScopeParams("sh600975", "15");
    expect(saved?.ruleTime).toBe("1");
    expect(saved?.timeFrom).toBe("09:45");
    expect(saved?.timeTo).toBe("14:30");

    // 旧版存档没有这三个字段，仍应可读并补上默认值。
    const old = JSON.parse(
      localStorage.getItem("t-calculator.autotrade.scopes.v1") ?? "{}",
    );
    delete old["sh600975|15"].ruleTime;
    delete old["sh600975|15"].timeFrom;
    delete old["sh600975|15"].timeTo;
    localStorage.setItem("t-calculator.autotrade.scopes.v1", JSON.stringify(old));
    const migrated = loadScopeParams("sh600975", "15");
    expect(migrated?.deviation).toBe(p.deviation);
    expect(migrated?.ruleTime).toBe("0");
    expect(migrated?.timeFrom).toBe("09:38");
    expect(migrated?.timeTo).toBe("15:00");
    expect(migrated?.entryWindows).toBe("");
    expect(migrated?.exitWindows).toBe("");
    expect(migrated?.ruleStagnation).toBe("0");
    expect(migrated?.stagnationStartBar).toBe("1");
    expect(migrated?.stagnationBars).toBe("3");
  });

  it("多时间段与盈利回落参数按作用域保存", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    p.entryWindows = "09:38~-;13:30~14:00";
    p.exitWindows = "14:45~-";
    p.ruleStagnation = "1";
    p.stagnationStartBar = "2";
    p.stagnationBars = "4";
    saveScopeParams("sh600975", "15", p);
    const saved = loadScopeParams("sh600975", "15");
    expect(saved?.entryWindows).toBe("09:38~-;13:30~14:00");
    expect(saved?.exitWindows).toBe("14:45~-");
    expect(saved?.ruleStagnation).toBe("1");
    expect(saved?.stagnationStartBar).toBe("2");
    expect(saved?.stagnationBars).toBe("4");
    expect(loadScopeParams("sh600975", "5")?.exitWindows).toBeUndefined();

    const s = autoTradeDefaults();
    applyPeriodParams(s, saved!);
    expect(s.exitWindows).toBe("14:45~-");
    expect(s.stagnationBars).toBe("4");
  });

  it("全局设置的 ruleStagnation 归一化且新字段有默认值", () => {
    expect(autoTradeDefaults().exitWindows).toBe("");
    expect(autoTradeDefaults().stagnationBars).toBe("3");
    localStorage.setItem(
      "t-calculator.autotrade.v1",
      JSON.stringify({ ...autoTradeDefaults(), ruleStagnation: "yes" }),
    );
    expect(loadAutoTradeSettings().ruleStagnation).toBe("0");
  });
});
