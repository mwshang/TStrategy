export interface AutoTradeSettings {
  securityId: string;
  baseQuantity: string;
  quantity: string;
  cash: string;
  direction: "both" | "forward" | "reverse";
  deviation: string;
  minNetProfit: string;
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
    quantity: "100",
    cash: "50000",
    direction: "both",
    deviation: "0.5",
    minNetProfit: "10",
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
