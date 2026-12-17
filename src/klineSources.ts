import type { PricePoint } from "./sim/autoT";

/** A 股常用K线周期。 */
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

/**
 * Data sources mirror StockDataSource/scripts/ds/ds_mgr.py:
 * DfcfDataSource -> SinaDataSource -> TencentDataSource.
 */
export type KlineSource = "eastmoney" | "sina" | "tencent";

export const KLINE_SOURCES: { value: KlineSource; label: string }[] = [
  { value: "eastmoney", label: "东方财富" },
  { value: "sina", label: "新浪财经" },
  { value: "tencent", label: "腾讯行情" },
];

export function klineSourceLabel(value: KlineSource): string {
  return KLINE_SOURCES.find((s) => s.value === value)?.label ?? value;
}

/** Preferred source first, then the remaining sources in the default order. */
export function klineSourceOrder(preferred?: string): KlineSource[] {
  const all = KLINE_SOURCES.map((item) => item.value);
  if (preferred === "eastmoney" || preferred === "sina" || preferred === "tencent")
    return [preferred, ...all.filter((source) => source !== preferred)];
  return all;
}

export function klineReferer(source: KlineSource): string {
  if (source === "eastmoney") return "https://quote.eastmoney.com/";
  if (source === "sina") return "https://finance.sina.com.cn/";
  return "https://gu.qq.com/";
}

/** 各接口实测可稳定返回的最大根数。超过后新浪返回空，腾讯会退回更短序列。 */
export const SINA_JSONP_LIMIT = 1970;
export const SINA_JSON_LIMIT = 10000;
export const TENCENT_KLINE_LIMIT = 800;
export const EASTMONEY_KLINE_LIMIT = 100000;

function sourceBarLimit(source: KlineSource, period: KlinePeriod, limit?: number): number {
  const cap =
    source === "tencent"
      ? TENCENT_KLINE_LIMIT
      : source === "sina"
        ? period === "1"
          ? SINA_JSONP_LIMIT
          : SINA_JSON_LIMIT
        : EASTMONEY_KLINE_LIMIT;
  if (limit == null || !Number.isFinite(limit)) return cap;
  return Math.min(cap, Math.max(1, Math.floor(limit)));
}

const DFCF_KLT: Partial<Record<KlinePeriod, number>> = {
  "5": 5,
  "15": 15,
  "30": 30,
  "60": 60,
  day: 101,
};

const SINA_SCALE: Partial<Record<KlinePeriod, number>> = {
  "1": 1,
  "5": 5,
  "15": 15,
  "30": 30,
  "60": 60,
};

export function sourceSupportsPeriod(source: KlineSource, period: KlinePeriod): boolean {
  if (source === "eastmoney") return DFCF_KLT[period] !== undefined;
  if (source === "sina") return SINA_SCALE[period] !== undefined;
  return true;
}

/** Upstream URL for one data source. */
export function klineUpstreamUrl(
  source: KlineSource,
  market: string,
  code: string,
  period: KlinePeriod,
  limit?: number,
): string {
  return klineUpstreamUrls(source, market, code, period, limit)[0];
}

/** Candidate upstream URLs. Sina tries the JSONP feed, then the plain JSON feed. */
export function klineUpstreamUrls(
  source: KlineSource,
  market: string,
  code: string,
  period: KlinePeriod,
  limit?: number,
): string[] {
  const symbol = market + code;
  const bars = sourceBarLimit(source, period, limit);
  if (source === "eastmoney") {
    const secid = (market === "sh" ? 1 : 0) + "." + code;
    const klt = DFCF_KLT[period];
    if (klt === undefined) throw new Error("东方财富不支持该周期");
    return [
      "https://push2his.eastmoney.com/api/qt/stock/kline/get" +
        "?fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58" +
        "&ut=7eea3edcaed734bea9cbfc24409ed989" +
        `&klt=${klt}&fqt=1&secid=${secid}&beg=0&end=20500000&lmt=${bars}`,
    ];
  }
  if (source === "sina") {
    const scale = SINA_SCALE[period];
    if (scale === undefined) throw new Error("新浪财经不支持该周期");
    const token = `tke${period}${Date.now()}`;
    const jsonpLimit = Math.min(bars, SINA_JSONP_LIMIT);
    const jsonp =
      "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20" +
      `${token}=/CN_MarketDataService.getKLineData` +
      `?symbol=${symbol}&scale=${scale}&ma=no&datalen=${jsonpLimit}`;
    // 1分钟只有 JSONP 接口有数据；其余周期的普通 JSON 接口能返回更长历史。
    if (period === "1") return [jsonp];
    return [
      "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData" +
        `?symbol=${symbol}&scale=${scale}&ma=no&datalen=${bars}`,
      jsonp,
    ];
  }
  if (period === "day") {
    // web.ifzq 当前对日线返回 HTTP 501；ifzq 同路径仍返回前复权日线。
    return [
      `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${bars},qfq`,
      `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${bars},qfq`,
    ];
  }
  return [
    `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${symbol},m${period},,${bars}`,
  ];
}

function numeric(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))
    return String(Number(v));
  return null;
}

function formatBarTime(raw: string, period: KlinePeriod): string {
  // Normalized bar time is "YYYYMMDDHHMM" (minute) or "YYYY-MM-DD" (daily).
  if (raw.includes("-")) return `${raw.slice(0, 4)}/${raw.slice(5, 7)}/${raw.slice(8, 10)}`;
  const day = `${raw.slice(0, 4)}/${raw.slice(4, 6)}/${raw.slice(6, 8)}`;
  if (period === "day") return day;
  return `${day} ${raw.slice(8, 10)}:${raw.slice(10, 12)}`;
}

/** [time, open, close, high, low, volume(手), amount(元)?] */
type Bar = [string, unknown, unknown, unknown, unknown, unknown, unknown?];

/**
 * Common bar -> PricePoint conversion. VWAP uses cumulative volume in 手 and
 * cumulative turnover in 元; the engine converts 手 to shares via ×100.
 */
function barsToPoints(
  bars: Bar[],
  period: KlinePeriod,
  volumeScale: number,
  hasAmount: boolean,
): PricePoint[] {
  const points: PricePoint[] = [];
  let cumVolume = 0;
  let cumAmount = 0;
  let activeDay = "";
  for (const bar of bars) {
    const time = bar[0];
    const open = numeric(bar[1]);
    const close = numeric(bar[2]);
    const high = numeric(bar[3]);
    const low = numeric(bar[4]);
    const volume = numeric(bar[5]);
    if (!time || !close || !volume) continue;
    const day = time.includes("-") ? time.slice(0, 10) : time.slice(0, 8);
    if (day !== activeDay) {
      activeDay = day;
      cumVolume = 0;
      cumAmount = 0;
    }
    const size = Number(volume) * volumeScale;
    cumVolume += size;
    const reported = hasAmount ? numeric(bar[6]) : null;
    cumAmount += reported ? Number(reported) : size * 100 * Number(close);
    points.push({
      time: formatBarTime(time, period),
      price: close,
      high: high ?? undefined,
      low: low ?? undefined,
      open: open ?? undefined,
      barVolume: String(Number(Number(volume).toFixed(2))),
      ...(reported ? { barAmount: Number(reported).toFixed(2) } : {}),
      volume: String(Number(cumVolume.toFixed(2))),
      amount: cumAmount.toFixed(2),
    });
  }
  if (!points.length) throw new Error("该周期K线数据格式异常");
  return points;
}

function normalizeDateTime(raw: string, period: KlinePeriod): string {
  if (period === "day") return raw.slice(0, 10);
  const digits = raw.replace(/[-: ]/g, "");
  return digits.slice(0, 12);
}

function parseTencent(text: string, symbol: string, period: KlinePeriod): PricePoint[] {
  const payload = JSON.parse(text) as Record<string, unknown>;
  if (payload.code !== 0) throw new Error("行情服务返回异常");
  const data = (payload.data as Record<string, unknown> | undefined)?.[symbol] as
    | Record<string, unknown>
    | undefined;
  if (!data) throw new Error("该证券暂无K线数据");
  const key = period === "day" ? "day" : `m${period}`;
  const rows = (data[key] ?? data.qfqday ?? data.day) as unknown[] | undefined;
  if (!Array.isArray(rows) || !rows.length) throw new Error("该周期暂无K线数据");
  const bars: Bar[] = rows
    .filter((row): row is unknown[] => Array.isArray(row) && row.length >= 6)
    .map((row) => [String(row[0]), row[1], row[2], row[3], row[4], row[5]]);
  return barsToPoints(bars, period, 1, false);
}

function parseEastmoney(text: string, period: KlinePeriod): PricePoint[] {
  const payload = JSON.parse(text) as Record<string, unknown>;
  if (payload.rc !== 0) throw new Error("行情服务返回异常");
  const klines = ((payload.data as Record<string, unknown> | undefined)?.klines ??
    []) as unknown[];
  if (!Array.isArray(klines) || !klines.length) throw new Error("该周期暂无K线数据");
  const bars: Bar[] = klines
    .filter((line): line is string => typeof line === "string")
    .map((line) => {
      const f = line.split(",");
      return [normalizeDateTime(f[0], period), f[1], f[2], f[3], f[4], f[5], f[6]];
    });
  return barsToPoints(bars, period, 1, true);
}

function parseSina(text: string, period: KlinePeriod): PricePoint[] {
  // JSONP wrapper: var _name=([{...}]); the backup feed returns a raw JSON array.
  const trimmed = text.trim();
  let rows: Record<string, unknown>[];
  if (trimmed.startsWith("[")) {
    rows = JSON.parse(trimmed) as Record<string, unknown>[];
  } else {
    const start = text.indexOf("=([");
    const end = text.lastIndexOf("])");
    if (start === -1 || end === -1) throw new Error("该周期暂无K线数据");
    rows = JSON.parse(text.slice(start + 2, end + 1)) as Record<string, unknown>[];
  }
  if (!Array.isArray(rows) || !rows.length) throw new Error("该周期暂无K线数据");
  const bars: Bar[] = rows.map((row) => [
    normalizeDateTime(String(row.day ?? ""), period),
    row.open,
    row.close,
    row.high,
    row.low,
    // Sina reports volume in shares; normalize to 手 for the shared engine.
    Number(row.volume ?? 0) / 100,
    row.amount,
  ]);
  return barsToPoints(bars, period, 1, true);
}

/** Parse one source's raw response into price points. */
export function parseKlinePayload(
  source: KlineSource,
  text: string,
  symbol: string,
  period: KlinePeriod,
): PricePoint[] {
  if (source === "eastmoney") return parseEastmoney(text, period);
  if (source === "sina") return parseSina(text, period);
  return parseTencent(text, symbol, period);
}

/** Backward-compatible Tencent payload parser used by existing tests. */
export function parseMinuteKline(
  payload: unknown,
  symbol: string,
  period: KlinePeriod,
): PricePoint[] {
  return parseKlinePayload("tencent", JSON.stringify(payload), symbol, period);
}
