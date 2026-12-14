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
  /** Per-share price move (yuan) required to close a T leg; profit scales with quantity. */
  perShareMove: string;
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
    perShareMove: "0.05",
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
    // Migrate legacy absolute net-profit threshold into a per-share move:
    // old yuan threshold / per-T quantity ≈ equivalent per-share price move.
    const legacy = (parsed as Record<string, unknown>).minNetProfit;
    if (typeof legacy === "string" && parsed.perShareMove === undefined) {
      const net = Number(legacy);
      const qty = Number(next.quantity);
      if (Number.isFinite(net) && Number.isFinite(qty) && qty > 0)
        next.perShareMove = (net / qty).toFixed(3);
    }
    for (const key of ["ruleChange", "ruleVolume", "ruleDeviation"] as const) {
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

/** 策略参数按K线周期隔离；数据源类参数仍全局共用。 */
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
  /** Per-share price move (yuan) required to close a T leg; profit scales with quantity. */
  perShareMove: string;
  maxCycles: string;
  maxHoldBars: string;
}

const PERIODS_KEY = "t-calculator.autotrade.periods.v1";
const ACTIVE_PERIOD_KEY = "t-calculator.autotrade.period.v1";
export const DEFAULT_PERIOD = "5";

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
    perShareMove: settings.perShareMove,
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
  settings.perShareMove = params.perShareMove;
  settings.maxCycles = params.maxCycles;
  settings.maxHoldBars = params.maxHoldBars;
}

function readPeriodMap(): Record<string, PeriodParams> {
  try {
    const raw = localStorage.getItem(PERIODS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const result: Record<string, PeriodParams> = {};
    const template = periodParamsFrom(autoTradeDefaults());
    for (const [period, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const candidate = value as Record<string, unknown>;
      const params = { ...template };
      let valid = true;
      for (const key of Object.keys(template) as (keyof PeriodParams)[]) {
        const v = candidate[key];
        if (typeof v !== "string") {
          valid = false;
          break;
        }
        params[key] = v as never;
      }
      if (valid && ["both", "forward", "reverse"].includes(params.direction))
        result[period] = params;
    }
    return result;
  } catch {
    return {};
  }
}

/** 读取某周期保存的参数；未保存过返回 null，让调用方用当前值作为种子。 */
export function loadPeriodParams(period: string): PeriodParams | null {
  return readPeriodMap()[period] ?? null;
}

export function savePeriodParams(period: string, params: PeriodParams): void {
  try {
    const map = readPeriodMap();
    map[period] = params;
    localStorage.setItem(PERIODS_KEY, JSON.stringify(map));
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}

export function loadActivePeriod(): string {
  try {
    const value = localStorage.getItem(ACTIVE_PERIOD_KEY);
    return value && /^(1|5|15|30|60|day)$/.test(value) ? value : DEFAULT_PERIOD;
  } catch {
    return DEFAULT_PERIOD;
  }
}

export function saveActivePeriod(period: string): void {
  try {
    if (/^(1|5|15|30|60|day)$/.test(period))
      localStorage.setItem(ACTIVE_PERIOD_KEY, period);
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}
