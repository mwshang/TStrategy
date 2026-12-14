import type { PricePoint } from "./sim/autoT";
import {
  KLINE_SOURCES,
  klineSourceLabel,
  klineUpstreamUrl,
  parseKlinePayload,
  sourceSupportsPeriod,
  type KlineSource,
} from "./klineSources";
import type { KlinePeriod } from "./klineSources";

export type { KlinePeriod, KlinePeriodOption, KlineSource } from "./klineSources";
export {
  KLINE_PERIODS,
  KLINE_SOURCES,
  isKlinePeriod,
  klinePeriodLabel,
  klineSourceLabel,
  parseKlinePayload,
  parseMinuteKline,
  sourceSupportsPeriod,
} from "./klineSources";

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

/**
 * Candidate URLs for one source. Dev builds try the same-origin Vite proxy
 * first (browser previews can block external hosts), then the real endpoint.
 * Packaged Tauri builds only try the upstream: there is no dev proxy there.
 */
export function klineRequestUrls(
  source: KlineSource,
  market: string,
  code: string,
  period: KlinePeriod,
  dev: boolean,
): string[] {
  const upstream = klineUpstreamUrl(source, market, code, period);
  if (!dev) return [upstream];
  const symbol = market + code;
  return [
    `/api/kline?source=${source}&symbol=${encodeURIComponent(symbol)}&period=${period}`,
    upstream,
  ];
}

export interface KlineFetchOptions {
  allSessions?: boolean;
  signal?: AbortSignal;
  /** Override source order; defaults to StockDataSource priority. */
  sources?: KlineSource[];
}

/** Fetch real klines, trying data sources in StockDataSource priority order. */
export async function fetchKlineWithSource(
  market: string,
  code: string,
  period: KlinePeriod,
  options: KlineFetchOptions = {},
): Promise<{ points: PricePoint[]; source: KlineSource }> {
  const symbol = market + code;
  const dev = Boolean(import.meta.env?.DEV);
  const errors: string[] = [];
  const sources = options.sources ?? KLINE_SOURCES.map((s) => s.value);
  for (const source of sources) {
    if (!sourceSupportsPeriod(source, period)) continue;
    for (const url of klineRequestUrls(source, market, code, period, dev)) {
      try {
        const response = await fetch(url, { signal: options.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        const points = parseKlinePayload(source, text, symbol, period);
        return {
          points: options.allSessions ? points : latestSession(points),
          source,
        };
      } catch (e) {
        if (options.signal?.aborted) throw e;
        errors.push(`${klineSourceLabel(source)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  throw new Error(errors.join(" / ") || "没有支持该周期的数据源");
}

/** Backward-compatible wrapper returning points only. */
export async function fetchKline(
  market: string,
  code: string,
  period: KlinePeriod,
  options: KlineFetchOptions = {},
): Promise<PricePoint[]> {
  return (await fetchKlineWithSource(market, code, period, options)).points;
}
