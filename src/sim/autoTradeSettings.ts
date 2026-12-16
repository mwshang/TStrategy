export interface AutoTradeSettings {
  securityId: string;
  baseQuantity: string;
  tradableQuantity: string;
  quantity: string;
  cash: string;
  direction: "both" | "forward" | "reverse";
  ruleChange: string;
  changeThreshold: string;
  ruleVolume: string;
  volumeMultiple: string;
  ruleDeviation: string;
  deviation: string;
  /** AND/OR combination of the enabled signal rules (single-group mode). */
  ruleLogic: "and" | "or";
  /** Custom entry rule groups, JSON encoded. */
  ruleGroups: string;
  /** Independent exit rule groups, JSON encoded. */
  exitRuleGroups: string;
  /** Adverse stop-loss (exit rule). */
  ruleStop: string;
  stopPercent: string;
  /** Forbid opening in the last N bars of each session. */
  ruleLate: string;
  lateBars: string;
  /** Legacy single entry window (HH:MM, inclusive). */
  ruleTime: string;
  timeFrom: string;
  timeTo: string;
  /** Multiple entry windows, "HH:MM~HH:MM;..." ("~-" means to session close). */
  entryWindows: string;
  /** Scheduled force-close windows, same encoding; empty by default. */
  exitWindows: string;
  /** Profit-protection exit rule. */
  ruleStagnation: string;
  stagnationStartBar: string;
  stagnationBars: string;
  /** Per-share price move in percent required to close a T leg, e.g. "1.5". */
  movePercent: string;
  maxCycles: string;
  maxHoldBars: string;
  demoCount: string;
  startPrice: string;
  volatility: string;
  seed: string;
}

export type RuleKindConfig = "change" | "volume" | "deviation" | "time" | "streak";
export interface RuleDefConfig {
  kind: RuleKindConfig;
  /** Percent for change/deviation/streak, multiple for volume. */
  threshold?: string;
  windows?: string;
  /** Consecutive bars for the streak rule. */
  bars?: number;
  /** K-line period used by the streak rule; absent means the active period. */
  period?: string;
}
export interface RuleGroupConfig {
  logic: "and" | "or";
  /** Custom display name; empty means "combination of the group's rules". */
  name?: string;
  /** UI-only fold state; persisted with the scoped params. */
  collapsed?: boolean;
  rules: RuleDefConfig[];
}

/** Fresh installs start with one AND group: single-bar change + volume. */
export function defaultRuleGroups(): RuleGroupConfig[] {
  return [
    {
      logic: "and",
      rules: [
        { kind: "change", threshold: "1.2" },
        { kind: "volume", threshold: "2" },
      ],
    },
  ];
}

/** Rule groups are stored as compact JSON in settings/param maps. */
export function encodeRuleGroups(groups: RuleGroupConfig[]): string {
  return JSON.stringify(
    groups.slice(0, 8).map((group) => ({
      logic: group.logic === "or" ? "or" : "and",
      ...(group.name?.trim() ? { name: group.name.trim() } : {}),
      ...(group.collapsed ? { collapsed: true } : {}),
      rules: (group.rules ?? [])
        .slice(0, 8)
        .filter((rule) => ["change", "volume", "deviation", "time", "streak"].includes(rule.kind))
        .map((rule) => ({
          kind: rule.kind,
          ...(rule.kind === "time"
            ? { windows: rule.windows ?? "09:38~-" }
            : rule.kind === "streak"
              ? { threshold: rule.threshold ?? "", bars: rule.bars ?? 3, ...(rule.period ? { period: rule.period } : {}) }
              : { threshold: rule.threshold ?? "" }),
        })),
    })),
  );
}

type LegacyRuleValues = {
  changeThreshold?: string;
  volumeMultiple?: string;
  deviation?: string;
  entryWindows?: string;
  ruleTime?: string;
  timeFrom?: string;
  timeTo?: string;
};

function legacyGroups(text: string, values: LegacyRuleValues): RuleGroupConfig[] {
  const groups: RuleGroupConfig[] = [];
  for (const part of text.split("|")) {
    const [logic, keys = ""] = part.split(":");
    if (logic !== "and" && logic !== "or") continue;
    const picked = keys.split(",");
    const rules: RuleDefConfig[] = [];
    if (picked.includes("c"))
      rules.push({ kind: "change", threshold: values.changeThreshold ?? "1.2" });
    if (picked.includes("v"))
      rules.push({ kind: "volume", threshold: values.volumeMultiple ?? "2" });
    if (picked.includes("d"))
      rules.push({ kind: "deviation", threshold: values.deviation ?? "0.5" });
    if (values.ruleTime === "1")
      rules.push({
        kind: "time",
        windows:
          values.entryWindows ||
          `${values.timeFrom || "09:38"}~${values.timeTo || "-"}`,
      });
    if (rules.length) groups.push({ logic, rules });
    if (groups.length >= 8) break;
  }
  return groups;
}

/** Decode rule groups, accepting both the new JSON format and the older
 * compact "and:c,v|or:d" format (migrated with the saved threshold values). */
export function parseRuleGroups(
  text: string,
  legacy: LegacyRuleValues = {},
): RuleGroupConfig[] {
  if (!text) return defaultRuleGroups();
  if (!text.trim().startsWith("[")) {
    const migrated = legacyGroups(text, legacy);
    return migrated.length ? migrated : defaultRuleGroups();
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return defaultRuleGroups();
    const groups: RuleGroupConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      const logic = candidate.logic === "or" ? "or" : "and";
      const name = typeof candidate.name === "string" ? candidate.name : undefined;
      const collapsed = candidate.collapsed === true;
      const rules: RuleDefConfig[] = [];
      if (Array.isArray(candidate.rules)) {
        for (const raw of candidate.rules) {
          if (!raw || typeof raw !== "object") continue;
          const rule = raw as Record<string, unknown>;
          if (!["change", "volume", "deviation", "time", "streak"].includes(String(rule.kind))) continue;
          const kind = rule.kind as RuleKindConfig;
          rules.push(
            kind === "time"
              ? { kind, windows: String(rule.windows ?? "09:38~-") }
              : kind === "streak"
                ? {
                    kind,
                    threshold: String(rule.threshold ?? "5"),
                    bars: Number(rule.bars) || 3,
                    ...(typeof rule.period === "string" ? { period: rule.period } : {}),
                  }
                : { kind, threshold: String(rule.threshold ?? "") },
          );
          if (rules.length >= 8) break;
        }
      }
      if (rules.length) groups.push({ logic, ...(name ? { name } : {}), ...(collapsed ? { collapsed } : {}), rules });
      if (groups.length >= 8) break;
    }
    return groups;
  } catch {
    return defaultRuleGroups();
  }
}

export type ExitRuleKindConfig = "move" | "exitTime" | "stagnation" | "stop" | "hold";
export interface ExitRuleDefConfig {
  kind: ExitRuleKindConfig;
  threshold?: string;
  windows?: string;
  startBar?: number;
  bars?: number;
}
export interface ExitGroupConfig {
  logic: "and" | "or";
  /** Custom display name; empty means "combination of the group's rules". */
  name?: string;
  /** UI-only fold state; persisted with the scoped params. */
  collapsed?: boolean;
  rules: ExitRuleDefConfig[];
}

/** Legacy exit switches used to seed the first exit-rule group on migration. */
type ExitLegacyValues = {
  movePercent?: string;
  exitWindows?: string;
  ruleStagnation?: string;
  stagnationStartBar?: string;
  stagnationBars?: string;
  ruleStop?: string;
  stopPercent?: string;
  maxHoldBars?: string;
};

/** Fresh installs: one OR group with take-profit and adverse stop. */
export function defaultExitGroups(): ExitGroupConfig[] {
  return [
    {
      logic: "or",
      rules: [
        { kind: "move", threshold: "1.5" },
        { kind: "stop", threshold: "1" },
      ],
    },
  ];
}

export function encodeExitGroups(groups: ExitGroupConfig[]): string {
  return JSON.stringify(
    groups.slice(0, 8).map((group) => ({
      logic: group.logic === "or" ? "or" : "and",
      ...(group.name?.trim() ? { name: group.name.trim() } : {}),
      ...(group.collapsed ? { collapsed: true } : {}),
      rules: (group.rules ?? [])
        .slice(0, 8)
        .filter((rule) => ["move", "exitTime", "stagnation", "stop", "hold"].includes(rule.kind))
        .map((rule) => ({
          kind: rule.kind,
          ...(rule.kind === "exitTime"
            ? { windows: rule.windows ?? "14:45~-" }
            : rule.kind === "stagnation"
              ? { startBar: rule.startBar ?? 1, bars: rule.bars ?? 3 }
              : rule.kind === "hold"
                ? { bars: rule.bars ?? 4 }
                : { threshold: rule.threshold ?? "" }),
        })),
    })),
  );
}

function legacyExitGroups(values: ExitLegacyValues): ExitGroupConfig[] {
  const rules: ExitRuleDefConfig[] = [
    { kind: "move", threshold: values.movePercent || "1.5" },
  ];
  if (values.exitWindows) rules.push({ kind: "exitTime", windows: values.exitWindows });
  if (values.ruleStagnation === "1")
    rules.push({
      kind: "stagnation",
      startBar: Number(values.stagnationStartBar) || 1,
      bars: Number(values.stagnationBars) || 3,
    });
  if (values.ruleStop === "1")
    rules.push({ kind: "stop", threshold: values.stopPercent || "1" });
  const hold = Number(values.maxHoldBars) || 0;
  if (hold > 0) rules.push({ kind: "hold", bars: hold });
  return [{ logic: "or", rules }];
}

/** Decode exit rule groups; empty text migrates the legacy exit switches. */
export function parseExitGroups(
  text: string,
  legacy: ExitLegacyValues = {},
): ExitGroupConfig[] {
  if (!text) return legacyExitGroups(legacy);
  if (!text.trim().startsWith("[")) return legacyExitGroups(legacy);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return legacyExitGroups(legacy);
    const groups: ExitGroupConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      const name = typeof candidate.name === "string" ? candidate.name : undefined;
      const collapsed = candidate.collapsed === true;
      const rules: ExitRuleDefConfig[] = [];
      if (Array.isArray(candidate.rules)) {
        for (const raw of candidate.rules) {
          if (!raw || typeof raw !== "object") continue;
          const rule = raw as Record<string, unknown>;
          const kind = String(rule.kind);
          if (!["move", "exitTime", "stagnation", "stop", "hold"].includes(kind)) continue;
          if (kind === "exitTime")
            rules.push({ kind: "exitTime", windows: String(rule.windows ?? "14:45~-") });
          else if (kind === "stagnation")
            rules.push({
              kind: "stagnation",
              startBar: Number(rule.startBar) || 1,
              bars: Number(rule.bars) || 3,
            });
          else if (kind === "hold")
            rules.push({ kind: "hold", bars: Number(rule.bars) || 4 });
          else rules.push({ kind: kind as ExitRuleKindConfig, threshold: String(rule.threshold ?? "") });
          if (rules.length >= 8) break;
        }
      }
      if (rules.length)
        groups.push({
          logic: candidate.logic === "or" ? "or" : "and",
          ...(name ? { name } : {}),
          ...(collapsed ? { collapsed } : {}),
          rules,
        });
      if (groups.length >= 8) break;
    }
    return groups.length ? groups : legacyExitGroups(legacy);
  } catch {
    return legacyExitGroups(legacy);
  }
}

const KEY = "t-calculator.autotrade.v1";

export function autoTradeDefaults(firstId = "sh510300"): AutoTradeSettings {
  return {
    securityId: firstId,
    baseQuantity: "1000",
    tradableQuantity: "1000",
    quantity: "500",
    cash: "50000",
    direction: "both",
    ruleChange: "1",
    changeThreshold: "1.2",
    ruleVolume: "1",
    volumeMultiple: "2",
    ruleDeviation: "1",
    deviation: "0.5",
    ruleLogic: "and",
    ruleGroups: encodeRuleGroups(defaultRuleGroups()),
    exitRuleGroups: encodeExitGroups(defaultExitGroups()),
    ruleStop: "1",
    stopPercent: "1",
    ruleLate: "1",
    lateBars: "4",
    ruleTime: "0",
    timeFrom: "09:38",
    timeTo: "15:00",
    entryWindows: "",
    exitWindows: "",
    ruleStagnation: "0",
    stagnationStartBar: "1",
    stagnationBars: "3",
    movePercent: "1.5",
    maxCycles: "0",
    maxHoldBars: "0",
    demoCount: "240",
    startPrice: "10.00",
    volatility: "0.004",
    seed: "20261214",
  };
}

export function loadAutoTradeSettings(): AutoTradeSettings {
  const defaults = autoTradeDefaults();
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<AutoTradeSettings>;
    const next: Record<string, string> = { ...defaults };
    for (const key of Object.keys(defaults) as (keyof AutoTradeSettings)[]) {
      const value = parsed[key];
      if (typeof value === "string") next[key] = value;
    }
    // Legacy absolute thresholds (minNetProfit / perShareMove in yuan) cannot be
    // converted to a percent without a reference price, so the 1.5% default
    // stays in place when no movePercent has been saved yet.
    for (const key of ["ruleChange", "ruleVolume", "ruleDeviation", "ruleTime", "ruleStagnation", "ruleStop", "ruleLate"] as const) {
      next[key] = next[key] === "1" ? "1" : "0";
    }
    if (next.ruleLogic !== "and" && next.ruleLogic !== "or") next.ruleLogic = defaults.ruleLogic;
    if (typeof parsed.ruleGroups === "string")
      next.ruleGroups = encodeRuleGroups(parseRuleGroups(parsed.ruleGroups, next));
    next.exitRuleGroups = encodeExitGroups(parseExitGroups(next.exitRuleGroups, next));
    if (["both", "forward", "reverse"].includes(next.direction))
      return next as unknown as AutoTradeSettings;
    return defaults;
  } catch {
    return defaults;
  }
}

export function saveAutoTradeSettings(settings: AutoTradeSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* Local storage may be unavailable; simulation still works in memory. */
  }
}

/** 策略参数按「证券 + K线周期」隔离；数据源类参数仍全局共用。 */
export interface PeriodParams {
  baseQuantity: string;
  tradableQuantity: string;
  quantity: string;
  direction: AutoTradeSettings["direction"];
  ruleChange: string;
  changeThreshold: string;
  ruleVolume: string;
  volumeMultiple: string;
  ruleDeviation: string;
  deviation: string;
  /** AND/OR combination of the enabled signal rules (single-group mode). */
  ruleLogic: "and" | "or";
  /** Custom entry rule groups, JSON encoded. */
  ruleGroups: string;
  /** Independent exit rule groups, JSON encoded. */
  exitRuleGroups: string;
  /** Adverse stop-loss (exit rule). */
  ruleStop: string;
  stopPercent: string;
  /** Forbid opening in the last N bars of each session. */
  ruleLate: string;
  lateBars: string;
  /** Legacy single entry window (HH:MM, inclusive). */
  ruleTime: string;
  timeFrom: string;
  timeTo: string;
  /** Multiple entry windows, "HH:MM~HH:MM;..." ("~-" means to session close). */
  entryWindows: string;
  /** Scheduled force-close windows, same encoding; empty by default. */
  exitWindows: string;
  /** Profit-protection exit rule. */
  ruleStagnation: string;
  stagnationStartBar: string;
  stagnationBars: string;
  /** Per-share price move in percent required to close a T leg, e.g. "1.5". */
  movePercent: string;
  maxCycles: string;
  maxHoldBars: string;
}

const SCOPES_KEY = "t-calculator.autotrade.scopes.v1";
const LEGACY_PERIODS_KEY = "t-calculator.autotrade.periods.v1";
const ACTIVE_PERIOD_KEY = "t-calculator.autotrade.period.v1";
const PERIODS = /^(1|5|15|30|60|day)$/;
export const DEFAULT_PERIOD = "5";

/** Composite storage key: one param set per security AND K-line period. */
export function scopeKey(securityId: string, period: string): string {
  return `${securityId}|${period}`;
}

/** Fields added after the first scoped-param format; old saves keep defaults. */
const OPTIONAL_FIELDS = new Set<keyof PeriodParams>([
  "ruleLogic", "ruleGroups", "exitRuleGroups", "ruleStop", "stopPercent", "ruleLate", "lateBars",
  "ruleTime", "timeFrom", "timeTo",
  "entryWindows", "exitWindows", "ruleStagnation", "stagnationStartBar", "stagnationBars",
]);

/** Parse and validate a stored params map (keys are scope or legacy period keys). */
function parseParamsMap(raw: string): Record<string, PeriodParams> {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object") return {};
  const result: Record<string, PeriodParams> = {};
  const template = periodParamsFrom(autoTradeDefaults());
  for (const [key, value] of Object.entries(parsed)) {
    if (!value || typeof value !== "object") continue;
    const candidate = value as Record<string, unknown>;
    const params = { ...template };
    let valid = true;
    for (const field of Object.keys(template) as (keyof PeriodParams)[]) {
      const v = candidate[field];
      if (typeof v !== "string") {
        if (OPTIONAL_FIELDS.has(field)) continue;
        valid = false;
        break;
      }
      params[field] = v as never;
    }
    if (params.ruleLogic !== "and" && params.ruleLogic !== "or")
      params.ruleLogic = template.ruleLogic;
    params.ruleGroups = encodeRuleGroups(parseRuleGroups(params.ruleGroups, params));
    params.exitRuleGroups = encodeExitGroups(parseExitGroups(params.exitRuleGroups, params));
    if (valid && ["both", "forward", "reverse"].includes(params.direction))
      result[key] = params;
  }
  return result;
}

/**
 * Read the composite-key map. On first access, migrate the old period-only
 * map using the security that was active when those params were saved.
 */
function readScopeMap(): Record<string, PeriodParams> {
  try {
    let raw = localStorage.getItem(SCOPES_KEY);
    if (!raw) {
      const legacy = localStorage.getItem(LEGACY_PERIODS_KEY);
      if (!legacy) return {};
      const securityId = loadAutoTradeSettings().securityId;
      const old = parseParamsMap(legacy);
      const migrated: Record<string, PeriodParams> = {};
      for (const [period, params] of Object.entries(old)) {
        if (PERIODS.test(period)) migrated[scopeKey(securityId, period)] = params;
      }
      localStorage.setItem(SCOPES_KEY, JSON.stringify(migrated));
      raw = JSON.stringify(migrated);
    }
    return parseParamsMap(raw);
  } catch {
    return {};
  }
}

/** 读取某证券某周期保存的参数；未保存过返回 null。 */
export function loadScopeParams(
  securityId: string,
  period: string,
): PeriodParams | null {
  return readScopeMap()[scopeKey(securityId, period)] ?? null;
}

export function saveScopeParams(
  securityId: string,
  period: string,
  params: PeriodParams,
): void {
  try {
    const map = readScopeMap();
    map[scopeKey(securityId, period)] = params;
    localStorage.setItem(SCOPES_KEY, JSON.stringify(map));
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}

export function loadActivePeriod(): string {
  try {
    const value = localStorage.getItem(ACTIVE_PERIOD_KEY);
    return value && PERIODS.test(value) ? value : DEFAULT_PERIOD;
  } catch {
    return DEFAULT_PERIOD;
  }
}

export function saveActivePeriod(period: string): void {
  try {
    if (PERIODS.test(period)) localStorage.setItem(ACTIVE_PERIOD_KEY, period);
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}

export function periodParamsFrom(settings: AutoTradeSettings): PeriodParams {
  return {
    baseQuantity: settings.baseQuantity,
    tradableQuantity: settings.tradableQuantity,
    quantity: settings.quantity,
    direction: settings.direction,
    ruleChange: settings.ruleChange,
    changeThreshold: settings.changeThreshold,
    ruleVolume: settings.ruleVolume,
    volumeMultiple: settings.volumeMultiple,
    ruleDeviation: settings.ruleDeviation,
    deviation: settings.deviation,
    ruleLogic: settings.ruleLogic,
    ruleGroups: settings.ruleGroups,
    exitRuleGroups: settings.exitRuleGroups,
    ruleStop: settings.ruleStop,
    stopPercent: settings.stopPercent,
    ruleLate: settings.ruleLate,
    lateBars: settings.lateBars,
    ruleTime: settings.ruleTime,
    timeFrom: settings.timeFrom,
    timeTo: settings.timeTo,
    entryWindows: settings.entryWindows,
    exitWindows: settings.exitWindows,
    ruleStagnation: settings.ruleStagnation,
    stagnationStartBar: settings.stagnationStartBar,
    stagnationBars: settings.stagnationBars,
    movePercent: settings.movePercent,
    maxCycles: settings.maxCycles,
    maxHoldBars: settings.maxHoldBars,
  };
}

export function applyPeriodParams(
  settings: AutoTradeSettings,
  params: PeriodParams,
): void {
  settings.baseQuantity = params.baseQuantity;
  settings.tradableQuantity = params.tradableQuantity;
  settings.quantity = params.quantity;
  settings.direction = params.direction;
  settings.ruleChange = params.ruleChange;
  settings.changeThreshold = params.changeThreshold;
  settings.ruleVolume = params.ruleVolume;
  settings.volumeMultiple = params.volumeMultiple;
  settings.ruleDeviation = params.ruleDeviation;
  settings.deviation = params.deviation;
  settings.ruleLogic = params.ruleLogic;
  settings.ruleGroups = params.ruleGroups;
  settings.exitRuleGroups = params.exitRuleGroups;
  settings.ruleStop = params.ruleStop;
  settings.stopPercent = params.stopPercent;
  settings.ruleLate = params.ruleLate;
  settings.lateBars = params.lateBars;
  settings.ruleTime = params.ruleTime;
  settings.timeFrom = params.timeFrom;
  settings.timeTo = params.timeTo;
  settings.entryWindows = params.entryWindows;
  settings.exitWindows = params.exitWindows;
  settings.ruleStagnation = params.ruleStagnation;
  settings.stagnationStartBar = params.stagnationStartBar;
  settings.stagnationBars = params.stagnationBars;
  settings.movePercent = params.movePercent;
  settings.maxCycles = params.maxCycles;
  settings.maxHoldBars = params.maxHoldBars;
}
