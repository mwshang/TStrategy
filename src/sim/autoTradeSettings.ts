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

const KEY = "t-calculator.autotrade.v1";

export function autoTradeDefaults(firstId = "sh510300"): AutoTradeSettings {
  return {
    securityId: firstId,
    baseQuantity: "1000",
    tradableQuantity: "500",
    quantity: "100",
    cash: "50000",
    direction: "both",
    ruleChange: "1",
    changeThreshold: "2.5",
    ruleVolume: "1",
    volumeMultiple: "3",
    ruleDeviation: "0",
    deviation: "0.5",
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
    for (const key of ["ruleChange", "ruleVolume", "ruleDeviation", "ruleTime", "ruleStagnation"] as const) {
      next[key] = next[key] === "1" ? "1" : "0";
    }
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
