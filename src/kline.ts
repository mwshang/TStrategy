import type { PricePoint } from "./sim/autoT";

/** A 股常用K线周期。分钟周期直连腾讯 mkline；日线走现有 fqkline 通道。 */
export type KlinePeriod = "1" | "5" | "15" | "30" | "60" | "day";

export interface KlinePeriodOption {
  value: KlinePeriod;
  label: string;
  /** Expected sample count per trading day, used to scale the demo series. */
  barsPerDay: number;
}

export const KLINE_PERIODS: KlinePeriodOption[] = [
  { value: "1", label: "1分钟", barsPerDay: 240 },
  { value: "5", label: "5分钟", barsPerDay: 48 },
  { value: "15", label: "15分钟", barsPerDay: 16 },
  { value: "30", label: "30分钟", barsPerDay: 8 },
  { value: "60", label: "60分钟", barsPerDay: 4 },
  { value: "day", label: "日线", barsPerDay: 1 },
];

export function isKlinePeriod(value: string): value is KlinePeriod {
  return KLINE_PERIODS.some((p) => p.value === value);
}

export function klinePeriodLabel(value: KlinePeriod): string {
  return KLINE_PERIODS.find((p) => p.value === value)?.label ?? value;
}

function numeric(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))
    return String(Number(v));
  return null;
}

function formatBarTime(raw: string, period: KlinePeriod): string {
  // Minute bars: "202612141105"; daily bars: "2026-12-14".
  // Keep the day prefix so bars can be split into independent sessions.
  if (raw.includes("-")) return `${raw.slice(5, 7)}/${raw.slice(8, 10)}`;
  const day = `${raw.slice(4, 6)}/${raw.slice(6, 8)}`;
  const hh = raw.slice(8, 10);
  const mm = raw.slice(10, 12);
  return period === "day" ? day : `${day} ${hh}:${mm}`;
}

/**
 * Parse Tencent minute-kline payload into price points.
 * Each bar row: [time, open, close, high, low, volume, {}, turnover].
 * The close price is the traded price; high/low keep the shape for the VWAP line.
 */
export function parseMinuteKline(
  payload: unknown,
  symbol: string,
  period: KlinePeriod,
): PricePoint[] {
  const root = payload as Record<string, unknown> | null;
  if (!root || root.code !== 0) throw new Error("行情服务返回异常");
  const data = (root.data as Record<string, unknown> | undefined)?.[symbol] as
    | Record<string, unknown>
    | undefined;
  if (!data) throw new Error("该证券暂无K线数据");
  const key = period === "day" ? "day" : `m${period}`;
  const rows = (data[key] ?? data.qfqday ?? data.day) as unknown[] | undefined;
  if (!Array.isArray(rows) || !rows.length) throw new Error("该周期暂无K线数据");

  const points: PricePoint[] = [];
  let cumVolume = 0;
  let cumAmount = 0;
  let activeDay = "";
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const rawTime = row[0];
    const time =
      typeof rawTime === "string" || typeof rawTime === "number"
        ? String(rawTime)
        : "";
    const close = numeric(row[2]);
    const volume = numeric(row[5]);
    if (!time || !close || !volume) continue;
    const day = time.includes("-") ? time.slice(0, 10) : time.slice(0, 8);
    // VWAP and volume reset at each trading day boundary.
    if (day !== activeDay) {
      activeDay = day;
      cumVolume = 0;
      cumAmount = 0;
    }
    const vol = Number(volume);
    cumVolume += vol;
    // Engine converts cumulative volume (手) to shares via ×100; turnover must
    // use the same share basis so VWAP lands on the real price scale.
    cumAmount += vol * 100 * Number(close);
    points.push({
      time: formatBarTime(time, period),
      price: close,
      volume: String(cumVolume),
      amount: cumAmount.toFixed(2),
    });
  }
  if (!points.length) throw new Error("该周期K线数据格式异常");
  return points;
}

/** Split a multi-day series into independent trading-day sessions. */
export function splitByTradingDay(points: PricePoint[]): PricePoint[][] {
  const sessions: PricePoint[][] = [];
  let activeDay = "";
  for (const p of points) {
    // time is "MM/DD HH:MM" or "MM/DD" for daily bars.
    const day = p.time.slice(0, 5);
    if (day !== activeDay) {
      activeDay = day;
      sessions.push([]);
    }
    sessions[sessions.length - 1].push(p);
  }
  return sessions;
}

/**
 * Pick a single session for strategy backtesting. Cross-day series would
 * otherwise create fake overnight gaps in a day-trading (做T) simulation.
 */
export function latestSession(points: PricePoint[]): PricePoint[] {
  const sessions = splitByTradingDay(points).filter((s) => s.length > 1);
  return sessions[sessions.length - 1] ?? points;
}

/** Upstream Tencent endpoint for a symbol and period. */
export function klineUpstreamUrl(market: string, code: string, period: KlinePeriod): string {
  const symbol = market + code;
  return period === "day"
    ? `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,320,qfq`
    : `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${symbol},m${period},,320`;
}

/**
 * Candidate URLs in priority order. Dev builds try the same-origin Vite proxy
 * first (browser previews can block external hosts), then the real endpoint.
 */
export function klineRequestUrls(
  market: string,
  code: string,
  period: KlinePeriod,
  dev: boolean,
): string[] {
  const symbol = market + code;
  const proxy = `/api/kline?symbol=${encodeURIComponent(symbol)}&period=${period}`;
  const upstream = klineUpstreamUrl(market, code, period);
  return dev ? [proxy, upstream] : [upstream, proxy];
}

/** Fetch real minute/daily klines, with a same-origin fallback in dev mode. */
export async function fetchKline(
  market: string,
  code: string,
  period: KlinePeriod,
  options: { allSessions?: boolean; signal?: AbortSignal } = {},
): Promise<PricePoint[]> {
  const symbol = market + code;
  const dev = Boolean(import.meta.env?.DEV);
  let lastError: unknown;
  for (const url of klineRequestUrls(market, code, period, dev)) {
    try {
      const response = await fetch(url, { signal: options.signal });
      if (!response.ok) throw new Error(`行情服务返回 HTTP ${response.status}`);
      const payload = await response.json();
      const points = parseMinuteKline(payload, symbol, period);
      return options.allSessions ? points : latestSession(points);
    } catch (e) {
      if (options.signal?.aborted) throw e;
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("行情获取失败");
}
