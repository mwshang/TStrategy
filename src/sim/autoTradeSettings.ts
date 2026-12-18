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
  /** Bars after an open before another open is allowed. Default "1". */
  openCooldownBars: string;
  demoCount: string;
  startPrice: string;
  volatility: string;
  seed: string;
  /** 回测/实时K线数据源：auto / eastmoney / sina / tencent / chart。 */
  klineProvider: string;
  /** 首次读取的K线根数，默认 1000。之后的刷新只取最新一根再合并。 */
  klineLength: string;
}

export type RuleScopeConfig = "entry" | "exit" | "both";
export type EntryRuleKindConfig = "change" | "volume" | "deviation" | "time" | "streak" | "deadline";
export type ExitRuleKindConfig = "move" | "profit" | "exitTime" | "stagnation" | "stop" | "hold" | "holdDays";
export type RuleKindConfig = EntryRuleKindConfig | ExitRuleKindConfig;
export const RULE_KINDS: RuleKindConfig[] = [
  "change", "volume", "deviation", "time", "streak", "deadline",
  "move", "profit", "exitTime", "stagnation", "stop", "hold", "holdDays",
];
const EXIT_ONLY_KINDS: RuleKindConfig[] = ["move", "profit", "exitTime", "stagnation", "stop", "hold", "holdDays"];
const RULE_SCOPES: RuleScopeConfig[] = ["entry", "exit", "both"];
export function isExitOnlyKind(kind: RuleKindConfig): boolean {
  return EXIT_ONLY_KINDS.includes(kind);
}
export function ruleKindScope(kind: RuleKindConfig): "both" | "exit" {
  return isExitOnlyKind(kind) ? "exit" : "both";
}
/** A sub-rule's effective applicability; exit-only kinds are always exit. */
export function ruleTypeOf(rule: RuleDefConfig): RuleScopeConfig {
  if (isExitOnlyKind(rule.kind)) return "exit";
  return rule.type === "entry" || rule.type === "exit" || rule.type === "both"
    ? rule.type
    : "both";
}
function isRuleKind(value: string): value is RuleKindConfig {
  return (RULE_KINDS as string[]).includes(value);
}
export interface RuleDefConfig {
  kind: RuleKindConfig;
  /** Optional display name; empty means the kind's default label. */
  name?: string;
  /** Where this sub-rule applies: entry, exit, or both. */
  type?: RuleScopeConfig;
  /** Percent for change/deviation/streak/move/profit/stop, multiple for volume. */
  threshold?: string;
  windows?: string;
  /** Consecutive bars for streak/stagnation/hold, or calendar days for holdDays. */
  bars?: number;
  /** K-line period used by the streak rule; absent means the active period. */
  period?: string;
  /** First bar after opening at which stagnation starts counting. */
  startBar?: number;
  /** Stop rule: bars after open before adverse stop may trigger (default 1). */
  cooldownBars?: number;
  /** "HH:MM" force-close deadline for the entry-side deadline rule. */
  deadline?: string;
}
export interface RuleGroupConfig {
  logic: "and" | "or";
  /** Custom display name; empty means "combination of the composite's rules". */
  name?: string;
  /** Where this composite rule applies: entry, exit, or both. */
  type?: RuleScopeConfig;
  /** UI-only fold state; persisted with the scoped params. */
  collapsed?: boolean;
  /** Unchecked composites are kept in storage but not executed. Missing means enabled. */
  enabled?: boolean;
  rules: RuleDefConfig[];
}
export type ExitRuleDefConfig = RuleDefConfig;
export type ExitGroupConfig = RuleGroupConfig;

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

function encodeRuleDef(rule: RuleDefConfig): Record<string, unknown> {
  const kindDefault = ruleKindScope(rule.kind);
  const type = ruleTypeOf(rule);
  return {
    kind: rule.kind,
    ...(rule.name?.trim() ? { name: rule.name.trim() } : {}),
    ...(type !== kindDefault ? { type } : {}),
    ...(rule.kind === "time" || rule.kind === "exitTime"
      ? { windows: rule.windows ?? (rule.kind === "exitTime" ? "14:45~-" : "09:38~-") }
      : rule.kind === "deadline"
        ? { deadline: rule.deadline ?? "14:45" }
        : rule.kind === "stagnation"
        ? { startBar: rule.startBar ?? 1, bars: rule.bars ?? 3 }
        : rule.kind === "hold"
          ? { bars: rule.bars ?? 4 }
          : rule.kind === "holdDays"
            ? { bars: rule.bars ?? 5 }
          : rule.kind === "streak"
            ? {
                threshold: rule.threshold ?? "",
                bars: rule.bars ?? 3,
                ...(rule.period ? { period: rule.period } : {}),
              }
            : rule.kind === "stop"
              ? {
                  threshold: rule.threshold ?? "1",
                  cooldownBars: rule.cooldownBars ?? 2,
                }
              : { threshold: rule.threshold ?? "" }),
  };
}

function encodeGroupList(
  groups: RuleGroupConfig[],
  defaultContext: "entry" | "exit",
): string {
  return JSON.stringify(
    groups.slice(0, 8).map((group) => {
      const type =
        group.type && RULE_SCOPES.includes(group.type) ? group.type : defaultContext;
      return {
        logic: group.logic === "or" ? "or" : "and",
        ...(group.name?.trim() ? { name: group.name.trim() } : {}),
        ...(type !== defaultContext ? { type } : {}),
        ...(group.collapsed ? { collapsed: true } : {}),
        ...(group.enabled === false ? { enabled: false } : {}),
        rules: (group.rules ?? [])
          .slice(0, 8)
          .filter((rule) => isRuleKind(rule.kind))
          .map(encodeRuleDef),
      };
    }),
  );
}

/** Composite rule groups are stored as compact JSON in settings/param maps. */
export function encodeRuleGroups(groups: RuleGroupConfig[]): string {
  return encodeGroupList(groups, "entry");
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

function parseRuleDef(raw: unknown): RuleDefConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const rule = raw as Record<string, unknown>;
  const kind = String(rule.kind);
  if (!isRuleKind(kind)) return null;
  const parsed: RuleDefConfig = { kind };
  if (typeof rule.name === "string" && rule.name.trim()) parsed.name = rule.name.trim();
  if (rule.type === "entry" || rule.type === "exit" || rule.type === "both")
    parsed.type = rule.type;
  if (kind === "time") parsed.windows = String(rule.windows ?? "09:38~-");
  else if (kind === "exitTime") parsed.windows = String(rule.windows ?? "14:45~-");
  else if (kind === "deadline") parsed.deadline = String(rule.deadline ?? "14:45");
  else if (kind === "streak") {
    parsed.threshold = String(rule.threshold ?? "5");
    parsed.bars = Number(rule.bars) || 3;
    if (typeof rule.period === "string" && rule.period) parsed.period = rule.period;
  } else if (kind === "stagnation") {
    parsed.startBar = Number(rule.startBar) || 1;
    parsed.bars = Number(rule.bars) || 3;
  } else if (kind === "hold") {
    parsed.bars = Number(rule.bars) || 4;
  } else if (kind === "holdDays") {
    parsed.bars = Number(rule.bars) || 5;
  } else if (kind === "stop") {
    parsed.threshold = String(rule.threshold ?? "1");
    const cd = Number(rule.cooldownBars);
    parsed.cooldownBars = Number.isInteger(cd) && cd >= 0 && cd <= 16 ? cd : 2;
  } else {
    parsed.threshold = String(rule.threshold ?? "");
  }
  return parsed;
}

function parseGroupArray(text: string): RuleGroupConfig[] | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return null;
    const groups: RuleGroupConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      const rules: RuleDefConfig[] = [];
      if (Array.isArray(candidate.rules)) {
        for (const raw of candidate.rules) {
          const rule = parseRuleDef(raw);
          if (rule) rules.push(rule);
          if (rules.length >= 8) break;
        }
      }
      if (!rules.length) continue;
      const group: RuleGroupConfig = {
        logic: candidate.logic === "or" ? "or" : "and",
        rules,
      };
      if (typeof candidate.name === "string" && candidate.name.trim())
        group.name = candidate.name;
      if (candidate.type === "entry" || candidate.type === "exit" || candidate.type === "both")
        group.type = candidate.type;
      if (candidate.collapsed === true) group.collapsed = true;
      if (candidate.enabled === false) group.enabled = false;
      groups.push(group);
      if (groups.length >= 8) break;
    }
    return groups;
  } catch {
    return null;
  }
}

/** Decode composite rules, accepting both the new JSON format and the older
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
  const parsed = parseGroupArray(text);
  return parsed ?? defaultRuleGroups();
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
        { kind: "stop", threshold: "1", cooldownBars: 2 },
      ],
    },
  ];
}

export function encodeExitGroups(groups: ExitGroupConfig[]): string {
  return encodeGroupList(groups, "exit");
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

/** Decode exit composite rules; empty/malformed text migrates legacy switches.
 * An explicit empty array ("[]") stays empty (the user removed every rule). */
export function parseExitGroups(
  text: string,
  legacy: ExitLegacyValues = {},
): ExitGroupConfig[] {
  if (!text) return legacyExitGroups(legacy);
  if (!text.trim().startsWith("[")) return legacyExitGroups(legacy);
  const parsed = parseGroupArray(text);
  return parsed ?? legacyExitGroups(legacy);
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
  openCooldownBars: "1",
  demoCount: "240",
    startPrice: "10.00",
    volatility: "0.004",
    seed: "20261214",
    klineProvider: "auto",
    klineLength: "1000",
  };
}

export const DEFAULT_KLINE_LENGTH = 1000;

/** 把设置里的K线长度收成 1 到 10000 的整数。无效时用默认 1000。 */
export function normalizeKlineLength(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_KLINE_LENGTH;
  return Math.min(10000, Math.max(1, Math.floor(n)));
}

const STOP_COOLDOWN_DEFAULT_KEY = "t-calculator.autotrade.stop-cooldown-default.v2";

function rewriteGroupCooldown(text: string, parse: (value: string) => RuleGroupConfig[], encode: (groups: RuleGroupConfig[]) => string): string {
  const groups = parse(text);
  let dirty = false;
  for (const group of groups) {
    for (const rule of group.rules) {
      if (rule.kind !== "stop") continue;
      if (rule.cooldownBars == null || rule.cooldownBars === 1) {
        rule.cooldownBars = 2;
        dirty = true;
      }
    }
  }
  return dirty ? encode(groups) : text;
}

/** 上一版逆向止损冷却默认 1 根；首次读取时升为 2，之后保留用户自己改过的值。 */
export function migrateStopCooldownDefault(): void {
  try {
    if (localStorage.getItem(STOP_COOLDOWN_DEFAULT_KEY) === "1") return;
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.exitRuleGroups === "string")
        parsed.exitRuleGroups = rewriteGroupCooldown(
          parsed.exitRuleGroups,
          (value) => parseExitGroups(value),
          encodeExitGroups,
        );
      if (typeof parsed.ruleGroups === "string")
        parsed.ruleGroups = rewriteGroupCooldown(parsed.ruleGroups, parseRuleGroups, encodeRuleGroups);
      localStorage.setItem(KEY, JSON.stringify(parsed));
    }
    for (const mapKey of [SCOPES_KEY, LIVE_SCOPES_KEY]) {
      const mapRaw = localStorage.getItem(mapKey);
      if (!mapRaw) continue;
      const map = JSON.parse(mapRaw) as Record<string, Record<string, unknown>>;
      for (const params of Object.values(map)) {
        if (!params || typeof params !== "object") continue;
        if (typeof params.exitRuleGroups === "string")
          params.exitRuleGroups = rewriteGroupCooldown(
            params.exitRuleGroups,
            (value) => parseExitGroups(value),
            encodeExitGroups,
          );
        if (typeof params.ruleGroups === "string")
          params.ruleGroups = rewriteGroupCooldown(
            params.ruleGroups,
            parseRuleGroups,
            encodeRuleGroups,
          );
      }
      localStorage.setItem(mapKey, JSON.stringify(map));
    }
    localStorage.setItem(STOP_COOLDOWN_DEFAULT_KEY, "1");
  } catch {
    /* 存储不可用时沿用已解析的默认值。 */
  }
}

export function loadAutoTradeSettings(): AutoTradeSettings {
  migrateStopCooldownDefault();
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
    if (!["auto", "eastmoney", "sina", "tencent", "chart"].includes(next.klineProvider))
      next.klineProvider = defaults.klineProvider;
    next.klineLength = String(normalizeKlineLength(next.klineLength));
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
  openCooldownBars: string;
}

const SCOPES_KEY = "t-calculator.autotrade.scopes.v1";
const LIVE_SCOPES_KEY = "t-calculator.autotrade.live-scopes.v1";
const LEGACY_PERIODS_KEY = "t-calculator.autotrade.periods.v1";
/** 历史回测与实时模拟各自保存策略参数。 */
export type ParamMode = "backtest" | "live";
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
  "openCooldownBars", "maxHoldBars",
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
    if (!/^\d+$/.test(params.openCooldownBars))
      params.openCooldownBars = template.openCooldownBars;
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

function readStoredLiveScopeMap(): Record<string, PeriodParams> {
  try {
    const raw = localStorage.getItem(LIVE_SCOPES_KEY);
    return raw ? parseParamsMap(raw) : {};
  } catch {
    return {};
  }
}

function readLiveScopeMap(): Record<string, PeriodParams> {
  try {
    const raw = localStorage.getItem(LIVE_SCOPES_KEY);
    if (raw) return parseParamsMap(raw);
    const seeded = readScopeMap();
    localStorage.setItem(LIVE_SCOPES_KEY, JSON.stringify(seeded));
    return seeded;
  } catch {
    return {};
  }
}

/** 读取某证券某周期的参数。默认历史回测；实时模拟使用另一份存档。 */
export function loadScopeParams(
  securityId: string,
  period: string,
  mode: ParamMode = "backtest",
): PeriodParams | null {
  migrateStopCooldownDefault();
  const map = mode === "live" ? readLiveScopeMap() : readScopeMap();
  return map[scopeKey(securityId, period)] ?? null;
}

export function saveScopeParams(
  securityId: string,
  period: string,
  params: PeriodParams,
  mode: ParamMode = "backtest",
): void {
  try {
    const key = mode === "live" ? LIVE_SCOPES_KEY : SCOPES_KEY;
    const map = mode === "live" ? readLiveScopeMap() : readScopeMap();
    map[scopeKey(securityId, period)] = params;
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}

const LIVE_ACTIVE_PERIOD_KEY = "t-calculator.autotrade.period.live.v1";

export function loadActivePeriod(mode: ParamMode = "backtest"): string {
  try {
    if (mode === "live") {
      const liveValue = localStorage.getItem(LIVE_ACTIVE_PERIOD_KEY);
      if (liveValue && PERIODS.test(liveValue)) return liveValue;
    }
    const value = localStorage.getItem(ACTIVE_PERIOD_KEY);
    return value && PERIODS.test(value) ? value : DEFAULT_PERIOD;
  } catch {
    return DEFAULT_PERIOD;
  }
}

const STRATEGY_BACKUP_FORMAT = "t-calculator-strategy-params";
const SCOPE_KEY = /^(sh|sz)\d{6}\|(1|5|15|30|60|day)$/;

export interface StrategyParamBackup {
  format: typeof STRATEGY_BACKUP_FORMAT;
  version: 1;
  exportedAt: string;
  active?: { securityId: string; period: string; mode: ParamMode };
  periods?: { backtest?: string; live?: string };
  backtest: Record<string, PeriodParams>;
  live: Record<string, PeriodParams>;
}

function scopedParams(map: Record<string, PeriodParams>): Record<string, PeriodParams> {
  const result: Record<string, PeriodParams> = {};
  for (const [key, params] of Object.entries(map)) {
    if (SCOPE_KEY.test(key)) result[key] = params;
  }
  return result;
}

/** 导出全部已保存的回测/实时策略参数及各自周期。调用前应先把当前表单写回存档。 */
export function buildStrategyParamBackup(active?: StrategyParamBackup["active"]): StrategyParamBackup {
  return {
    format: STRATEGY_BACKUP_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(active ? { active } : {}),
    periods: {
      backtest: loadActivePeriod("backtest"),
      live: loadActivePeriod("live"),
    },
    backtest: scopedParams(readScopeMap()),
    live: scopedParams(readStoredLiveScopeMap()),
  };
}

export function parseStrategyParamBackup(raw: string): StrategyParamBackup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("策略参数文件无法读取");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("不是策略参数文件");
  const body = parsed as Record<string, unknown>;
  if (body.format !== STRATEGY_BACKUP_FORMAT) throw new Error("不是策略参数文件");
  const backtest = scopedParams(parseParamsMap(JSON.stringify(body.backtest ?? {})));
  const live = scopedParams(parseParamsMap(JSON.stringify(body.live ?? {})));
  if (!Object.keys(backtest).length && !Object.keys(live).length)
    throw new Error("策略参数文件里没有可导入的参数");
  const active = body.active;
  const activeRecord =
    active && typeof active === "object" ? (active as Record<string, unknown>) : null;
  const rawPeriods =
    body.periods && typeof body.periods === "object"
      ? (body.periods as Record<string, unknown>)
      : null;
  const periods: { backtest?: string; live?: string } = {};
  if (rawPeriods && typeof rawPeriods.backtest === "string" && PERIODS.test(rawPeriods.backtest)) {
    periods.backtest = rawPeriods.backtest;
  }
  if (rawPeriods && typeof rawPeriods.live === "string" && PERIODS.test(rawPeriods.live)) {
    periods.live = rawPeriods.live;
  }
  return {
    format: STRATEGY_BACKUP_FORMAT,
    version: 1,
    exportedAt: typeof body.exportedAt === "string" ? body.exportedAt : "",
    ...(activeRecord &&
    typeof activeRecord.securityId === "string" &&
    typeof activeRecord.period === "string" &&
    PERIODS.test(activeRecord.period) &&
    (activeRecord.mode === "backtest" || activeRecord.mode === "live")
      ? {
          active: {
            securityId: activeRecord.securityId,
            period: activeRecord.period,
            mode: activeRecord.mode,
          },
        }
      : {}),
    ...(periods.backtest || periods.live ? { periods } : {}),
    backtest,
    live,
  };
}

/** 解析导入文件针对当前模式/来源选项所对应的 K 线周期。 */
export function resolveImportedPeriod(
  backup: StrategyParamBackup,
  targetMode: ParamMode,
  sourceMode: "auto" | ParamMode = "auto",
): string | null {
  if (sourceMode === "backtest" || sourceMode === "live") {
    return (
      backup.periods?.[sourceMode] ??
      (backup.active?.mode === sourceMode ? backup.active.period : undefined) ??
      backup.active?.period ??
      null
    );
  }
  return backup.active?.period ?? backup.periods?.[targetMode] ?? null;
}

/** 导入时覆盖文件里出现的证券+周期，其余本机参数保留。 */
export function mergeStrategyParamBackup(backup: StrategyParamBackup): {
  backtest: number;
  live: number;
} {
  const backtest = readScopeMap();
  const live = readLiveScopeMap();
  let backtestCount = 0;
  let liveCount = 0;
  for (const [key, params] of Object.entries(backup.backtest)) {
    backtest[key] = params;
    backtestCount += 1;
  }
  for (const [key, params] of Object.entries(backup.live)) {
    live[key] = params;
    liveCount += 1;
  }
  localStorage.setItem(SCOPES_KEY, JSON.stringify(backtest));
  localStorage.setItem(LIVE_SCOPES_KEY, JSON.stringify(live));
  return { backtest: backtestCount, live: liveCount };
}

/**
 * 仅在「同一证券 + 同一K线周期」内解析导入后应应用到当前模式的参数；
 * 不跨证券、不跨周期混用。
 * sourceMode:
 * - "backtest": 强制使用文件中的回测参数覆盖当前模式
 * - "live": 强制使用文件中的实时参数覆盖当前模式
 * - "auto": 优先按文件导出模式或当前模式匹配，缺失时回退另一模式
 */
export function resolveImportedScopeParams(
  backup: StrategyParamBackup,
  securityId: string,
  period: string,
  targetMode: ParamMode,
  sourceMode: "auto" | ParamMode = "auto",
): { params: PeriodParams; fromMode: ParamMode } | null {
  const key = scopeKey(securityId, period);
  if (sourceMode === "backtest" || sourceMode === "live") {
    const picked = backup[sourceMode][key];
    return picked ? { params: picked, fromMode: sourceMode } : null;
  }
  const otherMode: ParamMode = targetMode === "live" ? "backtest" : "live";
  const sameBucket = backup[targetMode][key];
  const otherBucket = backup[otherMode][key];
  if (backup.active?.mode === otherMode && otherBucket) {
    return { params: otherBucket, fromMode: otherMode };
  }
  if (sameBucket) return { params: sameBucket, fromMode: targetMode };
  if (otherBucket) return { params: otherBucket, fromMode: otherMode };
  return null;
}

export function saveActivePeriod(period: string, mode: ParamMode = "backtest"): void {
  try {
    if (!PERIODS.test(period)) return;
    localStorage.setItem(mode === "live" ? LIVE_ACTIVE_PERIOD_KEY : ACTIVE_PERIOD_KEY, period);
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
    openCooldownBars: settings.openCooldownBars,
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
  settings.openCooldownBars = params.openCooldownBars || "1";
}
