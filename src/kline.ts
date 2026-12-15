import type { PricePoint } from "./sim/autoT";
import {
  KLINE_PERIODS,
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
 * Global indices of the last bar of every trading-day session (the final
 * entry is always points.length - 1). Used to give the engine per-day
 * boundaries for intraday 做T backtests.
 */
export function sessionEndIndices(points: PricePoint[]): number[] {
  const ends: number[] = [];
  let cursor = 0;
  for (const session of splitByTradingDay(points)) {
    cursor += session.length;
    ends.push(cursor - 1);
  }
  return ends;
}

/**
 * Whether the latest trading day has been fully traded through the close.
 * An in-progress session (e.g. data fetched at 10:45) must not be treated as
 * a closing bar, otherwise an open 做T leg gets force-closed too early.
 */
export function lastSessionComplete(points: PricePoint[], period: KlinePeriod): boolean {
  if (period === "day" || !points.length) return true;
  const ends = sessionEndIndices(points);
  const start = ends.length > 1 ? ends[ends.length - 2] + 1 : 0;
  const bars = points.slice(start);
  const hhmm = (bars[bars.length - 1]?.time ?? "").slice(-5);
  // A-share closing auction runs 14:57–15:00; bars at 15:00 (or the last
  // minute bars) mean the session has ended.
  if (hhmm >= "14:55" && hhmm <= "15:00") return true;
  const expected = KLINE_PERIODS.find((p) => p.value === period)?.barsPerDay ?? 0;
  return expected > 0 && bars.length >= expected;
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
 * Latest session together with a seed from the previous session's last bar.
 * The seed lets the first bar of a session compute change/volume signals
 * against yesterday's close/volume (e.g. 9:45 vs previous 15:00).
 */
export function latestSessionWithSeed(points: PricePoint[]): {
  points: PricePoint[];
  seed?: { price: string; volume?: string };
} {
  const sessions = splitByTradingDay(points).filter((s) => s.length > 1);
  const chosen = sessions[sessions.length - 1] ?? points;
  const previous = sessions[sessions.length - 2];
  if (!previous?.length) return { points: chosen };
  const last = previous[previous.length - 1];
  const before = previous[previous.length - 2];
  let volume: string | undefined;
  if (before?.volume && last.volume) {
    const inc = Number(last.volume) - Number(before.volume);
    if (inc > 0) volume = String(inc);
  }
  return { points: chosen, seed: { price: last.price, volume } };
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

export interface KlineWindow {
  /** Number of bars returned by the upstream source. */
  totalBars: number;
  /** Number of trading days present in that response. */
  sessions: number;
  /** First and last bar of the full response. */
  from: string;
  to: string;
  /** Bars actually used for the backtest. */
  usedBars: number;
  usedFrom: string;
  usedTo: string;
  /** Number of independent intraday sessions actually backtested. */
  usedSessions: number;
  /** Last-bar indices of each session except the final one (engine sessionEnds). */
  sessionEnds: number[];
  /** Previous session's last bar, used as the seed for bar 1. */
  seedTime?: string;
  /** False when the latest session is still trading (no 15:00 close yet). */
  lastSessionComplete: boolean;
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
): Promise<{
  points: PricePoint[];
  source: KlineSource;
  seed?: { price: string; volume?: string };
  window: KlineWindow;
}> {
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
        const sessionGroups = splitByTradingDay(points).filter((s) => s.length > 1);
        const previous = sessionGroups[sessionGroups.length - 2];
        const ends = sessionEndIndices(points);
        const range: KlineWindow = {
          totalBars: points.length,
          sessions: sessionGroups.length,
          from: points[0]?.time ?? "—",
          to: points[points.length - 1]?.time ?? "—",
          usedBars: 0,
          usedFrom: "—",
          usedTo: "—",
          usedSessions: 1,
          sessionEnds: [],
          lastSessionComplete: lastSessionComplete(points, period),
        };
        if (options.allSessions) {
          range.usedBars = points.length;
          range.usedFrom = range.from;
          range.usedTo = range.to;
          // Daily bars are one bar per day: no intraday session to close out.
          if (period !== "day" && ends.length > 1) {
            range.usedSessions = ends.length;
            range.sessionEnds = ends.slice(0, -1);
          }
          return { points, source, window: range };
        }
        const { points: session, seed } = latestSessionWithSeed(points);
        range.usedBars = session.length;
        range.usedFrom = session[0]?.time ?? "—";
        range.usedTo = session[session.length - 1]?.time ?? "—";
        range.seedTime = previous?.[previous.length - 1]?.time;
        return { points: session, source, seed, window: range };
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
