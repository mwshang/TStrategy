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
  buildStrategyParamBackup,
  parseStrategyParamBackup,
  mergeStrategyParamBackup,
  resolveImportedScopeParams,
  encodeRuleGroups,
  parseRuleGroups,
  parseGlobalRules,
  encodeGlobalRules,
  encodeExitGroups,
  parseExitGroups,
  defaultExitGroups,
  isExitOnlyKind,
  ruleKindScope,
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

  it("历史回测和实时模拟分开保存，首次读取实时参数时沿用当时的回测参数", () => {
    const backtest = periodParamsFrom(autoTradeDefaults());
    backtest.quantity = "300";
    backtest.deviation = "0.4";
    saveScopeParams("sh600519", "5", backtest, "backtest");
    expect(loadScopeParams("sh600519", "5", "live")?.quantity).toBe("300");

    const live = { ...backtest, quantity: "400", deviation: "1.1", openCooldownBars: "2" };
    saveScopeParams("sh600519", "5", live, "live");
    backtest.quantity = "350";
    saveScopeParams("sh600519", "5", backtest, "backtest");

    expect(loadScopeParams("sh600519", "5", "backtest")?.quantity).toBe("350");
    expect(loadScopeParams("sh600519", "5", "live")?.quantity).toBe("400");
    expect(loadScopeParams("sh600519", "5", "live")?.openCooldownBars).toBe("2");
    expect(loadScopeParams("sh600519", "5")?.quantity).toBe("350");
  });

  it("旧参数没有开仓冷却时按默认1根读取", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    const raw = { ...p } as Record<string, string>;
    delete raw.openCooldownBars;
    localStorage.setItem(
      "t-calculator.autotrade.scopes.v1",
      JSON.stringify({ "sh600519|5": raw }),
    );
    expect(loadScopeParams("sh600519", "5")?.openCooldownBars).toBe("1");
  });

  it("旧的开仓超时撤单勾选会迁移成全局规则", () => {
    const p = periodParamsFrom(autoTradeDefaults());
    const raw = { ...p, ruleOpenCancel: "1", openCancelSeconds: "45" } as Record<string, string>;
    delete raw.globalRules;
    localStorage.setItem(
      "t-calculator.autotrade.scopes.v1",
      JSON.stringify({ "sh600519|5": raw }),
    );
    const migrated = parseGlobalRules(loadScopeParams("sh600519", "5")?.globalRules || "[]");
    expect(migrated).toEqual([
      {
        kind: "entry",
        logic: "and",
        rules: [{ kind: "openCancel", seconds: 45 }],
      },
    ]);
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
    expect(saved?.changeThreshold).toBe("1.2");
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

  it("数据源默认自动回退，旧的 auto 存档继续保留", () => {
    expect(autoTradeDefaults().klineProvider).toBe("auto");
    expect(autoTradeDefaults().klineLength).toBe("1000");
    localStorage.setItem(
      "t-calculator.autotrade.v1",
      JSON.stringify({ ...autoTradeDefaults(), klineProvider: "auto" }),
    );
    expect(loadAutoTradeSettings().klineProvider).toBe("auto");
    localStorage.setItem(
      "t-calculator.autotrade.v1",
      JSON.stringify({ ...autoTradeDefaults(), klineProvider: "sina" }),
    );
    expect(loadAutoTradeSettings().klineProvider).toBe("sina");
  });

  it("逆向止损、尾盘禁开与规则组合按证券+周期保存，旧存档缺字段时用新默认值", () => {
    const d = autoTradeDefaults();
    expect(d.ruleLogic).toBe("and");
    expect(d.ruleStop).toBe("1");
    expect(d.stopPercent).toBe("1");
    expect(d.ruleLate).toBe("1");
    expect(d.lateBars).toBe("4");
    expect(d.quantity).toBe("500");
    expect(d.changeThreshold).toBe("1.2");

    const p = periodParamsFrom(d);
    p.ruleLogic = "or";
    p.ruleStop = "0";
    p.stopPercent = "1.5";
    p.ruleLate = "0";
    p.lateBars = "6";
    saveScopeParams("sh600975", "15", p);
    const saved = loadScopeParams("sh600975", "15")!;
    expect(saved.ruleLogic).toBe("or");
    expect(saved.ruleStop).toBe("0");
    expect(saved.stopPercent).toBe("1.5");
    expect(saved.ruleLate).toBe("0");
    expect(saved.lateBars).toBe("6");
    expect(loadScopeParams("sh600519", "15")?.ruleLogic).toBeUndefined();

    const legacyParams = { ...p } as unknown as Record<string, string>;
    delete legacyParams.ruleLogic;
    delete legacyParams.ruleStop;
    delete legacyParams.stopPercent;
    delete legacyParams.ruleLate;
    delete legacyParams.lateBars;
    localStorage.setItem(
      "t-calculator.autotrade.scopes.v1",
      JSON.stringify({ "sh600975|5": legacyParams }),
    );
    const legacy = loadScopeParams("sh600975", "5")!;
    expect(legacy.ruleLogic).toBe("and");
    expect(legacy.ruleStop).toBe("1");
    expect(legacy.lateBars).toBe("4");
  });

  it("独立规则与参数可编解码，并按证券 + 周期独立保存", () => {
    const groups = [
      {
        logic: "and" as const,
        rules: [
          { kind: "change" as const, threshold: "1.5" },
          { kind: "volume" as const, threshold: "2.5" },
        ],
      },
      {
        logic: "or" as const,
        rules: [
          { kind: "deviation" as const, threshold: "0.8" },
          { kind: "time" as const, windows: "09:38~-;13:00~13:30" },
        ],
      },
    ];
    const encoded = encodeRuleGroups(groups);
    expect(parseRuleGroups(encoded)).toEqual(groups);
    const disabled = [{ ...groups[0], enabled: false as const }];
    expect(encodeRuleGroups(disabled)).toContain('"enabled":false');
    expect(parseRuleGroups(encodeRuleGroups(disabled))).toEqual(disabled);
    expect(parseRuleGroups(encoded)[0].enabled).toBeUndefined();
    expect(parseRuleGroups("and:c,v|or:t", {
      changeThreshold: "1.2", volumeMultiple: "2", ruleTime: "1", entryWindows: "09:40~-",
    })).toEqual([
      {
        logic: "and",
        rules: [
          { kind: "change", threshold: "1.2" },
          { kind: "volume", threshold: "2" },
          { kind: "time", windows: "09:40~-" },
        ],
      },
      { logic: "or", rules: [{ kind: "time", windows: "09:40~-" }] },
    ]);
    expect(parseRuleGroups("").map((g) => g.rules.map((r) => r.kind))).toEqual([["change", "volume"]]);

    const p = periodParamsFrom(autoTradeDefaults());
    p.ruleGroups = encoded;
    saveScopeParams("sh600975", "15", p);
    expect(loadScopeParams("sh600975", "15")?.ruleGroups).toBe(encoded);
    expect(loadScopeParams("sh600519", "15")).toBeNull();

    const s = autoTradeDefaults();
    s.ruleGroups = encoded;
    saveAutoTradeSettings(s);
    expect(loadAutoTradeSettings().ruleGroups).toBe(encoded);
  });
});

describe("平仓规则组持久化", () => {
  beforeEach(() => localStorage.clear());

  it("默认组含达到涨跌幅度与逆向止损，编解码可往返", () => {
    const groups = defaultExitGroups();
    expect(groups[0].rules.map((r) => r.kind)).toEqual(["move", "stop"]);
    expect(parseExitGroups(encodeExitGroups(groups))).toEqual(
      parseExitGroups(encodeExitGroups(groups)),
    );
  });

  it("盈利规则只作为平仓规则保存，阈值不丢失", () => {
    const groups = [{ logic: "or" as const, rules: [{ kind: "profit" as const, threshold: "1.8" }] }];
    expect(parseExitGroups(encodeExitGroups(groups))).toEqual(groups);
    expect(ruleKindScope("profit")).toBe("exit");
    expect(isExitOnlyKind("profit")).toBe(true);
  });

  it("独立规则参数（浮度/时间段/根数）编解码不丢失", () => {
    const groups = [
      {
        logic: "and" as const,
        rules: [
          { kind: "move" as const, threshold: "2.2" },
          { kind: "exitTime" as const, windows: "14:45~-;14:55~15:00" },
          { kind: "stagnation" as const, startBar: 2, bars: 4 },
          { kind: "hold" as const, bars: 6 },
        ],
      },
      {
        logic: "or" as const,
        rules: [{ kind: "stop" as const, threshold: "0.8", cooldownBars: 1 }],
      },
    ];
    const encoded = encodeExitGroups(groups);
    expect(parseExitGroups(encoded)).toEqual(groups);
    const legacy = { movePercent: "1.5", ruleStop: "1", stopPercent: "1" };
    expect(parseExitGroups("bad-format", legacy)).toEqual(parseExitGroups("", legacy));
  });

  it("旧存档缺 exitRuleGroups 时按旧开关迁移，并按证券 + 周期独立保存", () => {
    const legacy = {
      movePercent: "2.5",
      exitWindows: "14:45~-",
      ruleStagnation: "1",
      stagnationStartBar: "2",
      stagnationBars: "5",
      ruleStop: "1",
      stopPercent: "0.8",
      maxHoldBars: "6",
    };
    const migrated = parseExitGroups("", legacy);
    expect(migrated[0].rules.map((r) => r.kind)).toEqual([
      "move", "exitTime", "stagnation", "stop", "hold",
    ]);
    expect(migrated[0].rules[0]).toEqual({ kind: "move", threshold: "2.5" });
    expect(migrated[0].rules[2]).toEqual({ kind: "stagnation", startBar: 2, bars: 5 });

    const p = periodParamsFrom(autoTradeDefaults());
    p.exitRuleGroups = encodeExitGroups(migrated);
    saveScopeParams("sh600975", "15", p);
    expect(loadScopeParams("sh600975", "15")?.exitRuleGroups).toBe(p.exitRuleGroups);
    expect(loadScopeParams("sh600519", "15")).toBeNull();

    const s = autoTradeDefaults();
    s.exitRuleGroups = p.exitRuleGroups;
    saveAutoTradeSettings(s);
    expect(loadAutoTradeSettings().exitRuleGroups).toBe(p.exitRuleGroups);

    // 旧存档（无新字段）读取后自动补齐为默认组
    const old = autoTradeDefaults();
    delete (old as unknown as Record<string, unknown>).exitRuleGroups;
    localStorage.setItem("t-calculator.autotrade.v1", JSON.stringify(old));
    expect(loadAutoTradeSettings().exitRuleGroups).toBe(
      encodeExitGroups(defaultExitGroups()),
    );
  });
});

describe("连续涨跌规则的持久化", () => {
  it("编码/解码保留幅度与连续根数，并按证券+周期隔离", () => {
    const groups = [
      {
        logic: "and" as const,
        rules: [
          { kind: "streak" as const, threshold: "5", bars: 3 },
          { kind: "time" as const, windows: "09:38~-" },
        ],
      },
    ];
    const encoded = encodeRuleGroups(groups);
    expect(encoded).toContain('"bars":3');
    expect(parseRuleGroups(encoded)).toEqual(groups);
    expect(parseRuleGroups('[{"logic":"and","rules":[{"kind":"streak","threshold":"4.5"}]}]'))
      .toEqual([{ logic: "and", rules: [{ kind: "streak", threshold: "4.5", bars: 3 }] }]);

    const p = periodParamsFrom(autoTradeDefaults());
    p.ruleGroups = encoded;
    saveScopeParams("sh600975", "15", p);
    expect(parseRuleGroups(loadScopeParams("sh600975", "15")!.ruleGroups)).toEqual(groups);
    expect(loadScopeParams("sh600975", "5")?.ruleGroups).not.toBe(encoded);
  });
});

describe("组名与收缩状态的持久化", () => {
  it("自定义组名、收缩状态与连续涨跌周期一并编码/还原", () => {
    const groups = [
      {
        logic: "and" as const,
        name: "早盘放量",
        collapsed: true,
        rules: [{ kind: "streak" as const, threshold: "5", bars: 3, period: "15" }],
      },
    ];
    const encoded = encodeRuleGroups(groups);
    expect(encoded).toContain('"name":"早盘放量"');
    expect(encoded).toContain('"period":"15"');
    expect(parseRuleGroups(encoded)).toEqual(groups);

    const exitGroups = [
      {
        logic: "or" as const,
        name: "止盈组",
        collapsed: true,
        rules: [{ kind: "move" as const, threshold: "1.5" }],
      },
    ];
    expect(parseExitGroups(encodeExitGroups(exitGroups))).toEqual(exitGroups);
    // 未命名/未收缩时保持原有紧凑格式，不写入多余字段
    expect(
      encodeRuleGroups([{ logic: "and", rules: [{ kind: "change", threshold: "1.2" }] }]),
    ).not.toContain('"name"');
  });
});

describe("组合规则与子规则的类型、名称持久化", () => {
  it("统一编解码保留组合与子规则的名称、类型，默认类型不冗余写入", () => {
    const groups = [
      {
        logic: "and" as const,
        name: "通用组合",
        type: "both" as const,
        rules: [
          { kind: "change" as const, name: "快速拉升", type: "entry" as const, threshold: "1.5" },
          { kind: "volume" as const, threshold: "2" },
          { kind: "move" as const, threshold: "1.2" },
          { kind: "exitTime" as const, windows: "14:45~-" },
        ],
      },
    ];
    const encoded = encodeRuleGroups(groups);
    expect(encoded).toContain('"name":"通用组合","type":"both"');
    expect(encoded).toContain('"name":"快速拉升","type":"entry"');
    expect(parseRuleGroups(encoded)).toEqual(groups);

    // 平仓面板默认类型为 exit：组合不写 type，显式限定为 exit 的通用子规则保留 type。
    const exitGroups = [
      {
        logic: "or" as const,
        name: "平仓组合",
        rules: [
          { kind: "move" as const, threshold: "1.5" },
          { kind: "change" as const, type: "exit" as const, threshold: "1", name: "冲高" },
        ],
      },
    ];
    const encodedExit = encodeExitGroups(exitGroups);
    expect(encodedExit).toContain('"logic":"or","name":"平仓组合","rules"');
    expect(encodedExit).toContain('"name":"冲高","type":"exit","threshold":"1"');
    expect(parseExitGroups(encodedExit)).toEqual(exitGroups);
  });
});

describe("跨面板组合类型与旧存档兼容", () => {
  it("开仓存档可保存 exit/both 类型组合并原样还原", () => {
    const groups = [
      {
        logic: "or" as const,
        type: "exit" as const,
        rules: [{ kind: "move" as const, threshold: "2" }],
      },
      {
        logic: "and" as const,
        type: "both" as const,
        rules: [{ kind: "time" as const, windows: "10:00~14:30" }],
      },
    ];
    const encoded = encodeRuleGroups(groups);
    expect(encoded).toContain('"type":"exit"');
    expect(encoded).toContain('"type":"both"');
    expect(parseRuleGroups(encoded)).toEqual(groups);
  });

  it("旧逆向止损冷却默认1根，首次读取升为2根", () => {
    localStorage.removeItem("t-calculator.autotrade.stop-cooldown-default.v2");
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.exitRuleGroups = encodeExitGroups([
      { logic: "or", rules: [{ kind: "stop", threshold: "1", cooldownBars: 1 }] },
    ]);
    saveScopeParams("sh600519", "5", saved);
    expect(loadScopeParams("sh600519", "5")?.exitRuleGroups).toContain('"cooldownBars":2');
    saved.exitRuleGroups = encodeExitGroups([
      { logic: "or", rules: [{ kind: "stop", threshold: "1", cooldownBars: 1 }] },
    ]);
    saveScopeParams("sh600519", "5", saved);
    expect(loadScopeParams("sh600519", "5")?.exitRuleGroups).toContain('"cooldownBars":1');
  });

  it("旧平仓存档（无名称/类型字段）与空数组都能正确解析", () => {
    expect(
      parseExitGroups(
        '[{"logic":"or","rules":[{"kind":"move","threshold":"1.5"},{"kind":"stop","threshold":"1"}]}]',
      ),
    ).toEqual([
      {
        logic: "or",
        rules: [
          { kind: "move", threshold: "1.5" },
          { kind: "stop", threshold: "1", cooldownBars: 2 },
        ],
      },
    ]);
    expect(parseExitGroups("[]")).toEqual([]);
  });

  it("时间平仓（天）规则默认 5 天，编解码保留天数", () => {
    expect(parseExitGroups('[{"logic":"or","rules":[{"kind":"holdDays"}]}]')).toEqual([
      { logic: "or", rules: [{ kind: "holdDays", bars: 5 }] },
    ]);
    const groups = [
      {
        logic: "or" as const,
        rules: [{ kind: "holdDays" as const, bars: 8, name: "满一周" }],
      },
    ];
    const encoded = encodeExitGroups(groups);
    expect(encoded).toContain('"kind":"holdDays","name":"满一周","bars":8');
    expect(parseExitGroups(encoded)).toEqual(groups);
  });

  it("截止时间平仓规则默认 14:45，编解码保留时刻与名称", () => {
    expect(parseRuleGroups('[{"logic":"or","rules":[{"kind":"deadline"}]}]')).toEqual([
      { logic: "or", rules: [{ kind: "deadline", deadline: "14:45" }] },
    ]);
    const groups = [
      {
        logic: "or" as const,
        rules: [{ kind: "deadline" as const, deadline: "14:50", name: "尾盘强平" }],
      },
    ];
    const encoded = encodeRuleGroups(groups);
    expect(encoded).toContain('"kind":"deadline","name":"尾盘强平","deadline":"14:50"');
    expect(parseRuleGroups(encoded)).toEqual(groups);
  });

  it("超时撤单作为全局开仓子规则保存，且不会进入组合规则", () => {
    const rules = [
      {
        kind: "entry" as const,
        logic: "and" as const,
        rules: [{ kind: "openCancel" as const, seconds: 20, name: "超时撤单" }],
      },
    ];
    expect(parseGlobalRules(encodeGlobalRules(rules))).toEqual(rules);
    expect(parseGlobalRules('[{"kind":"openCancel","seconds":20,"name":"超时撤单"}]')).toEqual([
      {
        kind: "entry",
        logic: "and",
        rules: [{ kind: "openCancel", seconds: 20 }],
      },
    ]);
    expect(parseRuleGroups('[{"logic":"and","rules":[{"kind":"openCancel","seconds":20}]}]')).toEqual([]);
    expect(parseGlobalRules('[{"kind":"exit","logic":"or","rules":[{"kind":"openCancel","seconds":20}]}]')).toEqual([
      { kind: "exit", logic: "or", rules: [] },
    ]);
  });

  it("开仓和平仓全局规则可保存全部对应子规则", () => {
    const rules = [
      {
        kind: "entry" as const,
        logic: "and" as const,
        rules: [
          { kind: "change" as const, threshold: "1.7" },
          { kind: "time" as const, windows: "09:38~09:45;13:04~13:20" },
          { kind: "openCancel" as const, seconds: 30 },
        ],
      },
      {
        kind: "exit" as const,
        logic: "or" as const,
        rules: [
          { kind: "stop" as const, threshold: "1", cooldownBars: 2 },
          { kind: "move" as const, threshold: "1.5" },
        ],
      },
    ];
    expect(parseGlobalRules(encodeGlobalRules(rules))).toEqual(rules);
    expect(parseGlobalRules('[{"kind":"entry","logic":"and","rules":[{"kind":"stop","threshold":"1"}]}]')[0].rules).toEqual([]);
  });

  it("策略参数可导出后再导入，并保留未出现在文件里的本机参数", () => {
    localStorage.clear();
    const base = periodParamsFrom(autoTradeDefaults());
    saveScopeParams("sh600519", "5", { ...base, quantity: "300" });
    saveScopeParams("sh600519", "15", { ...base, quantity: "800" }, "live");
    saveScopeParams("sh600975", "5", { ...base, quantity: "100" });
    const backup = buildStrategyParamBackup({
      securityId: "sh600519",
      period: "5",
      mode: "backtest",
    });
    const text = JSON.stringify(backup);
    localStorage.clear();
    saveScopeParams("sh600975", "5", { ...base, quantity: "100" });
    const parsed = parseStrategyParamBackup(text);
    const counts = mergeStrategyParamBackup(parsed);
    expect(counts).toEqual({ backtest: 2, live: 2 });
    expect(parsed.live["sh600519|15"]?.quantity).toBe("800");
    expect(loadScopeParams("sh600519", "5")?.quantity).toBe("300");
    expect(loadScopeParams("sh600519", "15", "live")?.quantity).toBe("800");
    expect(loadScopeParams("sh600975", "5")?.quantity).toBe("100");
    expect(() => parseStrategyParamBackup("{}")).toThrow("不是策略参数文件");
  });

  it("同一证券同一周期可从回测导出文件导入到实时模式，不同周期不混用", () => {
    const base = periodParamsFrom(autoTradeDefaults());
    const backup = parseStrategyParamBackup(
      JSON.stringify({
        format: "t-calculator-strategy-params",
        version: 1,
        exportedAt: "2026-12-18T00:00:00.000Z",
        active: { securityId: "sh600519", period: "15", mode: "backtest" },
        backtest: { "sh600519|15": { ...base, quantity: "900" } },
        live: { "sh600519|15": { ...base, quantity: "200" } },
      }),
    );
    // 回测导出的文件在实时模式导入时，同证券同周期优先采用该份回测参数
    const liveMatch = resolveImportedScopeParams(backup, "sh600519", "15", "live");
    expect(liveMatch?.fromMode).toBe("backtest");
    expect(liveMatch?.params.quantity).toBe("900");
    // 不同周期绝不混用
    expect(resolveImportedScopeParams(backup, "sh600519", "5", "live")).toBeNull();
    // 不同证券绝不混用
    expect(resolveImportedScopeParams(backup, "sh600975", "15", "live")).toBeNull();
    // 显式指定用实时参数覆盖当前页（即使文件是从回测导出的）
    const explicitLive = resolveImportedScopeParams(backup, "sh600519", "15", "backtest", "live");
    expect(explicitLive?.fromMode).toBe("live");
    expect(explicitLive?.params.quantity).toBe("200");
  });

  it("分批开仓参数按证券和周期隔离，旧存档默认关闭", () => {
    const first = periodParamsFrom(autoTradeDefaults());
    first.batchOpen = "1";
    first.batchCount = "4";
    first.batchStepPercent = "1.5";
    saveScopeParams("sh600519", "5", first);
    const other = periodParamsFrom(autoTradeDefaults());
    saveScopeParams("sh600519", "15", other);
    const migrated = loadScopeParams("sh600519", "5");
    expect(migrated?.batchOpen).toBe("0");
    expect(migrated?.ruleGroups).toContain('"kind":"batchOpen"');
    expect(migrated?.ruleGroups).toContain('"bars":4');
    expect(migrated?.ruleGroups).toContain('"threshold":"1.5"');
    expect(migrated?.ruleGroups).toContain('"merge":true');
    expect(loadScopeParams("sh600519", "15")?.batchOpen).toBe("0");
    expect(loadScopeParams("sh600519", "15")?.batchCount).toBe("2");
    expect(loadScopeParams("sh600519", "15")?.ruleGroups).not.toContain('"kind":"batchOpen"');

    localStorage.setItem(
      "t-calculator.autotrade.scopes.v1",
      JSON.stringify({ "sh600519|5": { ...periodParamsFrom(autoTradeDefaults()), batchOpen: undefined } }),
    );
    const legacy = loadScopeParams("sh600519", "5");
    expect(legacy?.batchOpen).toBe("0");
    expect(legacy?.batchCount).toBe("2");
    expect(legacy?.batchStepPercent).toBe("1");
  });

  it("历史回测与实时模式各自独立记忆 K 线周期", () => {
    localStorage.clear();
    saveActivePeriod("15", "backtest");
    saveActivePeriod("5", "live");
    expect(loadActivePeriod("backtest")).toBe("15");
    expect(loadActivePeriod("live")).toBe("5");
  });
});
