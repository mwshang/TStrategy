import { invoke, isTauri } from "@tauri-apps/api/core";
import { barDayKey, type PricePoint } from "./sim/autoT";
import {
  KLINE_PERIODS,
  KLINE_SOURCES,
  klineSourceLabel,
  klineUpstreamUrls,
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
  klineSourceOrder,
  klineUpstreamUrls,
  parseKlinePayload,
  parseMinuteKline,
  sourceSupportsPeriod,
} from "./klineSources";

/** Split a multi-day series into independent trading-day sessions. */
export function splitByTradingDay(points: PricePoint[]): PricePoint[][] {
  const sessions: PricePoint[][] = [];
  let activeDay = "";
  for (const p of points) {
    // time is "YYYY/MM/DD HH:MM" or "YYYY/MM/DD"; legacy "MM/DD" still groups.
    const day = barDayKey(p.time);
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
  limit?: number,
): string[] {
  const upstream = klineUpstreamUrls(source, market, code, period, limit);
  if (!dev) return upstream;
  const symbol = market + code;
  const length = limit == null ? "" : `&limit=${Math.max(1, Math.floor(limit))}`;
  return [
    `/api/kline?source=${source}&symbol=${encodeURIComponent(symbol)}&period=${period}${length}`,
    ...upstream,
  ];
}

async function readKlineResponse(response: Response): Promise<string> {
  const text = await response.text();
  if (response.ok) return text;
  try {
    const payload = JSON.parse(text) as { msg?: unknown };
    if (typeof payload.msg === "string" && payload.msg)
      throw new Error(`HTTP ${response.status} ${payload.msg}`);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("HTTP ")) throw e;
  }
  throw new Error(`HTTP ${response.status}`);
}

async function readNativeKline(
  source: KlineSource,
  market: string,
  code: string,
  period: KlinePeriod,
  limit?: number,
): Promise<{ text?: string; error?: string }> {
  if (!isTauri()) return {};
  try {
    const payload =
      limit == null
        ? { source, market, code, period }
        : { source, market, code, period, limit };
    return { text: await invoke<string>("fetch_kline", payload) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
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
  /** 首次读取的K线根数。缺省时各数据源仍按接口上限读取。 */
  limit?: number;
}

interface CachedKline {
  limit: number;
  sourceKey: string;
  allSessions: boolean;
  source: KlineSource;
  full: PricePoint[];
}

const klineCache = new Map<string, CachedKline>();

/** 测试里切换用例时清掉增量缓存。 */
export function clearKlineFetchCache() {
  klineCache.clear();
}

function cacheKey(market: string, code: string, period: KlinePeriod) {
  return `${market}${code}|${period}`;
}

function sourceKeyOf(sources: KlineSource[]) {
  return sources.join(",");
}

/** 把最新一根合并进已有序列，并重算当日累计成交量。 */
export function mergeLatestKline(previous: PricePoint[], incoming: PricePoint[]): PricePoint[] {
  const bar = incoming[incoming.length - 1];
  if (!bar) return previous;
  if (!previous.length) return [rebuildDayTotals(bar)];
  const last = previous[previous.length - 1];
  if (bar.time < last.time) return previous;
  const base = bar.time === last.time ? previous.slice(0, -1) : previous;
  return [...base, rebuildDayTotals(bar, base[base.length - 1])];
}

function rebuildDayTotals(bar: PricePoint, prev?: PricePoint): PricePoint {
  const barVolume = bar.barVolume ?? bar.volume ?? "0";
  const barAmount = bar.barAmount ?? bar.amount;
  const sameDay = !!prev && barDayKey(prev.time) === barDayKey(bar.time);
  const volume =
    sameDay && prev?.volume
      ? String(Number((Number(prev.volume) + Number(barVolume)).toFixed(2)))
      : String(barVolume);
  const amount =
    sameDay && prev?.amount != null && barAmount != null
      ? (Number(prev.amount) + Number(barAmount)).toFixed(2)
      : barAmount;
  return {
    ...bar,
    barVolume: String(barVolume),
    volume,
    ...(amount != null ? { amount, barAmount: bar.barAmount ?? String(barAmount) } : {}),
  };
}

function presentKline(
  points: PricePoint[],
  source: KlineSource,
  period: KlinePeriod,
  allSessions: boolean,
): {
  points: PricePoint[];
  source: KlineSource;
  seed?: { price: string; volume?: string };
  window: KlineWindow;
} {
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
  if (allSessions) {
    range.usedBars = points.length;
    range.usedFrom = range.from;
    range.usedTo = range.to;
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
}

async function readSourceBars(
  source: KlineSource,
  market: string,
  code: string,
  period: KlinePeriod,
  limit: number | undefined,
  signal: AbortSignal | undefined,
  errors: string[],
): Promise<PricePoint[] | null> {
  const symbol = market + code;
  const dev = Boolean(import.meta.env?.DEV);
  const native = await readNativeKline(source, market, code, period, limit);
  if (native.error) errors.push(`${klineSourceLabel(source)}: ${native.error}`);
  const attempts: Array<() => Promise<string>> = [];
  if (native.text) attempts.push(async () => native.text!);
  for (const url of klineRequestUrls(source, market, code, period, dev, limit)) {
    attempts.push(async () => {
      const response = await fetch(url, { signal });
      return readKlineResponse(response);
    });
  }
  for (const read of attempts) {
    try {
      const text = await read();
      return parseKlinePayload(source, text, symbol, period);
    } catch (e) {
      if (signal?.aborted) throw e;
      errors.push(`${klineSourceLabel(source)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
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
  const errors: string[] = [];
  const sources = options.sources ?? KLINE_SOURCES.map((s) => s.value);
  const limit =
    options.limit == null || !Number.isFinite(options.limit)
      ? undefined
      : Math.max(1, Math.floor(options.limit));
  const key = cacheKey(market, code, period);
  const sourceKey = sourceKeyOf(sources);
  const cached = klineCache.get(key);
  const allSessions = options.allSessions === true;
  if (
    cached &&
    cached.limit === (limit ?? 0) &&
    cached.sourceKey === sourceKey &&
    cached.allSessions === allSessions &&
    cached.full.length &&
    sources.includes(cached.source) &&
    sourceSupportsPeriod(cached.source, period)
  ) {
    const latest = await readSourceBars(
      cached.source,
      market,
      code,
      period,
      1,
      options.signal,
      errors,
    );
    if (latest?.length) {
      let full = mergeLatestKline(cached.full, latest);
      if (limit && full.length > limit) full = full.slice(-limit);
      klineCache.set(key, { ...cached, full });
      return presentKline(full, cached.source, period, allSessions);
    }
  }
  for (const source of sources) {
    if (!sourceSupportsPeriod(source, period)) continue;
    const points = await readSourceBars(source, market, code, period, limit, options.signal, errors);
    if (!points?.length) continue;
    const full = limit && points.length > limit ? points.slice(-limit) : points;
    klineCache.set(key, {
      limit: limit ?? 0,
      sourceKey,
      allSessions,
      source,
      full,
    });
    return presentKline(full, source, period, allSessions);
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
