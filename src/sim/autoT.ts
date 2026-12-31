import Decimal from "decimal.js";
import {
  calculateFee,
  calculateRoundTrip,
  priceInput,
  quantityInput,
  solvePrice,
  tickSize,
  validateFees,
  type Asset,
  type FeeProfile,
} from "../core/calculator";
import { estimatePlan } from "./planner";
import { INTRADAY_TIMES } from "./chart";

/** A single quote sampled on the intraday time axis. */
export interface PricePoint {
  time: string;
  price: string;
  /** Cumulative volume in lots (手). Optional for hand-entered series. */
  volume?: string;
  /** Cumulative turnover in yuan. When present with volume, builds the VWAP line. */
  amount?: string | null;
  /** Highest / lowest price traded inside this bar (real K-line data). */
  high?: string;
  low?: string;
  /** Opening price of this bar, when supplied by the K-line source. */
  open?: string;
  /** Volume traded inside this bar (lots), before cumulative conversion. */
  barVolume?: string;
  /** Turnover inside this bar (yuan), when supplied by the source. */
  barAmount?: string;
}

export type AutoTDirection = "both" | "forward" | "reverse";

export type AutoRuleScope = "entry" | "exit" | "both";
export type AutoEntryRuleKind = "change" | "volume" | "deviation" | "time" | "streak" | "deadline" | "batchOpen";
export type AutoExitRuleKind = "move" | "profit" | "exitTime" | "stagnation" | "stop" | "hold" | "holdDays";
export type AutoRuleKind = AutoEntryRuleKind | AutoExitRuleKind;

const ENTRY_RULE_KINDS: AutoRuleKind[] = ["change", "volume", "deviation", "time", "streak", "deadline", "batchOpen"];
const EXIT_RULE_KINDS: AutoRuleKind[] = ["move", "profit", "exitTime", "stagnation", "stop", "hold", "holdDays"];
const ALL_RULE_KINDS: AutoRuleKind[] = [...ENTRY_RULE_KINDS, ...EXIT_RULE_KINDS];
const RULE_SCOPES: AutoRuleScope[] = ["entry", "exit", "both"];

/** One independent sub-rule with its own name, applicability and parameters. */
export interface AutoRuleDef {
  kind: AutoRuleKind;
  /** Optional display name; defaults to the kind label. */
  name?: string;
  /** Where this sub-rule applies; exit-only kinds are always exit. */
  type?: AutoRuleScope;
  /** Percent for change/deviation/streak/move/stop, multiple for volume. */
  threshold?: string;
  /** Encoded windows for time/exitTime ("HH:MM~HH:MM;..."). */
  windows?: string;
  /** Consecutive bars for streak/stagnation/hold, or calendar days for holdDays. */
  bars?: number;
  /** First bar (after the open) at which stagnation starts counting. */
  startBar?: number;
  /** K-line period for the streak rule; absent means the main series. */
  period?: string;
  /** "HH:MM" deadline for the entry-side rule: force-close an open leg at this
   * clock time when no exit rule has fired yet. */
  deadline?: string;
  /** Bars after open before adverse stop may trigger (stop rules only, default 1). */
  cooldownBars?: number;
  /** 分批开仓：后续批次成交后是否并入第一笔。缺省合并。 */
  merge?: boolean;
}

/** One composite rule (formerly rule group). Composites are OR'ed within the
 * same context; rules inside a composite use `logic`. */
export interface AutoTRuleGroup {
  logic: "and" | "or";
  /** Optional display name; defaults to the combination of its rules. */
  name?: string;
  /** Where this composite applies; defaults to entry in `rules.groups` and exit in `exitGroups`. */
  type?: AutoRuleScope;
  /** When false, this composite is ignored. Missing means enabled. */
  enabled?: boolean;
  rules?: AutoRuleDef[];
  change?: boolean;
  volume?: boolean;
  deviation?: boolean;
  time?: boolean;
}

export type AutoExitRuleDef = AutoRuleDef;

/** Exit composite rule; kept as a distinct name for readability. */
export interface AutoExitRuleGroup {
  logic: "and" | "or";
  name?: string;
  type?: AutoRuleScope;
  /** When false, this composite is ignored. Missing means enabled. */
  enabled?: boolean;
  rules: AutoRuleDef[];
}

interface CompiledRule {
  kind: AutoRuleKind;
  name?: string;
  scope: AutoRuleScope;
  threshold: Decimal | null;
  windows: string;
  ranges: WindowRange[];
  bars: number;
  startBar: number;
  period?: string;
  deadlineMinute: number;
  /** Post-open cooldown before stop can fire (stop rules only). */
  stopCooldown: number;
  raw: AutoRuleDef;
}

interface CompiledGroup {
  logic: "and" | "or";
  name?: string;
  scope: AutoRuleScope;
  rules: CompiledRule[];
  source: "entry" | "exit" | "globalEntry" | "globalExit";
  index: number;
}

/** Selectable entry rules. Enabled signal rules are combined by `logic`,
 * or by custom `groups` when provided (any group hit opens a leg). */
export interface AutoTRules {
  /** Single-bar close change threshold in percent, e.g. "2.5". */
  change: boolean;
  changeThreshold: string;
  /** Current bar volume divided by previous bar volume, e.g. "3". */
  volume: boolean;
  volumeMultiple: string;
  /** Legacy VWAP deviation rule. */
  deviation: boolean;
  /** "and" (default) requires every enabled rule; "or" accepts any one.
   * Used only when `groups` is absent or has no usable rule. */
  logic?: "and" | "or";
  /** Arbitrary rule groups: each group picks rules and its own AND/OR logic;
   * a leg opens when any group matches. Time windows and lateBars stay global. */
  groups?: AutoTRuleGroup[];
  /** Adverse-move stop-loss in percent, e.g. "1". */
  stop?: boolean;
  stopPercent?: string;
  /** Do not open during the last N bars of a session; 0 means off. */
  lateBars?: number;
  /** Only open a T leg inside this intraday time window (HH:MM, inclusive). */
  time?: boolean;
  timeFrom?: string;
  timeTo?: string;
}

export interface AutoTConfig {
  asset: Asset;
  fees: FeeProfile;
  /** Shares per T cycle; must be a multiple of 100. */
  quantity: string;
  /** Core holding that is never used for T. */
  baseQuantity: string;
  /** Shares reserved for T. When absent, baseQuantity is used (legacy). */
  tradableQuantity?: string;
  /** Cash available for buy legs. */
  cash: string;
  /** VWAP deviation threshold in percent, e.g. "0.5". */
  deviation: string;
  /** Minimum per-share price move in percent required to close a leg, e.g. "1.5".
   *  Gross ≈ move% × price × quantity, so profit scales with quantity. */
  movePercent: string;
  /** Maximum completed cycles in the session; 0 means unlimited. */
  maxCycles: number;
  /**
   * Bars to wait after an open before another open is allowed.
   * 1 means a leg opened on bar A can open again from bar A+1. Default 1.
   */
  openCooldownBars?: number;
  /** Legacy single-switch stop: bars after open before stop (default 2). */
  stopCooldownBars?: number;
  /** Force-close an open leg after this many sampled bars; 0 means hold to end. */
  maxHoldBars: number;
  /** Backtests close at the last bar; live simulation keeps the open leg. */
  forceCloseAtEnd?: boolean;
  direction: AutoTDirection;
  /** Entry rules; absent means VWAP deviation only (backward compatible). */
  rules?: AutoTRules;
  /** Previous session's last bar, used as the reference for the first bar's change/volume rules. */
  seed?: { price: string; volume?: string };
  /**
   * Intraday session boundaries for multi-day backtests: global indices of the
   * LAST bar of each trading day except the final bar (which is always
   * points.length - 1). Each day is an independent 做T session: an open leg is
   * force-closed at that day's last close, the T+1 sellable pool resets the
   * next day, and no signal is computed across the overnight gap.
   */
  sessionEnds?: number[];
  /**
   * True when the most recent session is still in progress (its last bar is
   * not the 15:00 close). The final bar then behaves like a live quote: an
   * open leg is NOT force-closed, and opening on that bar is allowed.
   */
  lastSessionOpen?: boolean;
  /**
   * Multiple entry windows, encoded "HH:MM~HH:MM;HH:MM~-". A missing or "-"
   * end means until the session close (15:00). Empty means no restriction.
   */
  entryWindows?: string;
  /** Scheduled close windows, same encoding. Empty (default) means none. */
  exitWindows?: string;
  /**
   * Profit-protection exit: from the Nth bar after opening, once an intrabar
   * price better than the open price has appeared, close when X consecutive
   * bars fail to reach the movePercent target.
   */
  stagnation?: { enabled: boolean; startBar: number; bars: number };
  /**
   * Independent exit rule groups. When present and non-empty they replace all
   * legacy exit conditions: any group hit closes the leg, each group uses its
   * own AND/OR logic, and every rule carries its own threshold/windows/bars.
   * The session-end force-close remains a global hard condition.
   */
  /** 全局开仓规则：组合规则命中后仍须满足，不能单独开仓。 */
  globalEntry?: AutoTRuleGroup;
  /** 平仓全局规则：持仓期间始终检查，命中即平仓。 */
  globalExit?: AutoTRuleGroup;
  exitGroups?: AutoExitRuleGroup[];
  /**
   * True when the caller manages exit conditions only through composite rules.
   * With no exit composite configured only the session-end force-close applies,
   * instead of falling back to the legacy stop/movePercent switches.
   */
  exitComposite?: boolean;
  /**
   * Extra K-line series keyed by period (as in KLINE_PERIODS), used by streak
   * rules that specify their own period. Each main bar is aligned to the last
   * already-closed bar of that period to avoid look-ahead bias.
   */
  streakSeries?: Record<string, PricePoint[]>;
  /**
   * 历史回测用的更小周期K线，用来还原开仓当根的盘中先后顺序。
   * 15分钟可用1分钟或5分钟。回测得不到更小周期时，开仓当根不止盈也不止损。
   * 实时模式不使用这项，按已经走出的价格判断。
   */
  pathSeries?: PricePoint[];
  /**
   * 按优先级排列的多档更小周期（如 1分钟 -> 5分钟）。
   * 每根主周期K线先用更小周期检查，取不到覆盖时再回退到下一档。
   */
  pathSeriesList?: PathSeriesItem[];
  /** 只评估最后一根时，上一根主周期K线的结束时间，用来截取当根的更小周期。 */
  pathBefore?: string;
  /** 实盘模式下开仓/平仓使用的当前成交时间，替代K线收盘时间。 */
  liveExecutionTime?: string;
  /**
   * 实时账本的完整K线根数。逐根回放时 points 只是前缀，
   * 必须用完整长度判断“真正的最后一根”，避免历史成交被写成当前系统时间。
   */
  liveSeriesLength?: number;
  /** 实盘账本缺失、只回补指标时，历史K线不得新开仓。 */
  liveSuppressOpen?: boolean;
  /** Continue from a previous live checkpoint instead of replaying earlier bars. */
  resume?: AutoTResume;
  /**
   * 券商实盘：开仓委托尚未成交前，策略不得平仓，也不能写入配对明细。
   * 仅 `liveFilledOpens` 里的开仓腿允许按平仓规则了结。
   */
  holdLiveExit?: boolean;
  /** 已确认成交的开仓腿。首批为 `开仓时间|开仓价|方向`，后续批次追加 `|批次`。 */
  liveFilledOpens?: string[];
  /**
   * 分批开仓。开启后总数量仍是 quantity，首批在开仓条件命中时成交，
   * 之后正T再跌、反T再涨达到 stepPercent 才加下一批。关闭或不传时仍一次开满。
   */
  batchOpen?: { count: number; stepPercent: string; merge?: boolean };
}

/** 一笔开仓成交。分批开仓时一腿可以有多笔。 */
export interface OpenFill {
  price: string;
  quantity: string;
  time: string;
}

export interface PathSeriesItem {
  period: string;
  points: PricePoint[];
}

export interface SimTrade {
  index: number;
  time: string;
  side: "buy" | "sell";
  price: string;
  quantity: string;
  avg: string;
  cycle: number;
  reason: string;
}

export interface SimCycle {
  index: number;
  type: "forward" | "reverse";
  quantity: string;
  openTime: string;
  openPrice: string;
  /** 分批开仓后的加权均价；未分批时省略，配对仍按首笔开仓价核对券商。 */
  avgOpenPrice?: string;
  /** 分批开仓的各笔成交；未分批时省略。 */
  fills?: OpenFill[];
  closeTime: string;
  closePrice: string;
  gross: string;
  fees: string;
  net: string;
  closeReason: string;
  /** Entry rule text that opened this cycle, e.g. "组[涨跌幅 2.5且量倍数 3]·正T买入". */
  openReason: string;
  /** 历史回测中用来确认开仓价格的更小周期（如 "1" / "5"）；未由更小周期确认或实盘时为空。 */
  openPathPeriod?: string;
}

/** Still-open T leg at the end of a run (multi-day holdings are possible). */
export interface OpenPosition {
  cycle: number;
  type: "forward" | "reverse";
  quantity: string;
  openTime: string;
  openPrice: string;
  /** 分批开仓后的加权均价；未分批时省略。 */
  avgOpenPrice?: string;
  /** 已成交的各批开仓，供实盘按批次下单和超时撤单回退。 */
  fills?: OpenFill[];
  /** 持仓上手动改过的止损价；有值时按这个绝对价格止损，不再用规则浮度。 */
  customStopPrice?: string;
  /** 持仓上手动改过的止盈价；有值时按这个绝对价格止盈，不再用规则浮度。 */
  customTakeProfitPrice?: string;
  lastTime: string;
  lastPrice: string;
  /** Floating P&L of this leg at the last price, before exit fees. */
  floating: string;
  /** Calendar days between opening and the last price point. */
  calendarDays: number;
  /** Holding status, not the entry rule. */
  reason: string;
  openReason: string;
}

export interface EquityPoint {
  index: number;
  time: string;
  price: string;
  avg: string;
  /** Realized net profit from completed cycles up to this bar. */
  cumulativeNet: string;
  /** Floating P&L of the leg open at this bar, before its exit fees. */
  openLegValue: string;
  /** Realized net + open-leg floating P&L at this bar. */
  cumulativeWithFloating: string;
}

/** Per-bar entry-rule diagnosis, used to explain why a signal did/didn't fire. */
export interface BarDiagnostic {
  index: number;
  time: string;
  price: string;
  avg: string;
  changePct: string | null;
  changeBase: string;
  volumeTimes: string | null;
  volumeBase: string;
  deviationPct: string;
  /** Readable check of every enabled rule, e.g. "涨跌幅 2.06%≥2% ✓ · 量倍数 2.48≥2 ✓". */
  detail: string;
  /** Intrabar exit check while a leg is open, e.g. "盘中最高 4.81/目标 4.80 ✓". */
  exitDetail: string | null;
  /** Bar high/low when supplied by the data source. */
  high: string | null;
  low: string | null;
  /** "正T买入" / "反T卖出" / "" */
  action: string;
  closed: string | null;
  blocked: string | null;
}

export interface AutoTSummary {
  cycles: number;
  wins: number;
  losses: number;
  flats: number;
  winRate: string;
  totalNet: string;
  totalGross: string;
  totalFees: string;
  avgNetPerCycle: string;
  maxDrawdown: string;
  finalCash: string;
  finalAvailable: string;
  /** Core holding retained after the session; never used for T. */
  baseRetained: string;
  /** Tradable pool at session start. */
  tradableStart: string;
  maxSharedCycles: number;
  buyHoldNet: string;
  excessNet: string;
  /** Floating P&L of the leg still open when the series ends (0 when flat). */
  floatingNet: string;
  /** Realized net + floating P&L — the running cumulative T profit. */
  cumulativeWithFloating: string;
  /** Number of independent intraday sessions in this run. */
  sessions: number;
}

export interface AutoTResult {
  avgLine: string[];
  trades: SimTrade[];
  cycles: SimCycle[];
  /** Unclosed leg at the end of the run; null when flat. */
  openPosition: OpenPosition | null;
  /** 不合批时，尚未平仓的各批都会列在这里；合批或单笔时只有一项。 */
  openPositions?: OpenPosition[];
  equity: EquityPoint[];
  summary: AutoTSummary;
  notes: string[];
  /** Indices of the last bar of each session except the final one (chart separators). */
  sessionEnds: number[];
  /** One diagnosis row per bar, in the same order as points. */
  diagnostics: BarDiagnostic[];
  /** State after the last processed bar, used to continue a live run. */
  checkpoint: AutoTCheckpoint;
}

/** Serializable engine state after a bar, for continuing a live simulation. */
export interface AutoTCheckpoint {
  cash: string;
  available: string;
  cycleNo: number;
  open: {
    type: "forward" | "reverse";
    price: string;
    time: string;
    index: number;
    cycle: number;
    reason: string;
    openPathPeriod?: string;
    quantity?: string;
    avgPrice?: string;
    batches?: number;
    batchCount?: number;
    lastBatchPrice?: string;
    lastBatchIndex?: number;
    fills?: OpenFill[];
    favorableSeen?: boolean;
    stagnationCount?: number;
    customStopPrice?: string;
    customTakeProfitPrice?: string;
  } | null;
  /** 不合批时的全部未平仓批次。缺省时沿用 open。 */
  opens?: AutoTCheckpoint["open"][];
  batchFilled?: number;
  lastBatchPrice?: string;
  lastBatchIndex?: number;
  /** 已开始的做T轮数。不合批时一批也只算一轮。 */
  roundsStarted?: number;
  cycles: SimCycle[];
  trades: SimTrade[];
  cumulativeNet: string;
  peak: string;
  maxDrawdown: string;
  favorableSeen: boolean;
  stagnationCount: number;
  lastOpenIndex: number | null;
  nextIndex: number;
}

/** Continue a run from a prior checkpoint. Earlier bars stay untouched. */
export interface AutoTResume extends AutoTCheckpoint {
  startIndex: number;
}

const D = (value: Decimal.Value) => new Decimal(value);
const num = (value: string | number | Decimal, label: string) => {
  const d = D(value as Decimal.Value);
  if (!d.isFinite()) throw new Error(`${label}无效`);
  return d;
};

/** 把 9:48 这类写法收成 09:48；尚未写完或非法的文本原样返回。 */
function normalizeClockText(text: string): string {
  const raw = text.trim().replace(/：/g, ":");
  if (!raw || raw === "-") return raw;
  const m = /^(\d{1,2}):([0-5]\d)$/.exec(raw);
  if (!m) return raw;
  const hour = Number(m[1]);
  if (hour > 23) return raw;
  return `${String(hour).padStart(2, "0")}:${m[2]}`;
}

/** Parse an "HH:MM" clock into minutes since midnight. 9:48 与 09:48 等价。 */
function clockMinutes(text: string | undefined, fallback: string, label: string): number {
  const raw = normalizeClockText((text ?? "").trim() || fallback) || fallback;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (!m) throw new Error(`${label}须为 HH:MM 格式`);
  return Number(m[1]) * 60 + Number(m[2]);
}
const formatClock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Trading-day key. Accepts "YYYY/MM/DD", "YYYY-MM-DD", and legacy "MM/DD". */
export function barDayKey(time: string): string {
  const raw = time.trim();
  const iso = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(raw);
  if (iso)
    return `${iso[1]}/${iso[2].padStart(2, "0")}/${iso[3].padStart(2, "0")}`;
  const md = /^(\d{1,2})\/(\d{1,2})/.exec(raw);
  if (md) return `${md[1].padStart(2, "0")}/${md[2].padStart(2, "0")}`;
  return raw;
}

/** Daily bars are a date only: "YYYY/MM/DD", "YYYY-MM-DD", or legacy "MM/DD". */
export function isDailyBarTime(time: string): boolean {
  return /^(?:\d{4}[/-])?\d{1,2}[/-]\d{1,2}$/.test(time.trim());
}

/** Extract the time of day from "MM/DD HH:MM", "HH:MM:SS" or "HH:MM". */
function barClock(time: string): number | null {
  const m = /(?:^|\s)(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(time);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
/** Day-of-year (leap years ignored) parsed from "MM/DD HH:MM" or "YYYY-MM-DD HH:MM". */
function calendarDay(time: string): number | null {
  const iso = /(?:^|\s)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s|$)/.exec(time);
  const md = /(?:^|\s)(\d{1,2})[/-](\d{1,2})(?:\s|$)/.exec(time);
  const month = Number(iso ? iso[2] : md?.[1]);
  const day = Number(iso ? iso[3] : md?.[2]);
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const daysBefore = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  return daysBefore[month - 1] + day;
}
function calendarStamp(time: string): number | null {
  const iso = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(time.trim());
  if (!iso) return null;
  return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) / 86400000;
}

/** Elapsed calendar days between two bar times; handles the year rollover. */
function elapsedCalendarDays(openTime: string, nowTime: string): number {
  const fromStamp = calendarStamp(openTime);
  const toStamp = calendarStamp(nowTime);
  if (fromStamp !== null && toStamp !== null) return Math.max(0, toStamp - fromStamp);
  const from = calendarDay(openTime);
  const to = calendarDay(nowTime);
  if (from === null || to === null) return 0;
  let diff = to - from;
  if (diff < -180) diff += 365;
  else if (diff > 180) diff -= 365;
  return Math.max(0, diff);
}

function inEntryWindow(time: string, from: number, to: number): boolean {
  const t = barClock(time);
  // Daily bars (and synthetic "T1" style times) carry no time of day: skip.
  return t === null || (t >= from && t <= to);
}

/** A-share session close, used when a window's end is empty or "-". */
export const SESSION_END_MIN = 15 * 60;
export interface TimeWindowText {
  from: string;
  /** "" or "-" means until the session close. */
  to: string;
}

/** Windows are stored as a flat string so the scoped settings map stays string-only. */
export function parseTimeWindows(text: string): TimeWindowText[] {
  return (text ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [from, to] = part.split("~");
      return { from: normalizeClockText(from ?? ""), to: normalizeClockText(to ?? "") };
    });
}
export function encodeTimeWindows(rows: TimeWindowText[]): string {
  return rows
    .map((r) => `${normalizeClockText(r.from)}~${normalizeClockText(r.to) || "-"}`)
    .join(";");
}
export function timeWindowLabel(w: TimeWindowText): string {
  const to = !w.to || w.to === "-" ? "15:00" : normalizeClockText(w.to) || w.to;
  return `${normalizeClockText(w.from) || "09:30"}–${to}`;
}

export type WindowRange = [number, number];
function windowRange(w: TimeWindowText, label: string): WindowRange {
  const from = clockMinutes(w.from, "09:30", `${label}起始时间`);
  const to =
    !w.to || w.to === "-"
      ? SESSION_END_MIN
      : clockMinutes(w.to, "15:00", `${label}结束时间`);
  if (from > to) throw new Error(`${label}起始时间不能晚于结束时间`);
  return [from, to];
}
export function timeWindowRanges(text: string, label: string): WindowRange[] {
  return parseTimeWindows(text).map((w) => windowRange(w, label));
}
function inWindows(time: string, ranges: WindowRange[], noClockFallback: boolean): boolean {
  if (!ranges.length) return false;
  const t = barClock(time);
  return t === null ? noClockFallback : ranges.some(([f, to]) => t >= f && t <= to);
}

const STREAK_PERIODS: Record<string, string> = {
  "1": "1分钟", "5": "5分钟", "15": "15分钟", "30": "30分钟",
  "60": "60分钟", day: "日线",
};
export function streakPeriodLabel(period?: string): string {
  return (period && STREAK_PERIODS[period]) || "当前周期";
}

/** Bars grouped into streak "sessions" (trading days, or one series for daily). */
interface StreakSeries {
  points: PricePoint[];
  starts: number[];
}

function buildStreakSeries(points: PricePoint[], period?: string): StreakSeries {
  if (period === "day") return { points, starts: [0] };
  const starts: number[] = [];
  let activeDay = "";
  points.forEach((p, i) => {
    const day = barDayKey(p.time);
    if (day !== activeDay) {
      activeDay = day;
      starts.push(i);
    }
  });
  return { points, starts };
}

/** Numeric ordering key for "MM/DD HH:MM" (daily bars close at 15:00). */
function seriesClock(time: string): number {
  const t = barClock(time);
  return t ?? SESSION_END_MIN;
}
/** Day order that keeps counting across a repeated MM/DD, including year wrap. */
function seriesTimeline(points: PricePoint[]): number[] {
  const keys: number[] = [];
  let year = 0;
  let prevMonth = 0;
  let prevDay = "";
  for (const p of points) {
    const day = barDayKey(p.time);
    const dated = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(day);
    if (dated) {
      keys.push(Number(dated[1]) * 400 + Number(dated[2]) * 32 + Number(dated[3]));
      prevDay = day;
      continue;
    }
    const month = Number(day.slice(0, 2));
    const date = Number(day.slice(3, 5));
    if (prevDay && day !== prevDay && Number.isFinite(month) && month < prevMonth) year += 1;
    if (day !== prevDay && Number.isFinite(month)) prevMonth = month;
    prevDay = day;
    const stamp = Number.isFinite(month) && Number.isFinite(date) ? month * 32 + date : keys.length;
    keys.push(year * 400 + stamp);
  }
  return keys;
}

/**
 * For every main bar, the index of the last bar of `aux` whose close time is
 * at or before it. Day labels are MM/DD, so the timeline keeps increasing when
 * the same label returns in a later year. Series are end-aligned when both end
 * on the same day label. Daily aux bars sit at 15:00.
 */
function alignStreakIndices(main: PricePoint[], aux: PricePoint[], auxPeriod?: string): (number | null)[] {
  if (
    main.length === aux.length &&
    main.every((p, i) => p.time === aux[i].time)
  )
    return main.map((_, i) => i);
  const mainDays = seriesTimeline(main);
  const auxDays = seriesTimeline(aux);
  const shift =
    main.length && aux.length && barDayKey(main[main.length - 1].time) === barDayKey(aux[aux.length - 1].time)
      ? mainDays[mainDays.length - 1] - auxDays[auxDays.length - 1]
      : 0;
  const aligned: (number | null)[] = [];
  let j = -1;
  if (auxPeriod === "day") {
    // 日线在当日盘中尚未收盘，但这一天已经开始，就要算作当前这根日线。
    for (let i = 0; i < main.length; i++) {
      while (j + 1 < aux.length && auxDays[j + 1] + shift < mainDays[i]) j++;
      if (j + 1 < aux.length && auxDays[j + 1] + shift === mainDays[i]) j++;
      aligned.push(j >= 0 && auxDays[j] + shift === mainDays[i] ? j : null);
    }
    return aligned;
  }
  const auxKeys = aux.map((p, i) => (auxDays[i] + shift) * 1440 + seriesClock(p.time));
  for (let i = 0; i < main.length; i++) {
    const key = mainDays[i] * 1440 + seriesClock(main[i].time);
    while (j + 1 < auxKeys.length && auxKeys[j + 1] <= key) j++;
    aligned.push(j >= 0 ? j : null);
  }
  return aligned;
}

function streakExtreme(point: PricePoint, side: "high" | "low"): Decimal {
  const text = side === "high" ? point.high : point.low;
  return text ? num(text, side === "high" ? "最高价" : "最低价") : num(point.price, "价格");
}

/** Consecutive same-direction bars ending at i, with cumulative amplitude.
 * Earlier bars use the close. The ending bar is still trading, so an up streak
 * may be confirmed by its high and a down streak by its low. */
function streakInfoOn(series: StreakSeries, i: number, bars: number) {
  let sessionStart = 0;
  for (const start of series.starts) if (start <= i) sessionStart = start;
  // A streak never crosses a session boundary (daily series is one session).
  if (i - bars < sessionStart) return null;
  const start = num(series.points[i - bars].price, "价格");
  if (start.lte(0)) return null;
  let up = true;
  let down = true;
  for (let k = 0; k < bars; k++) {
    const point = series.points[i - k];
    const prev = num(series.points[i - k - 1].price, "价格");
    if (prev.lte(0)) return null;
    const ending = k === 0;
    const upPx = ending ? streakExtreme(point, "high") : num(point.price, "价格");
    const downPx = ending ? streakExtreme(point, "low") : num(point.price, "价格");
    if (!upPx.gt(prev)) up = false;
    if (!downPx.lt(prev)) down = false;
  }
  const end = series.points[i];
  const endPx = up ? streakExtreme(end, "high") : down ? streakExtreme(end, "low") : num(end.price, "价格");
  return {
    up,
    down,
    pct: endPx.minus(start).div(start).mul(100),
  };
}

/**
 * Price of the standing exit order for an open leg: open price ± the required
 * move percent, rounded to an attainable tick. For a long (正T) leg we round
 * UP so the target really satisfies the threshold; for a short (反T) leg we
 * round DOWN. This is the fill price used when a bar's high/low touches the
 * target even though its close does not.
 */
/** Trigger price for a percent move off the previous close.
 *  反T rounds up and 正T rounds down so the fill still satisfies the threshold. */
function entryTriggerPrice(
  base: Decimal,
  movePercent: Decimal,
  type: "forward" | "reverse",
  asset: Asset,
): Decimal {
  const factor = movePercent.div(100);
  const raw = type === "reverse" ? base.mul(D(1).plus(factor)) : base.mul(D(1).minus(factor));
  const tick = D(tickSize(asset));
  const units = raw.div(tick);
  return (type === "reverse" ? units.ceil() : units.floor()).mul(tick);
}

/** First attainable fill once price crosses a trigger inside the bar.
 *  A gap through the trigger fills at the open; otherwise at the trigger. */
function touchFillPrice(
  trigger: Decimal,
  openPx: Decimal,
  high: Decimal,
  low: Decimal,
  side: "up" | "down",
): Decimal | null {
  if (side === "up") {
    if (openPx.gte(trigger)) return Decimal.min(openPx, high);
    if (high.gte(trigger)) return Decimal.min(Decimal.max(trigger, low), high);
    return null;
  }
  if (openPx.lte(trigger)) return Decimal.max(openPx, low);
  if (low.lte(trigger)) return Decimal.max(Decimal.min(trigger, high), low);
  return null;
}

/** 开仓价起算、扣费后净盈亏达到阈值时的平仓价。正T向上找卖出价，反T向下找回补价。 */
export function positionProfitPrice(
  openPrice: string,
  percent: string,
  type: "forward" | "reverse",
  asset: Asset,
  quantity: string,
  fees: FeeProfile,
): string | null {
  const qty = quantityInput(quantity);
  const base = D(openPrice).mul(qty);
  const need = D(percent);
  if (!base.gt(0) || need.lt(0)) return null;
  const target = base.mul(need).div(100).toDecimalPlaces(2, Decimal.ROUND_CEIL);
  return solvePrice({
    asset,
    quantity,
    fees,
    direction: type === "forward" ? "buy-first" : "sell-first",
    anchor: openPrice,
    target: target.toFixed(2),
  });
}

function legProfitPct(
  openPrice: string,
  exitPrice: string,
  type: "forward" | "reverse",
  asset: Asset,
  quantity: string,
  fees: FeeProfile,
): Decimal {
  const trip = calculateRoundTrip({
    asset,
    buyPrice: type === "forward" ? openPrice : exitPrice,
    sellPrice: type === "forward" ? exitPrice : openPrice,
    quantity,
    fees,
  });
  const base = D(openPrice).mul(quantityInput(quantity));
  return base.gt(0) ? D(trip.net).div(base).mul(100) : D(0);
}

/** 持仓改价后，判断这根K线是否已经触及自定义止盈价或止损价。 */
export function customExitTouched(
  type: "forward" | "reverse",
  kind: "stop" | "take",
  target: string,
  close: string,
  high?: string,
  low?: string,
): boolean {
  const price = D(target);
  const last = D(close);
  const up = high ? D(high) : last;
  const down = low ? D(low) : last;
  if (kind === "take")
    return type === "forward" ? last.gte(price) || up.gte(price) : last.lte(price) || down.lte(price);
  return type === "forward" ? last.lte(price) || down.lte(price) : last.gte(price) || up.gte(price);
}

/** 开仓价按阈值取整后的止盈价或止损价，与引擎盘中触价使用同一口径。 */
export function positionExitPrice(
  openPrice: string,
  percent: string,
  type: "forward" | "reverse",
  asset: Asset,
  adverse = false,
): string {
  const target = exitTargetPrice(D(openPrice), D(percent), type, asset, adverse);
  return target.toFixed(asset === "stock" ? 2 : 3);
}

/**
 * 配对和持仓里的开平仓时间。已有年份时保留 YYYY/MM/DD。
 * 旧的 MM/DD 用K线补年份；同一天跨年时取序列里最晚的那一年，避免刷新后年份消失。
 */
export function formatTradeTime(time: string, series: Array<{ time: string }> = []): string {
  const raw = time.trim();
  if (!raw || raw === "—") return raw || "—";
  const dated = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(raw);
  if (dated) {
    const day = `${dated[1]}/${dated[2].padStart(2, "0")}/${dated[3].padStart(2, "0")}`;
    return dated[4] ? `${day} ${dated[4].padStart(2, "0")}:${dated[5]}` : day;
  }
  const legacy = /^(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/.exec(raw);
  if (!legacy) return raw;
  const month = legacy[1].padStart(2, "0");
  const day = legacy[2].padStart(2, "0");
  const clock = legacy[3] ? `${legacy[3].padStart(2, "0")}:${legacy[4]}` : "";
  let best = "";
  for (const point of series) {
    const key = barDayKey(point.time);
    const hit = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(key);
    if (!hit || hit[2] !== month || hit[3] !== day) continue;
    if (clock && !point.time.includes(clock)) continue;
    const stamped = clock ? `${hit[1]}/${month}/${day} ${clock}` : `${hit[1]}/${month}/${day}`;
    if (stamped > best) best = stamped;
  }
  return best || raw;
}

/** 把一次模拟结果里的开平仓时间写成带年份的稳定文本。 */
export function stampResultTimes<T extends {
  cycles: Array<{ openTime: string; closeTime: string }>;
  openPosition: { openTime: string; lastTime: string } | null;
  trades?: Array<{ time: string }>;
}>(result: T, series: Array<{ time: string }>): T {
  const stamp = (time: string) => formatTradeTime(time, series);
  let changed = false;
  const cycles = result.cycles.map((cycle) => {
    const openTime = stamp(cycle.openTime);
    const closeTime = stamp(cycle.closeTime);
    if (openTime === cycle.openTime && closeTime === cycle.closeTime) return cycle;
    changed = true;
    return { ...cycle, openTime, closeTime };
  });
  const stampPosition = <P extends { openTime: string; lastTime: string }>(pos: P): P => ({
    ...pos,
    openTime: stamp(pos.openTime),
    lastTime: stamp(pos.lastTime),
  });
  const openPosition = result.openPosition ? stampPosition(result.openPosition) : null;
  const openPositions = (result as { openPositions?: Array<{ openTime: string; lastTime: string }> }).openPositions
    ?.map((pos) => stampPosition(pos));
  if (
    openPosition &&
    result.openPosition &&
    (openPosition.openTime !== result.openPosition.openTime ||
      openPosition.lastTime !== result.openPosition.lastTime)
  )
    changed = true;
  if (openPositions?.some((pos, index) => {
    const prev = (result as { openPositions?: Array<{ openTime: string; lastTime: string }> }).openPositions?.[index];
    return !prev || prev.openTime !== pos.openTime || prev.lastTime !== pos.lastTime;
  }))
    changed = true;
  const trades = result.trades?.map((trade) => {
    const time = stamp(trade.time);
    if (time === trade.time) return trade;
    changed = true;
    return { ...trade, time };
  });
  if (!changed) return result;
  return { ...result, cycles, openPosition, ...(openPositions ? { openPositions } : {}), ...(trades ? { trades } : {}) };
}

function exitTargetPrice(
  openPrice: Decimal,
  movePercent: Decimal,
  type: "forward" | "reverse",
  asset: Asset,
  adverse = false,
): Decimal {
  const factor = movePercent.div(100);
  const raw = adverse
    ? type === "forward"
      ? openPrice.mul(D(1).minus(factor))
      : openPrice.mul(D(1).plus(factor))
    : type === "forward"
      ? openPrice.mul(D(1).plus(factor))
      : openPrice.mul(D(1).minus(factor));
  const tick = D(tickSize(asset));
  const units = raw.div(tick);
  // Profit targets round toward a harder-to-hit price; stops round toward a
  // worse fill, so the simulation never assumes a favourable tick.
  const roundUp = adverse ? type === "reverse" : type === "forward";
  return (roundUp ? units.ceil() : units.floor()).mul(tick);
}

function entryCapableKind(kind: AutoRuleKind): boolean {
  return ENTRY_RULE_KINDS.includes(kind);
}
/** 分批开仓只决定怎么开，不参与开仓信号的且/或判断。 */
function signalEntryKind(kind: AutoRuleKind): boolean {
  return entryCapableKind(kind) && kind !== "deadline" && kind !== "batchOpen";
}
/** Sub-rule applicability: exit-only kinds are always exit; universal kinds
 * default to both so they work wherever their composite applies. */
function effectiveRuleScope(rule: AutoRuleDef): AutoRuleScope {
  if (rule.kind === "batchOpen" || rule.kind === "deadline") return "entry";
  if (!entryCapableKind(rule.kind)) return "exit";
  return rule.type === "entry" || rule.type === "exit" || rule.type === "both"
    ? rule.type
    : "both";
}
function scopeAllows(scope: AutoRuleScope, context: "entry" | "exit"): boolean {
  return scope === "both" || scope === context;
}

function validateRuleDef(rule: AutoRuleDef, label: string): void {
  if (!rule || !ALL_RULE_KINDS.includes(rule.kind))
    throw new Error(`${label}类型无效`);
  if (rule.type !== undefined && !RULE_SCOPES.includes(rule.type))
    throw new Error(`${label}适用类型无效`);
  if (rule.kind === "deadline") {
    clockMinutes(rule.deadline, "14:45", `${label}截止时间`);
    return;
  }
  if (rule.kind === "batchOpen") {
    const count = rule.bars ?? 2;
    if (!Number.isInteger(count) || count < 2 || count > 10)
      throw new Error(`${label}分批开仓次数须为 2 至 10 的整数`);
    const step = num(rule.threshold ?? "", `${label}加仓幅度`);
    if (step.lte(0) || step.gt(50)) throw new Error(`${label}加仓幅度须在 0 至 50 之间`);
    return;
  }
  if (rule.kind === "time" || rule.kind === "exitTime") {
    timeWindowRanges(rule.windows ?? "", `${label}${rule.kind === "time" ? "开仓时间" : "平仓时间"}`);
    return;
  }
  if (rule.kind === "stagnation" || rule.kind === "hold" || rule.kind === "holdDays") {
    const bars =
      rule.kind === "hold" ? (rule.bars ?? 4)
      : rule.kind === "holdDays" ? (rule.bars ?? 5)
      : (rule.bars ?? 3);
    if (!Number.isInteger(bars) || bars < 1 || (rule.kind === "holdDays" && bars > 60))
      throw new Error(
        rule.kind === "holdDays"
          ? `${label}天数须为 1 至 60 的整数`
          : `${label}根数须为不小于1的整数`,
      );
    if (rule.kind === "stagnation") {
      const startBar = rule.startBar ?? 1;
      if (!Number.isInteger(startBar) || startBar < 1)
        throw new Error(`${label}起始根数须为不小于1的整数`);
    }
    return;
  }
  const value = num(rule.threshold ?? "", `${label}参数`);
  if (value.lt(0)) throw new Error(`${label}参数不能为负`);
  if (
    (rule.kind === "change" || rule.kind === "streak" || rule.kind === "move" || rule.kind === "profit" || rule.kind === "stop") &&
    value.gt(50)
  )
    throw new Error(
      `${label}${rule.kind === "move" || rule.kind === "profit" || rule.kind === "stop" ? "浮度" : "涨跌幅"}须在 0 至 50 之间`,
    );
  if (rule.kind === "deviation" && value.gt(20))
    throw new Error(`${label}偏离须在 0 至 20 之间`);
  if (rule.kind === "stop") {
    if (value.lte(0)) throw new Error(`${label}止损浮度须大于 0`);
    const cd = rule.cooldownBars ?? 2;
    if (!Number.isInteger(cd) || cd < 0 || cd > 16)
      throw new Error(`${label}冷却根数须为 0 至 16 的整数`);
    return;
  }
  if (rule.kind === "streak") {
    const bars = rule.bars ?? 3;
    if (!Number.isInteger(bars) || bars < 1 || bars > 16)
      throw new Error(`${label}连续根数须为 1 至 16 的整数`);
    if (rule.period && !STREAK_PERIODS[rule.period])
      throw new Error(`${label}K线周期无效`);
  }
}

function validateCompositeArray(
  groups: AutoTRuleGroup[] | undefined,
  options: {
    arrayLabel: string;
    groupLabel: (index: number) => string;
    defaultScope: "entry" | "exit";
    requireRules: boolean;
  },
): void {
  if (!groups) return;
  if (!Array.isArray(groups) || groups.length > 8)
    throw new Error(options.arrayLabel);
  groups.forEach((group, index) => {
    const label = options.groupLabel(index);
    if (!group || (group.logic !== "and" && group.logic !== "or"))
      throw new Error(`${label}的组合只能是 且 或 或`);
    if (group.type !== undefined && !RULE_SCOPES.includes(group.type))
      throw new Error(`${label}类型无效`);
    const hasRules = Array.isArray(group.rules) && group.rules.length > 0;
    if (hasRules) {
      if (group.rules!.length > 8)
        throw new Error(
          options.defaultScope === "entry" ? `${label}最多 8 条规则` : `${label}须有 1 至 8 条规则`,
        );
      group.rules!.forEach((rule, ruleIndex) =>
        validateRuleDef(rule, `${label}规则${ruleIndex + 1}`),
      );
      const scope = group.type ?? options.defaultScope;
      const context = scope === "entry" ? "entry" : "exit";
      const applicable = group.rules!.some(
        (rule) =>
          // The entry-side deadline only participates in the entry context;
          // its presence alone is enough to make a composite usable there.
          ((rule.kind === "deadline" || rule.kind === "batchOpen") && scope !== "exit") ||
          (rule.kind !== "deadline" && rule.kind !== "batchOpen" && scopeAllows(effectiveRuleScope(rule), context)),
      );
      if (!applicable)
        throw new Error(
          `${label}至少要有一条适用于${scope === "entry" ? "开仓" : scope === "exit" ? "平仓" : "开仓或平仓"}的规则`,
        );
    } else if (options.requireRules) {
      throw new Error(`${label}须有 1 至 8 条规则`);
    } else if (!(group.change || group.volume || group.deviation || group.time)) {
      throw new Error(`${label}至少要选择一条规则`);
    }
  });
}

function validateConfig(config: AutoTConfig): void {
  validateFees(config.fees);
  const qty = quantityInput(config.quantity);
  const base = quantityInput(config.baseQuantity);
  if (config.tradableQuantity !== undefined) {
    const tradable = quantityInput(config.tradableQuantity);
    if (base.lt(0)) throw new Error("底仓数量不能为负");
    if (tradable.lt(qty))
      throw new Error("可做T数量不能小于单次做T数量");
  } else if (base.lt(qty)) {
    throw new Error("底仓不能小于单次做T数量，否则没有可卖出的股票");
  }
  num(config.cash, "可用现金");
  if (D(config.cash).lt(0)) throw new Error("可用现金不能为负");
  const dev = num(config.deviation, "均价线偏离阈值");
  if (dev.lt(0) || dev.gt(20)) throw new Error("均价线偏离阈值须在 0 至 20 之间");
  const move = num(config.movePercent, "单股涨跌幅度");
  if (move.lt(0) || move.gt(50)) throw new Error("单股涨跌幅度须在 0 至 50 之间");
  if (!Number.isInteger(config.maxCycles) || config.maxCycles < 0)
    throw new Error("最多做T次数须为非负整数");
  const cooldown = config.openCooldownBars ?? 1;
  if (!Number.isInteger(cooldown) || cooldown < 0)
    throw new Error("开仓冷却K线根数须为非负整数");
  if (!Number.isInteger(config.maxHoldBars) || config.maxHoldBars < 0)
    throw new Error("最长持有分钟数须为非负整数");
  if (config.rules) {
    const groups = config.rules.groups;
    const hasRuleDefs = !!groups?.some((group) => group?.rules?.length);
    if (
      !hasRuleDefs &&
      !config.rules.change && !config.rules.volume && !config.rules.deviation && !config.rules.time
    )
      throw new Error("至少要启用一种做T规则");
    if (config.rules.logic && config.rules.logic !== "and" && config.rules.logic !== "or")
      throw new Error("规则组合只能是 且(and) 或 或(or)");
    validateCompositeArray(groups, {
      arrayLabel: "规则组最多 8 组",
      groupLabel: (index) => `规则组${index + 1}`,
      defaultScope: "entry",
      requireRules: false,
    });
    if (config.rules.change) {
      const pct = num(config.rules.changeThreshold, "单根涨跌幅阈值");
      if (pct.lt(0) || pct.gt(50)) throw new Error("单根涨跌幅阈值须在 0 至 50 之间");
    }
    if (config.rules.volume) {
      const times = num(config.rules.volumeMultiple, "成交量倍数");
      if (times.lt(0)) throw new Error("成交量倍数不能为负");
    }
    if (config.rules.stop) {
      const pct = num(config.rules.stopPercent ?? "0", "逆向止损浮度");
      if (pct.lte(0) || pct.gt(50)) throw new Error("逆向止损浮度须在 0 至 50 之间");
    }
    if (
      config.rules.lateBars !== undefined &&
      (!Number.isInteger(config.rules.lateBars) || config.rules.lateBars < 0)
    )
      throw new Error("尾盘禁开根数须为非负整数");
    if (config.rules.time) {
      const from = clockMinutes(config.rules.timeFrom, "09:30", "开仓起始时间");
      const to = clockMinutes(config.rules.timeTo, "15:00", "开仓结束时间");
      if (from > to) throw new Error("开仓起始时间不能晚于结束时间");
    }
  }
  if (config.exitGroups) {
    validateCompositeArray(config.exitGroups, {
      arrayLabel: "平仓规则组最多 8 组",
      groupLabel: (index) => `平仓规则组${index + 1}`,
      defaultScope: "exit",
      requireRules: true,
    });
  }
  if (config.globalEntry?.rules?.length) {
    validateCompositeArray([{ ...config.globalEntry, type: "entry" }], {
      arrayLabel: "全局开仓规则无效",
      groupLabel: () => "全局开仓规则",
      defaultScope: "entry",
      requireRules: true,
    });
  }
  if (config.globalExit?.rules?.length) {
    validateCompositeArray([{ ...config.globalExit, type: "exit" }], {
      arrayLabel: "平仓全局规则无效",
      groupLabel: () => "平仓全局规则",
      defaultScope: "exit",
      requireRules: true,
    });
  }
  const batchRules = (config.rules?.groups ?? [])
    .filter((group) => group.enabled !== false)
    .flatMap((group) => group.rules ?? [])
    .filter((rule) => rule.kind === "batchOpen");
  if (batchRules.length > 1) throw new Error("分批开仓规则只能添加一条");
  const batchCfg = batchRules[0]
    ? {
        count: batchRules[0].bars ?? 2,
        stepPercent: batchRules[0].threshold ?? "1",
        merge: batchRules[0].merge !== false,
      }
    : config.batchOpen;
  if (batchCfg) {
    const count = batchCfg.count;
    if (!Number.isInteger(count) || count < 2 || count > 10)
      throw new Error("分批开仓次数须为 2 至 10 的整数");
    const step = num(batchCfg.stepPercent, "分批开仓加仓幅度");
    if (step.lte(0) || step.gt(50)) throw new Error("分批开仓加仓幅度须在 0 至 50 之间");
    if (qty.lt(count * 100))
      throw new Error("每次T数量不足以按设定次数分批，每批至少 100 股");
  }
  timeWindowRanges(config.entryWindows ?? "", "开仓时间段");
  timeWindowRanges(config.exitWindows ?? "", "平仓时间段");
  if (config.stagnation?.enabled) {
    if (!Number.isInteger(config.stagnation.startBar) || config.stagnation.startBar < 1)
      throw new Error("盈利回落起始根数须为不小于1的整数");
    if (!Number.isInteger(config.stagnation.bars) || config.stagnation.bars < 1)
      throw new Error("盈利回落连续根数须为不小于1的整数");
  }
}

/**
 * VWAP-style average line. Real chart points carry cumulative turnover+volume,
 * so the line matches the app's yellow 均价线; hand-entered series fall back to
 * a volume-weighted running mean of price.
 */
export function averageLine(points: PricePoint[], sessionStarts?: number[]): string[] {
  const useTurnover =
    points.length > 0 &&
    points.some((p) => p.amount != null && p.volume != null && num(p.volume!, "成交量").gt(0));
  // The running-mean fallback must not leak volume weighting across days.
  const starts = new Set(sessionStarts ?? [0]);
  let cumAmount = D(0),
    cumVolume = D(0),
    weightedPrice = D(0),
    weight = D(0);
  return points.map((p, i) => {
    if (i > 0 && starts.has(i)) {
      weightedPrice = D(0);
      weight = D(0);
    }
    const price = num(p.price, "价格");
    if (useTurnover && p.amount != null && p.volume != null) {
      const volume = num(p.volume, "成交量");
      if (volume.gt(0)) {
        cumAmount = num(p.amount, "成交额");
        cumVolume = volume.mul(100);
        return cumAmount.div(cumVolume).toFixed(4);
      }
    }
    const w = p.volume != null && num(p.volume, "成交量").gt(0) ? num(p.volume, "成交量") : D(1);
    weightedPrice = weightedPrice.plus(price.mul(w));
    weight = weight.plus(w);
    return weightedPrice.div(weight).toFixed(4);
  });
}

interface OpenLeg {
  type: "forward" | "reverse";
  price: string;
  time: string;
  index: number;
  cycle: number;
  reason: string;
  openPathPeriod?: string;
  quantity?: string;
  avgPrice?: string;
  batches?: number;
  batchCount?: number;
  lastBatchPrice?: string;
  lastBatchIndex?: number;
  fills?: OpenFill[];
  favorableSeen?: boolean;
  stagnationCount?: number;
  customStopPrice?: string;
  customTakeProfitPrice?: string;
}

/** 把总开仓数量按 100 股整手拆成 count 批，余数放在最后一批。 */
export function splitBatchQuantities(total: string, count: number): string[] {
  const qty = quantityInput(total);
  if (!Number.isInteger(count) || count < 1) throw new Error("分批开仓次数须为正整数");
  if (count === 1) return [qty.toString()];
  const lots = qty.div(100);
  if (lots.lt(count)) throw new Error("每次T数量不足以按设定次数分批，每批至少 100 股");
  const baseLots = lots.div(count).floor();
  const parts: string[] = [];
  let used = D(0);
  for (let i = 0; i < count - 1; i++) {
    const part = baseLots.mul(100);
    parts.push(part.toString());
    used = used.plus(part);
  }
  parts.push(qty.minus(used).toString());
  return parts;
}

export function averageFillPrice(fills: OpenFill[], digits: number): string {
  let notional = D(0);
  let qty = D(0);
  for (const fill of fills) {
    notional = notional.plus(D(fill.price).mul(fill.quantity));
    qty = qty.plus(fill.quantity);
  }
  return qty.gt(0) ? notional.div(qty).toFixed(digits) : (fills[0]?.price ?? "0");
}

/** 按实际成交批次结算一轮做T。只有一笔时沿用原来的整笔口径。 */
export function settleOpenFills(
  type: "forward" | "reverse",
  fills: OpenFill[],
  closePrice: string,
  asset: Asset,
  fees: FeeProfile,
): { gross: string; fees: string; net: string } {
  const totalQty = fills.reduce((sum, fill) => sum.plus(fill.quantity), D(0)).toString();
  if (fills.length <= 1) {
    const openPrice = fills[0]?.price ?? closePrice;
    if (type === "forward") {
      const trip = calculateRoundTrip({
        asset,
        buyPrice: openPrice,
        sellPrice: closePrice,
        quantity: totalQty,
        fees,
      });
      return { gross: trip.gross, fees: trip.totalFees, net: trip.net };
    }
    const plan = estimatePlan({
      asset,
      buyPrice: closePrice,
      sellPrice: openPrice,
      buyQty: totalQty,
      sellQty: totalQty,
      fees,
    });
    return { gross: plan.gross, fees: plan.allocatedFees, net: plan.exactProfit };
  }
  let openAmount = D(0);
  let openFees = D(0);
  for (const fill of fills) {
    const fee = calculateFee({
      asset,
      side: type === "forward" ? "buy" : "sell",
      price: fill.price,
      quantity: fill.quantity,
      fees,
    });
    openAmount = openAmount.plus(fee.amount);
    openFees = openFees.plus(fee.total);
  }
  const closeFee = calculateFee({
    asset,
    side: type === "forward" ? "sell" : "buy",
    price: closePrice,
    quantity: totalQty,
    fees,
  });
  const gross = type === "forward" ? D(closeFee.amount).minus(openAmount) : openAmount.minus(closeFee.amount);
  const feeTotal = openFees.plus(closeFee.total);
  return {
    gross: gross.toFixed(2),
    fees: feeTotal.toFixed(2),
    net: gross.minus(feeTotal).toFixed(2),
  };
}

/**
 * Deterministic simulation of均价线偏离+价差门槛 over a fixed price series.
 * One leg is open at a time; completed cycles restore the opening position but
 * reduce same-day sellable shares because shares bought today are T+1 locked.
 */
export function runAutoT(config: AutoTConfig, points: PricePoint[]): AutoTResult {
  validateConfig(config);
  const notes: string[] = [];
  if (!points.length) throw new Error("价格序列为空，无法回测");
  for (const p of points) priceInput(p.price, config.asset);

  const qty = quantityInput(config.quantity);
  const base = quantityInput(config.baseQuantity);
  // Core holding is ring-fenced; only the tradable pool is consumed by T.
  const tradable =
    config.tradableQuantity !== undefined
      ? quantityInput(config.tradableQuantity)
      : base;
  const openingPosition = config.tradableQuantity !== undefined ? base.plus(tradable) : base;
  const dev = num(config.deviation, "均价线偏离阈值").div(100);
  const minMove = num(config.movePercent, "单股涨跌幅度");
  const rules = config.rules ?? {
    change: false,
    changeThreshold: "0",
    volume: false,
    volumeMultiple: "0",
    deviation: true,
  };
  const timeFrom = rules.time ? clockMinutes(rules.timeFrom, "09:30", "开仓起始时间") : 0;
  const timeTo = rules.time ? clockMinutes(rules.timeTo, "15:00", "开仓结束时间") : 0;
  // New multi-window entry settings take precedence; the legacy single window
  // remains the fallback for older saved scopes.
  const windowTexts = parseTimeWindows(config.entryWindows ?? "");
  const entryRanges: WindowRange[] = rules.time
    ? windowTexts.length
      ? timeWindowRanges(config.entryWindows ?? "", "开仓时间段")
      : [[timeFrom, timeTo]]
    : [];
  const exitRanges = timeWindowRanges(config.exitWindows ?? "", "平仓时间段");
  const stagnation = config.stagnation?.enabled ? config.stagnation : null;
  const stopEnabled = Boolean(rules.stop);
  const stopPct = stopEnabled ? num(rules.stopPercent ?? "0", "逆向止损浮度") : D(0);
  const lateBars = rules.lateBars ?? 0;
  const maxShared = tradable.div(qty).floor().toNumber();
  const batchRule = (config.rules?.groups ?? [])
    .filter((group) => group.enabled !== false)
    .flatMap((group) => group.rules ?? [])
    .find((rule) => rule.kind === "batchOpen");
  const batchOpenCfg = batchRule
    ? {
        count: batchRule.bars ?? 2,
        stepPercent: batchRule.threshold ?? "1",
        merge: batchRule.merge !== false,
      }
    : config.batchOpen;
  const batchMerge = batchOpenCfg ? batchOpenCfg.merge !== false : true;
  const batchPlan = batchOpenCfg
    ? splitBatchQuantities(config.quantity, batchOpenCfg.count)
    : [config.quantity];
  const batchStep = batchOpenCfg ? num(batchOpenCfg.stepPercent, "分批开仓加仓幅度") : D(0);
  const firstQtyText = batchPlan[0];
  const firstQty = quantityInput(firstQtyText);
  const legQtyText = (leg: OpenLeg) => leg.quantity ?? config.quantity;
  const legRefPrice = (leg: OpenLeg) => leg.avgPrice ?? leg.price;
  const legFills = (leg: OpenLeg): OpenFill[] =>
    leg.fills?.length
      ? leg.fills
      : [{ price: leg.price, quantity: legQtyText(leg), time: leg.time }];

  // Normalise session boundaries: last bar always closes the final session.
  const breaks = [
    ...new Set(
      (config.sessionEnds ?? []).filter(
        (i) => Number.isInteger(i) && i >= 0 && i < points.length - 1,
      ),
    ),
  ].sort((a, b) => a - b);
  const sessionEndList = [...breaks, points.length - 1];
  const sessionStartList = sessionEndList.map((end, s) => (s === 0 ? 0 : sessionEndList[s - 1] + 1));
  const sessionOf = new Array<number>(points.length).fill(0);
  const isSessionEnd = new Array<boolean>(points.length).fill(false);
  for (let s = 0; s < sessionEndList.length; s++) {
    for (let i = sessionStartList[s]; i <= sessionEndList[s]; i++) sessionOf[i] = s;
    isSessionEnd[sessionEndList[s]] = true;
  }
  // A still-running session has no closing bar yet; don't force-close there.
  if (config.lastSessionOpen) isSessionEnd[points.length - 1] = false;

  const avgLine = averageLine(points, sessionStartList);
  const trades: SimTrade[] = [];
  const cycles: SimCycle[] = [];
  const equity: EquityPoint[] = [];
  const resume = config.resume;
  const startIndex = resume ? resume.startIndex : 0;
  if (resume && (startIndex < 0 || startIndex > points.length))
    throw new Error("续跑起点无效");
  let cash = resume ? D(resume.cash) : D(config.cash);
  let available = resume ? D(resume.available) : tradable;
  let legs: OpenLeg[] = resume?.opens?.length
    ? resume.opens.filter((item): item is NonNullable<typeof item> => !!item).map((item) => ({ ...item }))
    : resume?.open
      ? [{ ...resume.open }]
      : [];
  let open: OpenLeg | null = legs[0] ?? null;
  let batchFilled = resume?.batchFilled ?? (legs.length ? (legs[0].batches ?? legs.length) : 0);
  let lastBatchPrice = resume?.lastBatchPrice ?? legs[legs.length - 1]?.lastBatchPrice ?? legs[legs.length - 1]?.price ?? "";
  let lastBatchIndex = resume?.lastBatchIndex ?? legs[legs.length - 1]?.lastBatchIndex ?? legs[legs.length - 1]?.index ?? -1;
  let cycleNo = resume ? resume.cycleNo : 0;
  let roundsStarted = resume?.roundsStarted ?? resume?.cycleNo ?? 0;
  // Profit-protection exit state, reset on every new leg and every close.
  let favorableSeen = resume ? resume.favorableSeen : false;
  let stagnationCount = resume ? resume.stagnationCount : 0;
  let cumulativeNet = resume ? D(resume.cumulativeNet) : D(0);
  let peak = resume ? D(resume.peak) : D(0),
    maxDrawdown = resume ? D(resume.maxDrawdown) : D(0);
  let lastOpenIndex: number | null = resume ? resume.lastOpenIndex : null;
  if (resume) {
    cycles.push(...resume.cycles);
    trades.push(...resume.trades);
  }
  const openCooldown = config.openCooldownBars ?? 1;

  const closeLeg = (
    p: PricePoint,
    index: number,
    avg: string,
    closeReason: string,
    exitPrice?: string,
    exitTime?: string,
  ) => {
    if (!open) return;
    const leg = open;
    const price = exitPrice ?? p.price;
    const liveLastIndex = (config.liveSeriesLength ?? points.length) - 1;
    const closeTime =
      exitTime ??
      (config.forceCloseAtEnd === false && config.liveExecutionTime && index === liveLastIndex
        ? config.liveExecutionTime
        : p.time);
    const fills = legFills(leg);
    const fillQtyText = fills.reduce((sum, fill) => sum.plus(fill.quantity), D(0)).toString();
    const settled = settleOpenFills(leg.type, fills, price, config.asset, config.fees);
    const gross = D(settled.gross);
    const fees = D(settled.fees);
    const net = D(settled.net);
    if (leg.type === "forward") {
      available = available.minus(fillQtyText);
      const sell = calculateFee({
        asset: config.asset, side: "sell", price, quantity: fillQtyText, fees: config.fees,
      });
      cash = cash.plus(D(sell.cash));
      trades.push({
        index, time: closeTime, side: "sell", price, quantity: fillQtyText, avg,
        cycle: leg.cycle, reason: closeReason,
      });
    } else {
      const buy = calculateFee({
        asset: config.asset, side: "buy", price, quantity: fillQtyText, fees: config.fees,
      });
      if (cash.lt(D(buy.cash)))
        notes.push(`${closeTime} 现金不足以回补反T卖出，按模拟口径允许资金为负，请核对资金`);
      cash = cash.minus(D(buy.cash));
      trades.push({
        index, time: closeTime, side: "buy", price, quantity: fillQtyText, avg,
        cycle: leg.cycle, reason: closeReason,
      });
    }
    cycles.push({
      index: leg.cycle,
      type: leg.type,
      quantity: fillQtyText,
      openTime: leg.time,
      openPrice: leg.price,
      ...(fills.length > 1 ? { avgOpenPrice: legRefPrice(leg), fills: fills.map((fill) => ({ ...fill })) } : {}),
      closeTime,
      closePrice: price,
      gross: settled.gross,
      fees: settled.fees,
      net: settled.net,
      closeReason,
      openReason: leg.reason,
      ...(leg.openPathPeriod ? { openPathPeriod: leg.openPathPeriod } : {}),
    });
    cumulativeNet = cumulativeNet.plus(net);
    peak = Decimal.max(peak, cumulativeNet);
    maxDrawdown = Decimal.max(maxDrawdown, peak.minus(cumulativeNet));
    legs = legs.filter((item) => item !== leg);
    open = legs[0] ?? null;
    if (!legs.length) {
      batchFilled = 0;
      lastBatchPrice = "";
      lastBatchIndex = -1;
    }
    favorableSeen = false;
    stagnationCount = 0;
  };

  /** Change of the current bar vs the previous close, in percent.
   *  A day's first bar uses the previous session's close (or config.seed for
   *  the very first session), never an overnight gap inside a cumulative series. */
  const prevCloseOf = (i: number): Decimal | null => {
    const s = sessionOf[i];
    let prevText: string | undefined;
    if (i > sessionStartList[s]) prevText = points[i - 1].price;
    else if (s > 0) prevText = points[sessionEndList[s - 1]].price;
    else prevText = config.seed?.price;
    if (!prevText) return null;
    const prev = num(prevText, "价格");
    return prev.gt(0) ? prev : null;
  };
  const barOpenPx = (i: number): Decimal => {
    const p = points[i];
    if (p.open) return num(p.open, "开盘价");
    return prevCloseOf(i) ?? num(p.price, "价格");
  };
  const barHighPx = (i: number): Decimal =>
    points[i].high ? num(points[i].high!, "最高价") : num(points[i].price, "价格");
  const barLowPx = (i: number): Decimal =>
    points[i].low ? num(points[i].low!, "最低价") : num(points[i].price, "价格");
  const changeAt = (i: number, at: Decimal): Decimal | null => {
    const prev = prevCloseOf(i);
    if (!prev) return null;
    return at.minus(prev).div(prev).mul(100);
  };
  const priceDigits = config.asset === "stock" ? 2 : 3;
  const formatPrice = (value: Decimal) => value.toFixed(priceDigits);

  /** 已开仓后，正T再跌、反T再涨达到加仓幅度时补下一批。平仓优先，同一根回测K线不加仓。 */
  const tryAddBatches = (i: number, p: PricePoint, price: Decimal, avgText: string): boolean => {
    if (!legs.length || batchPlan.length <= 1) return false;
    const leg = legs[0];
    open = leg;
    let added = false;
    const liveLastIndex = (config.liveSeriesLength ?? points.length) - 1;
    const liveLast = live && i === liveLastIndex;
    const filledBatches = () => (batchMerge ? (leg.batches ?? 1) : batchFilled);
    while (filledBatches() < batchPlan.length) {
      if (live && config.holdLiveExit) {
        const filled = config.liveFilledOpens ?? [];
        const waitLeg = batchMerge ? leg : legs[legs.length - 1];
        const count = waitLeg.fills?.length ?? 1;
        let ready = true;
        for (let fillIndex = 0; fillIndex < count; fillIndex++) {
          if (!filled.includes(batchFillKey(waitLeg, fillIndex))) ready = false;
        }
        if (!ready) break;
      }
      const nextIndex = filledBatches();
      const nextQty = batchPlan[nextIndex];
      const lastPrice = D(batchMerge ? (leg.lastBatchPrice ?? leg.price) : (lastBatchPrice || leg.price));
      const trigger = entryTriggerPrice(lastPrice, batchStep, leg.type, config.asset);
      const lastIndex = batchMerge ? (leg.lastBatchIndex ?? leg.index) : (lastBatchIndex >= 0 ? lastBatchIndex : leg.index);
      let fill: Decimal | null = null;
      let fillTime = p.time;
      if (liveLast && lastIndex === i) {
        const moved = leg.type === "forward" ? price.lte(trigger) : price.gte(trigger);
        if (moved) fill = price;
        if (config.liveExecutionTime) fillTime = config.liveExecutionTime;
      } else if (i > lastIndex) {
        fill = touchFillPrice(
          trigger,
          barOpenPx(i),
          barHighPx(i),
          barLowPx(i),
          leg.type === "forward" ? "down" : "up",
        );
      } else break;
      if (!fill) break;
      const fillText = formatPrice(fill);
      if (leg.type === "forward") {
        const buy = calculateFee({
          asset: config.asset, side: "buy", price: fillText, quantity: nextQty, fees: config.fees,
        });
        if (cash.lt(D(buy.cash))) {
          notes.push(`${fillTime} 现金不足，分批开仓第${nextIndex + 1}批未执行`);
          break;
        }
        cash = cash.minus(D(buy.cash));
      } else {
        if (available.lt(quantityInput(nextQty))) {
          notes.push(`${fillTime} 可做T数量不足，分批开仓第${nextIndex + 1}批未执行`);
          break;
        }
        const sell = calculateFee({
          asset: config.asset, side: "sell", price: fillText, quantity: nextQty, fees: config.fees,
        });
        cash = cash.plus(D(sell.cash));
        available = available.minus(nextQty);
      }
      if (!batchMerge) {
        cycleNo++;
        const nextLeg: OpenLeg = {
          type: leg.type,
          price: fillText,
          time: fillTime,
          index: i,
          cycle: cycleNo,
          reason: `分批开仓第${nextIndex + 1}批`,
          ...(leg.openPathPeriod ? { openPathPeriod: leg.openPathPeriod } : {}),
          quantity: nextQty,
          avgPrice: fillText,
          batches: 1,
          fills: [{ price: fillText, quantity: nextQty, time: fillTime }],
        };
        legs.push(nextLeg);
        batchFilled = nextIndex + 1;
        lastBatchPrice = fillText;
        lastBatchIndex = i;
        trades.push({
          index: i,
          time: fillTime,
          side: leg.type === "forward" ? "buy" : "sell",
          price: fillText,
          quantity: nextQty,
          avg: avgText,
          cycle: cycleNo,
          reason: nextLeg.reason,
        });
        added = true;
        continue;
      }
      const fills = [
        ...(leg.fills ?? [{ price: leg.price, quantity: leg.quantity ?? firstQtyText, time: leg.time }]),
        { price: fillText, quantity: nextQty, time: fillTime },
      ];
      leg.fills = fills;
      leg.quantity = fills.reduce((sum, item) => sum.plus(item.quantity), D(0)).toString();
      leg.avgPrice = averageFillPrice(fills, priceDigits);
      delete leg.customStopPrice;
      delete leg.customTakeProfitPrice;
      leg.batches = nextIndex + 1;
      leg.lastBatchPrice = fillText;
      leg.lastBatchIndex = i;
      batchFilled = nextIndex + 1;
      lastBatchPrice = fillText;
      lastBatchIndex = i;
      trades.push({
        index: i,
        time: fillTime,
        side: leg.type === "forward" ? "buy" : "sell",
        price: fillText,
        quantity: nextQty,
        avg: avgText,
        cycle: leg.cycle,
        reason: `分批开仓第${nextIndex + 1}批`,
      });
      added = true;
    }
    return added;
  };

  const barChangePct = (i: number): Decimal | null => changeAt(i, num(points[i].price, "价格"));

  const isDailyBar = (time: string) => isDailyBarTime(time);
  const dailySeries = points.length > 0 && points.every((point) => isDailyBar(point.time));

  /** This bar's traded volume (increment of the day's cumulative series), in lots. */
  const barVolume = (i: number): Decimal | null => {
    const point = points[i];
    if (point.barVolume) {
      const own = num(point.barVolume, "成交量");
      return own.gt(0) ? own : null;
    }
    if (!point.volume) return null;
    const cum = num(point.volume, "成交量");
    // 日线每根就是当日成交量，不能再减去上一交易日的量。
    if (isDailyBar(point.time)) return cum.gt(0) ? cum : null;
    // Cumulative volume resets every trading day.
    if (i === sessionStartList[sessionOf[i]]) return cum;
    if (!points[i - 1].volume) return null;
    const inc = cum.minus(num(points[i - 1].volume!, "成交量"));
    return inc.gt(0) ? inc : null;
  };

  /** Current bar volume divided by the previous bar volume (both increments). */
  const barVolumeTimes = (i: number): Decimal | null => {
    const cur = barVolume(i);
    if (!cur) return null;
    const s = sessionOf[i];
    let prev: Decimal | null = null;
    if (i > sessionStartList[s]) prev = barVolume(i - 1);
    else if (s > 0) prev = barVolume(sessionEndList[s - 1]);
    else if (config.seed?.volume) prev = num(config.seed.volume, "上一根成交量");
    if (!prev || prev.lte(0)) return null;
    return cur.div(prev);
  };

  /**
   * Streak rules may name their own K-line period. Such a rule is evaluated on
   * the auxiliary series aligned to the current main bar (last closed bar of
   * that period), so a 15-minute streak can gate a 5-minute strategy without
   * looking into the future. Missing series fall back to the main period.
   */
  const mainStreak: StreakSeries = { points, starts: sessionStartList };
  const auxStreak = new Map<string, { series: StreakSeries; at: (number | null)[] }>();
  for (const [key, seriesPoints] of Object.entries(config.streakSeries ?? {})) {
    if (!STREAK_PERIODS[key] || !Array.isArray(seriesPoints)) continue;
    auxStreak.set(key, {
      series: buildStreakSeries(seriesPoints, key),
      at: alignStreakIndices(points, seriesPoints, key),
    });
  }
  const formingDailyBar = (i: number): PricePoint => {
    const day = barDayKey(points[i].time);
    let start = i;
    while (start > 0 && barDayKey(points[start - 1].time) === day) start--;
    let high = barHighPx(start);
    let low = barLowPx(start);
    for (let k = start + 1; k <= i; k++) {
      high = Decimal.max(high, barHighPx(k));
      low = Decimal.min(low, barLowPx(k));
    }
    return {
      time: day,
      price: points[i].price,
      open: points[start].open ?? points[start].price,
      high: high.toFixed(priceDigits),
      low: low.toFixed(priceDigits),
    };
  };
  const streakInfo = (i: number, bars: number, period?: string) => {
    // 指定了周期就必须用该周期序列；缺失时不退回当前回测周期。
    if (period && !auxStreak.has(period)) return null;
    const aux = period ? auxStreak.get(period) : undefined;
    const series = aux?.series ?? mainStreak;
    const index = aux ? aux.at[i] : i;
    if (index === null || index === undefined) return null;
    if (
      aux &&
      period === "day" &&
      barDayKey(series.points[index]?.time ?? "") === barDayKey(points[i].time)
    ) {
      const formed = series.points.slice();
      formed[index] = formingDailyBar(i);
      return streakInfoOn({ ...series, points: formed }, index, bars);
    }
    return streakInfoOn(series, index, bars);
  };

  /** Each group evaluates its own rule instances; groups are OR'ed. Time is a
   * regular rule with its own windows, unless legacy global windows are used. */
  type EntryHit = {
    reasons: string[];
    fill: string;
    triggers: Decimal[];
    logic: "and" | "or";
    pathLocated?: LocatedPathEntry | null;
    timeRanges?: WindowRange[][];
  };
  const entryFillFromTriggers = (
    type: "forward" | "reverse",
    i: number,
    triggers: Decimal[],
    logic: "and" | "or",
  ): string => {
    const close = num(points[i].price, "价格");
    if (!triggers.length) return formatPrice(close);
    const openPx = barOpenPx(i);
    const high = barHighPx(i);
    const low = barLowPx(i);
    const side = type === "reverse" ? "up" : "down";
    if (logic === "and") {
      const need = type === "reverse" ? Decimal.max(...triggers) : Decimal.min(...triggers);
      const fill = touchFillPrice(need, openPx, high, low, side);
      return formatPrice(fill ?? close);
    }
    const hits = triggers
      .map((trigger) => ({ trigger, fill: touchFillPrice(trigger, openPx, high, low, side) }))
      .filter((item): item is { trigger: Decimal; fill: Decimal } => item.fill !== null);
    if (!hits.length) return formatPrice(close);
    hits.sort((a, b) => a.trigger.minus(openPx).abs().comparedTo(b.trigger.minus(openPx).abs()));
    return formatPrice(hits[0].fill);
  };

  /**
   * 更小周期只解释开仓/平仓在盘中的先后顺序与确认时间，不参与主周期开仓规则本身。
   * 支持多档更小周期按优先级回退（如 1分钟 -> 5分钟）。
   * 已收盘的主周期K线必须被更小周期走到同一结束时刻；当日未收盘的最后一根可以只走到目前已有的更小周期。
   */
  const mainDays = seriesTimeline(points);
  const mainBarKey = (i: number) =>
    mainDays[i] * 1440 + (isDailyBar(points[i].time) ? SESSION_END_MIN : seriesClock(points[i].time));
  interface CompiledPathSource {
    period: string;
    points: PricePoint[];
    days: number[];
    shift: number;
    slice: (i: number) => number[] | null;
  }
  const rawPathList: PathSeriesItem[] =
    Array.isArray(config.pathSeriesList) && config.pathSeriesList.length
      ? config.pathSeriesList.filter((item) => Array.isArray(item.points) && item.points.length > 0)
      : Array.isArray(config.pathSeries) && config.pathSeries.length
        ? [{ period: "", points: config.pathSeries }]
        : [];
  const pathSources: CompiledPathSource[] = rawPathList.map((item) => {
    const srcPoints = item.points;
    const days = seriesTimeline(srcPoints);
    const shift =
      points.length &&
      srcPoints.length &&
      barDayKey(points[points.length - 1].time) === barDayKey(srcPoints[srcPoints.length - 1].time)
        ? mainDays[mainDays.length - 1] - days[days.length - 1]
        : 0;
    const barKey = (j: number) => (days[j] + shift) * 1440 + seriesClock(srcPoints[j].time);
    const slice = (i: number): number[] | null => {
      if (!srcPoints.length) return null;
      if (!isDailyBar(points[i].time) && barClock(points[i].time) === null) return null;
      const end = mainBarKey(i);
      const day = barDayKey(points[i].time);
      let before: number | null = null;
      if (i > 0 && barDayKey(points[i - 1].time) === day && !isDailyBar(points[i].time))
        before = mainBarKey(i - 1);
      else if (
        config.pathBefore &&
        barDayKey(config.pathBefore) === day &&
        !isDailyBar(points[i].time)
      ) {
        before = mainDays[i] * 1440 + seriesClock(config.pathBefore);
      }
      const ids: number[] = [];
      for (let j = 0; j < srcPoints.length; j++) {
        if (days[j] + shift !== mainDays[i]) continue;
        const key = barKey(j);
        if (before !== null && key <= before) continue;
        if (key > end) continue;
        ids.push(j);
      }
      if (!ids.length) return null;
      const forming = Boolean(config.lastSessionOpen) && i === points.length - 1;
      if (!forming) {
        const lastClock = seriesClock(srcPoints[ids[ids.length - 1]].time);
        const need = isDailyBar(points[i].time) ? SESSION_END_MIN : seriesClock(points[i].time);
        if (lastClock !== need) return null;
      }
      return ids;
    };
    return { period: item.period, points: srcPoints, days, shift, slice };
  });
  const mainUseTurnover =
    points.length > 0 &&
    points.some((p) => p.amount != null && p.volume != null && num(p.volume!, "成交量").gt(0));
  const priorWeighted: Decimal[] = [];
  const priorWeight: Decimal[] = [];
  {
    let wp = D(0);
    let wSum = D(0);
    for (let i = 0; i < points.length; i++) {
      if (i > 0 && sessionStartList[sessionOf[i]] === i) {
        wp = D(0);
        wSum = D(0);
      }
      priorWeighted.push(wp);
      priorWeight.push(wSum);
      const px = num(points[i].price, "价格");
      const w = points[i].volume != null && num(points[i].volume!, "成交量").gt(0)
        ? num(points[i].volume!, "成交量")
        : D(1);
      wp = wp.plus(px.mul(w));
      wSum = wSum.plus(w);
    }
  }
  const pathAvgSeries = (src: CompiledPathSource, i: number, ids: number[]): Decimal[] => {
    const srcUseTurnover =
      mainUseTurnover &&
      src.points.some((p) => p.amount != null && p.volume != null && num(p.volume!, "成交量").gt(0));
    const sameDayPrev = i > sessionStartList[sessionOf[i]];
    if (srcUseTurnover) {
      let cumAmt =
        sameDayPrev && points[i - 1].amount != null ? num(points[i - 1].amount!, "成交额") : D(0);
      let cumVol =
        sameDayPrev && points[i - 1].volume != null ? num(points[i - 1].volume!, "成交量") : D(0);
      return ids.map((j) => {
        const bar = src.points[j];
        if (bar.amount != null && bar.volume != null) {
          const curAmt = num(bar.amount, "成交额");
          const curVol = num(bar.volume, "成交量");
          const hasPrev =
            j > 0 &&
            src.days[j] === src.days[j - 1] &&
            src.points[j - 1].amount != null &&
            src.points[j - 1].volume != null;
          const incAmt = hasPrev ? curAmt.minus(num(src.points[j - 1].amount!, "成交额")) : curAmt;
          const incVol = hasPrev ? curVol.minus(num(src.points[j - 1].volume!, "成交量")) : curVol;
          if (incAmt.gt(0) && incVol.gt(0)) {
            cumAmt = cumAmt.plus(incAmt);
            cumVol = cumVol.plus(incVol);
          }
        }
        return cumVol.gt(0) ? cumAmt.div(cumVol.mul(100)) : num(bar.price, "价格");
      });
    }
    let wp = priorWeighted[i];
    let wSum = priorWeight[i];
    return ids.map((j) => {
      const bar = src.points[j];
      const close = num(bar.price, "价格");
      let w = D(1);
      if (bar.volume != null) {
        const curVol = num(bar.volume, "成交量");
        const hasPrev =
          j > 0 && src.days[j] === src.days[j - 1] && src.points[j - 1].volume != null;
        const incVol = hasPrev ? curVol.minus(num(src.points[j - 1].volume!, "成交量")) : curVol;
        if (incVol.gt(0)) w = incVol;
      }
      wp = wp.plus(close.mul(w));
      wSum = wSum.plus(w);
      return wSum.gt(0) ? wp.div(wSum) : close;
    });
  };
  type PathDevView = {
    source: CompiledPathSource;
    ids: number[];
    closes: Decimal[];
    avgs: Decimal[];
    devs: Decimal[];
  };
  const live = config.forceCloseAtEnd === false;
  const batchFillKey = (leg: OpenLeg, fillIndex: number) => {
    const fill = leg.fills?.[fillIndex];
    if (!fill || fillIndex === 0) return `${leg.time}|${leg.price}|${leg.type}`;
    return `${leg.time}|${fill.price}|${leg.type}|${fillIndex + 1}`;
  };
  const liveExitHeld = (leg: OpenLeg | null) => {
    if (!live || !config.holdLiveExit || !leg) return false;
    const filled = config.liveFilledOpens ?? [];
    const count = leg.fills?.length ?? 1;
    for (let fillIndex = 0; fillIndex < count; fillIndex++) {
      if (!filled.includes(batchFillKey(leg, fillIndex))) return true;
    }
    return false;
  };
  /** 实盘最后一根未走完时，K线时间是该根收盘时刻，开仓窗口必须按当前成交时间判断。 */
  const liveWindowTime = (i: number): string => {
    const liveLastIndex = (config.liveSeriesLength ?? points.length) - 1;
    if (live && config.liveExecutionTime && i === liveLastIndex) return config.liveExecutionTime;
    return points[i].time;
  };
  const pathDevCache = new Map<number, PathDevView | null>();
  const getPathDevView = (i: number): PathDevView | null => {
    if (live) return null;
    if (pathDevCache.has(i)) return pathDevCache.get(i)!;
    for (const src of pathSources) {
      const ids = src.slice(i);
      if (!ids) continue;
      const avgs = pathAvgSeries(src, i, ids);
      const closes = ids.map((j) => num(src.points[j].price, "价格"));
      const devs = closes.map((c, idx) =>
        avgs[idx].gt(0) ? c.minus(avgs[idx]).div(avgs[idx]).mul(100) : D(0),
      );
      const view: PathDevView = { source: src, ids, closes, avgs, devs };
      pathDevCache.set(i, view);
      return view;
    }
    pathDevCache.set(i, null);
    return null;
  };

  const pathOpenPx = (src: CompiledPathSource, j: number) =>
    src.points[j].open ? num(src.points[j].open!, "开盘价") : num(src.points[j].price, "价格");
  const pathHighPx = (src: CompiledPathSource, j: number) =>
    src.points[j].high ? num(src.points[j].high!, "最高价") : num(src.points[j].price, "价格");
  const pathLowPx = (src: CompiledPathSource, j: number) =>
    src.points[j].low ? num(src.points[j].low!, "最低价") : num(src.points[j].price, "价格");
  const fillOnPathBar = (
    src: CompiledPathSource,
    type: "forward" | "reverse",
    j: number,
    triggers: Decimal[],
    logic: "and" | "or",
  ): string | null => {
    if (!triggers.length) return formatPrice(num(src.points[j].price, "价格"));
    const openPx = pathOpenPx(src, j);
    const high = pathHighPx(src, j);
    const low = pathLowPx(src, j);
    const side = type === "reverse" ? "up" : "down";
    if (logic === "and") {
      const need = type === "reverse" ? Decimal.max(...triggers) : Decimal.min(...triggers);
      const fill = touchFillPrice(need, openPx, high, low, side);
      return fill ? formatPrice(fill) : null;
    }
    const hits = triggers
      .map((trigger) => ({ trigger, fill: touchFillPrice(trigger, openPx, high, low, side) }))
      .filter((item): item is { trigger: Decimal; fill: Decimal } => item.fill !== null);
    if (!hits.length) return null;
    hits.sort((a, b) => a.trigger.minus(openPx).abs().comparedTo(b.trigger.minus(openPx).abs()));
    return formatPrice(hits[0].fill);
  };
  type LocatedPathEntry = {
    source: CompiledPathSource;
    fill: string;
    time: string;
    entryPath: number;
    period?: string;
  };
  const locatePathEntry = (
    type: "forward" | "reverse",
    i: number,
    hit: EntryHit,
  ): LocatedPathEntry | null => {
    const allowedTime = (time: string) =>
      !hit.timeRanges?.length || hit.timeRanges.every((ranges) => inWindows(time, ranges, true));
    for (const src of pathSources) {
      const ids = src.slice(i);
      if (!ids) continue;
      // 量比、时间这类信号在主周期走完才成立，开仓价仍用主周期成交价，当根没有后续更小周期可确认平仓。
      if (!hit.triggers.length) {
        const eligible = ids.filter((id) => allowedTime(src.points[id].time));
        if (!eligible.length) return null;
        const last = eligible[eligible.length - 1];
        return {
          source: src,
          fill: hit.fill,
          time: src.points[last].time,
          entryPath: last,
          period: src.period || undefined,
        };
      }
      for (const id of ids) {
        if (!allowedTime(src.points[id].time)) continue;
        const fill = fillOnPathBar(src, type, id, hit.triggers, hit.logic);
        if (fill) {
          return {
            source: src,
            fill,
            time: src.points[id].time,
            entryPath: id,
            period: src.period || undefined,
          };
        }
      }
      // 当档更小周期已完整覆盖该主K线但在开仓时间窗内未触及，不再回退到更粗周期或窗口外K线。
      if (hit.timeRanges?.length) return null;
    }
    return null;
  };
  /** 开仓所在的那根更小周期不能用来确认之后的价格走向。 */
  const pathProfitAfter = (
    leg: OpenLeg,
    located: LocatedPathEntry,
    i: number,
  ): { reason: string; price: string; time: string } | null => {
    const src = located.source;
    const ids = src.slice(i);
    if (!ids) return null;
    const openPrice = D(legRefPrice(leg));
    const openQty = legQtyText(leg);
    for (const id of ids) {
      if (id <= located.entryPath) continue;
      const bar = src.points[id];
      const close = num(bar.price, "价格");
      const extremeText = leg.type === "forward" ? bar.high : bar.low;
      const hasRange = extremeText != null && extremeText !== "";
      const extreme = hasRange ? D(extremeText!) : close;
      const movePct = (at: Decimal) =>
        leg.type === "forward"
          ? at.minus(openPrice).div(openPrice).mul(100)
          : openPrice.minus(at).div(openPrice).mul(100);
      const profitFill = (trigger: Decimal) =>
        formatPrice(
          touchFillPrice(
            trigger,
            pathOpenPx(src, id),
            pathHighPx(src, id),
            pathLowPx(src, id),
            leg.type === "forward" ? "up" : "down",
          ) ?? trigger,
        );
      if (exitCompositeMode) {
        for (let gi = 0; gi < exitGroups.length; gi++) {
          const group = exitGroups[gi];
          const rules = exitRulesOf(group).filter((rule) => rule.kind !== "stop");
          if (!rules.length) continue;
          const checks = rules.map((rule) => {
            if (rule.kind !== "move" && rule.kind !== "profit") return { rule, ok: false, fill: null as string | null };
            const need = rule.threshold!;
            const custom = leg.customTakeProfitPrice;
            const profitAt = (at: Decimal) =>
              rule.kind === "profit"
                ? legProfitPct(legRefPrice(leg), formatPrice(at), leg.type, config.asset, openQty, config.fees)
                : movePct(at);
            const ok = custom
              ? customExitTouched(leg.type, "take", custom, close.toString(), bar.high, bar.low)
              : profitAt(close).gte(need) || (hasRange && profitAt(extreme).gte(need));
            const targetText = custom
              ? custom
              : rule.kind === "profit"
                ? positionProfitPrice(legRefPrice(leg), need.toString(), leg.type, config.asset, openQty, config.fees)
                : null;
            const target = targetText ? D(targetText) : exitTargetPrice(openPrice, need, leg.type, config.asset);
            return {
              rule,
              ok: ok && (rule.kind !== "profit" || targetText !== null),
              fill: ok && (rule.kind !== "profit" || targetText) ? (hasRange ? profitFill(target) : formatPrice(close)) : null,
            };
          });
          const passed = checks.filter((c) => c.ok);
          const hit = group.logic === "and" ? passed.length === checks.length && checks.length > 0 : passed.length > 0;
          if (!hit) continue;
          const moveHit = passed.find((c) => (c.rule.kind === "move" || c.rule.kind === "profit") && c.fill);
          if (!moveHit?.fill) continue;
          const prefix = group.name ? `组[${group.name}]` : `组${gi + 1}`;
          return {
            reason: `${prefix}[${moveHit.rule.name || (moveHit.rule.kind === "profit" ? "盈利" : "达到涨跌幅度")}]`,
            price: moveHit.fill,
            time: bar.time,
          };
        }
        const standing = customStandingHit(leg, 0, close.toString(), bar.high, bar.low, false);
        if (standing) {
          return {
            reason: "达到涨跌幅度",
            price: hasRange ? profitFill(D(standing.target)) : formatPrice(close),
            time: bar.time,
          };
        }
        continue;
      }
      if (movePct(close).gte(minMove) || (hasRange && movePct(extreme).gte(minMove))) {
        const target = exitTargetPrice(openPrice, minMove, leg.type, config.asset);
        return {
          reason: hasRange && movePct(extreme).gte(minMove) ? "达到涨跌幅度（盘中触价）" : "达到涨跌幅度",
          price: hasRange ? profitFill(target) : formatPrice(close),
          time: bar.time,
        };
      }
    }
    return null;
  };
  /** 后续K线的盘中止盈/止损：按小周期时间先后确认平仓价与平仓时间。 */
  const pathExitOnBar = (
    leg: OpenLeg,
    i: number,
    held: number,
  ): { reason: string; price: string; time: string } | null => {
    const openPrice = D(legRefPrice(leg));
    const openQty = legQtyText(leg);
    const legacyStopCooldown = config.stopCooldownBars ?? 2;
    for (const src of pathSources) {
      const ids = src.slice(i);
      if (!ids) continue;
      for (const id of ids) {
        const bar = src.points[id];
        const close = num(bar.price, "价格");
        const favText = leg.type === "forward" ? bar.high : bar.low;
        const hasFav = favText != null && favText !== "";
        const fav = hasFav ? D(favText!) : close;
        const advText = leg.type === "forward" ? bar.low : bar.high;
        const hasAdv = advText != null && advText !== "";
        const adv = hasAdv ? D(advText!) : close;
        const movePct = (at: Decimal) =>
          leg.type === "forward"
            ? at.minus(openPrice).div(openPrice).mul(100)
            : openPrice.minus(at).div(openPrice).mul(100);
        const fillTouch = (trigger: Decimal, side: "up" | "down") =>
          formatPrice(
            touchFillPrice(trigger, pathOpenPx(src, id), pathHighPx(src, id), pathLowPx(src, id), side) ?? trigger,
          );
        if (exitCompositeMode) {
          for (let gi = 0; gi < exitGroups.length; gi++) {
            const group = exitGroups[gi];
            const rules = exitRulesOf(group);
            if (!rules.some((r) => r.kind === "move" || r.kind === "profit" || r.kind === "stop")) continue;
            const checks = rules.map((rule) => {
              let ok = false;
              let stopFill: string | null = null;
              let moveFill: string | null = null;
              if (rule.kind === "move") {
                const need = rule.threshold!;
                const custom = leg.customTakeProfitPrice;
                ok = custom
                  ? customExitTouched(leg.type, "take", custom, close.toString(), bar.high, bar.low)
                  : movePct(close).gte(need) || (hasFav && movePct(fav).gte(need));
                const tgt = custom ? D(custom) : exitTargetPrice(openPrice, need, leg.type, config.asset);
                if (ok) moveFill = hasFav ? fillTouch(tgt, leg.type === "forward" ? "up" : "down") : formatPrice(close);
              } else if (rule.kind === "profit") {
                const need = rule.threshold!;
                const custom = leg.customTakeProfitPrice;
                const profitAt = (at: Decimal) =>
                  legProfitPct(legRefPrice(leg), formatPrice(at), leg.type, config.asset, openQty, config.fees);
                const hitNow = custom
                  ? customExitTouched(leg.type, "take", custom, close.toString(), bar.high, bar.low)
                  : profitAt(close).gte(need) || (hasFav && profitAt(fav).gte(need));
                const tgtText = custom ?? positionProfitPrice(legRefPrice(leg), need.toString(), leg.type, config.asset, openQty, config.fees);
                if (hitNow && tgtText) {
                  ok = true;
                  moveFill = hasFav ? fillTouch(D(tgtText), leg.type === "forward" ? "up" : "down") : formatPrice(close);
                }
              } else if (rule.kind === "stop") {
                const need = rule.threshold!;
                const custom = leg.customStopPrice;
                ok = held >= rule.stopCooldown && (custom
                  ? customExitTouched(leg.type, "stop", custom, close.toString(), bar.high, bar.low)
                  : movePct(adv).lte(need.neg()));
                const tgt = custom ? D(custom) : exitTargetPrice(openPrice, need, leg.type, config.asset, true);
                if (ok) stopFill = hasAdv ? fillTouch(tgt, leg.type === "forward" ? "down" : "up") : formatPrice(close);
              } else if (rule.kind === "exitTime" || rule.kind === "time") {
                ok = inWindows(bar.time, rule.ranges, false);
              } else if (rule.kind === "hold") {
                ok = held >= rule.bars;
              } else if (rule.kind === "holdDays") {
                ok = elapsedCalendarDays(leg.time, bar.time) >= rule.bars;
              }
              return { rule, ok, stopFill, moveFill };
            });
            const passed = checks.filter((c) => c.ok);
            const hit = group.logic === "and" ? passed.length === checks.length : passed.length > 0;
            if (!hit) continue;
            const fill = passed.find((c) => c.stopFill)?.stopFill ?? passed.find((c) => c.moveFill)?.moveFill;
            if (!fill) continue;
            const labels: Record<AutoRuleKind, string> = {
              change: "单K线涨跌幅", volume: "成交量放大倍数", deviation: "均价线偏离",
              time: "时间窗口", streak: "连续涨跌", deadline: "截止时间平仓", batchOpen: "分批开仓",
              move: "达到涨跌幅度", profit: "盈利", exitTime: "到达平仓时间", stagnation: "盈利回落平仓",
              stop: "达到逆向止损", hold: "时间止损", holdDays: "时间平仓（天）",
            };
            const shown = group.logic === "and" ? checks : passed;
            const prefix = group.name ? `组[${group.name}]` : `组${gi + 1}`;
            const reason = `${prefix}[${shown.map((c) => c.rule.name || labels[c.rule.kind]).join(group.logic === "and" ? "且" : "或")}]`;
            return { reason, price: fill, time: bar.time };
          }
          const standing = customStandingHit(leg, held, close.toString(), bar.high, bar.low, true);
          if (standing) {
            const stopSide = leg.type === "forward" ? "down" : "up";
            const takeSide = leg.type === "forward" ? "up" : "down";
            const hasTouch = standing.kind === "stop" ? hasAdv : hasFav;
            return {
              reason: standing.kind === "stop" ? "达到逆向止损" : "达到涨跌幅度",
              price: hasTouch
                ? fillTouch(D(standing.target), standing.kind === "stop" ? stopSide : takeSide)
                : formatPrice(standing.kind === "stop" ? D(standing.target) : close),
              time: bar.time,
            };
          }
          continue;
        }
        if (
          (stopEnabled || !!leg.customStopPrice) &&
          held >= legacyStopCooldown &&
          (leg.customStopPrice
            ? customExitTouched(leg.type, "stop", leg.customStopPrice, close.toString(), bar.high, bar.low)
            : movePct(adv).lte(stopPct.neg()))
        ) {
          const stopTgt = leg.customStopPrice
            ? D(leg.customStopPrice)
            : exitTargetPrice(openPrice, stopPct, leg.type, config.asset, true);
          return {
            reason: "达到逆向止损",
            price: hasAdv ? fillTouch(stopTgt, leg.type === "forward" ? "down" : "up") : formatPrice(stopTgt),
            time: bar.time,
          };
        }
        if (
          leg.customTakeProfitPrice
            ? customExitTouched(leg.type, "take", leg.customTakeProfitPrice, close.toString(), bar.high, bar.low)
            : movePct(close).gte(minMove) || (hasFav && movePct(fav).gte(minMove))
        ) {
          const tgt = leg.customTakeProfitPrice
            ? D(leg.customTakeProfitPrice)
            : exitTargetPrice(openPrice, minMove, leg.type, config.asset);
          const touched = leg.customTakeProfitPrice
            ? hasFav && customExitTouched(leg.type, "take", leg.customTakeProfitPrice, close.toString(), bar.high, bar.low)
            : hasFav && movePct(fav).gte(minMove);
          return {
            reason: touched ? "达到涨跌幅度（盘中触价）" : "达到涨跌幅度",
            price: hasFav ? fillTouch(tgt, leg.type === "forward" ? "up" : "down") : formatPrice(close),
            time: bar.time,
          };
        }
      }
      // 当前这档更小周期已完整覆盖该根K线但未触发盘中价位平仓，不再回退到更粗周期。
      return null;
    }
    return null;
  };

  const entrySignal = (
    type: "forward" | "reverse",
    i: number,
    price: Decimal,
    avg: Decimal,
  ): EntryHit | null => {
    // Legacy global windows gate every mode; rule definitions carry their own.
    if (!entryCompositeMode && entryRanges.length && !inWindows(liveWindowTime(i), entryRanges, true))
      return null;
    const extreme = type === "forward" ? barLowPx(i) : barHighPx(i);
    const change = changeAt(i, extreme);
    const times = barVolumeTimes(i);
    const prev = prevCloseOf(i);
    const changeTrigger = (pct: Decimal) =>
      prev ? entryTriggerPrice(prev, pct, type, config.asset) : null;
    const devView = getPathDevView(i);
    const barDevNow = avg.gt(0) ? price.minus(avg).div(avg).mul(100) : D(0);
    const devPass = (d: Decimal, pct: Decimal) =>
      type === "forward" ? d.lte(pct.neg()) : d.gte(pct);
    const side = type === "reverse" ? "up" : "down";
    const locateStaticOnView = (
      view: PathDevView,
      triggers: Decimal[],
      logic: "and" | "or",
      timeRangeGroups?: WindowRange[][],
    ): LocatedPathEntry | null => {
      if (!triggers.length) return null;
      for (const j of view.ids) {
        const barTime = view.source.points[j].time;
        if (
          timeRangeGroups?.length &&
          !timeRangeGroups.every((ranges) => inWindows(barTime, ranges, true))
        ) {
          continue;
        }
        const fill = fillOnPathBar(view.source, type, j, triggers, logic);
        if (fill) {
          return {
            source: view.source,
            fill,
            time: barTime,
            entryPath: j,
            period: view.source.period || undefined,
          };
        }
      }
      return null;
    };
    const matchDeviationSingle = (
      pct: Decimal,
      timeRangeGroups?: WindowRange[][],
    ): { ok: boolean; devPct: Decimal | null; located: LocatedPathEntry | null } => {
      if (devView) {
        for (let k = 0; k < devView.ids.length; k++) {
          const j = devView.ids[k];
          const barTime = devView.source.points[j].time;
          if (
            timeRangeGroups?.length &&
            !timeRangeGroups.every((ranges) => inWindows(barTime, ranges, true))
          ) {
            continue;
          }
          if (devPass(devView.devs[k], pct)) {
            return {
              ok: true,
              devPct: devView.devs[k],
              located: {
                source: devView.source,
                fill: formatPrice(devView.closes[k]),
                time: barTime,
                entryPath: j,
                period: devView.source.period || undefined,
              },
            };
          }
        }
        return { ok: false, devPct: null, located: null };
      }
      const ok = devPass(barDevNow, pct);
      return { ok, devPct: ok ? barDevNow : null, located: null };
    };
    const matchDeviationAndOnView = (
      view: PathDevView,
      devThresholds: Decimal[],
      staticTriggers: Decimal[],
      timeRangeGroups: WindowRange[][],
    ): { devPct: Decimal; located: LocatedPathEntry } | null => {
      const seen = staticTriggers.map(() => false);
      for (let k = 0; k < view.ids.length; k++) {
        const j = view.ids[k];
        const barTime = view.source.points[j].time;
        const openPx = pathOpenPx(view.source, j);
        const high = pathHighPx(view.source, j);
        const low = pathLowPx(view.source, j);
        for (let t = 0; t < staticTriggers.length; t++) {
          if (!seen[t] && touchFillPrice(staticTriggers[t], openPx, high, low, side) !== null) {
            seen[t] = true;
          }
        }
        if (
          timeRangeGroups.length &&
          !timeRangeGroups.every((ranges) => inWindows(barTime, ranges, true))
        ) {
          continue;
        }
        if (!devThresholds.every((pct) => devPass(view.devs[k], pct))) continue;
        if (!seen.every(Boolean)) continue;
        return {
          devPct: view.devs[k],
          located: {
            source: view.source,
            fill: formatPrice(view.closes[k]),
            time: barTime,
            entryPath: j,
            period: view.source.period || undefined,
          },
        };
      }
      return null;
    };

    const legacyWindowRanges = !entryCompositeMode && entryRanges.length ? [entryRanges] : [];
    const allChecks: {
      key: "change" | "volume" | "deviation";
      ok: boolean;
      reason: string;
      trigger: Decimal | null;
      devLocated?: LocatedPathEntry | null;
      devThreshold?: Decimal;
    }[] = [];
    if (rules.change) {
      const need = num(rules.changeThreshold, "单根涨跌幅阈值");
      const move = change ? (type === "forward" ? change.neg() : change) : null;
      const ok = move !== null && move.gte(need);
      allChecks.push({
        key: "change",
        ok,
        reason: `${type === "forward" ? "跌幅" : "涨幅"}${change ? change.abs().toFixed(2) : "无"}%`,
        trigger: ok ? changeTrigger(need) : null,
      });
    }
    if (rules.volume) {
      const ok = times !== null && times.gte(num(rules.volumeMultiple, "成交量倍数"));
      allChecks.push({ key: "volume", ok, reason: `量${times ? times.toFixed(2) : "无"}倍`, trigger: null });
    }
    if (rules.deviation) {
      const needPct = dev.mul(100);
      const matched = matchDeviationSingle(needPct, legacyWindowRanges);
      const baseLabel = type === "forward" ? "低于均价线" : "高于均价线";
      allChecks.push({
        key: "deviation",
        ok: matched.ok,
        reason: matched.devPct ? `${baseLabel}(${matched.devPct.toFixed(2)}%)` : baseLabel,
        trigger: null,
        devLocated: matched.located,
        devThreshold: needPct,
      });
    }
    // Legacy-switch checks are not the signal source when independent rule
    // groups exist; they were kept only for the old path below. Do NOT bail out
    // here: the UI disables all legacy switches once groups are used.
    if (!entryCompositeMode && !allChecks.length) return null;

    const volumeDirectionOk =
      !!change && (type === "forward" ? change.lt(0) : change.gt(0));
    const evaluate = (
      checks: typeof allChecks,
      logic: "and" | "or",
    ): EntryHit | null => {
      if (!checks.length) return null;
      const passed = checks.filter((c) => c.ok);
      if (logic === "and" ? passed.length !== checks.length : passed.length === 0) return null;
      // Volume alone has no direction: require the bar itself to move the right
      // way so an OR signal cannot buy a rising bar or sell a falling one.
      if (passed.length === 1 && passed[0].key === "volume") {
        if (!volumeDirectionOk) return null;
        passed[0].reason += type === "forward" ? "·当根下跌" : "·当根上涨";
      }
      const used = logic === "and" ? checks : passed;
      const triggers = used.map((c) => c.trigger).filter((v): v is Decimal => v !== null);
      const devChecks = used.filter((c) => c.key === "deviation");
      if (devChecks.length) {
        if (logic === "and") {
          if (devView) {
            const matched = matchDeviationAndOnView(
              devView,
              devChecks.map((c) => c.devThreshold!),
              triggers,
              legacyWindowRanges,
            );
            if (!matched) return null;
            const baseLabel = type === "forward" ? "低于均价线" : "高于均价线";
            return {
              reasons: used.map((c) =>
                c.key === "deviation" ? `${baseLabel}(${matched.devPct.toFixed(2)}%)` : c.reason,
              ),
              fill: matched.located.fill,
              triggers: [],
              logic,
              pathLocated: matched.located,
            };
          }
          return {
            reasons: used.map((c) => c.reason),
            fill: formatPrice(price),
            triggers: [],
            logic,
          };
        }
        if (devView) {
          const devLocs = devChecks
            .map((c) => c.devLocated)
            .filter((v): v is LocatedPathEntry => Boolean(v));
          const earliestDev = devLocs.length
            ? devLocs.reduce((a, b) => (a.entryPath <= b.entryPath ? a : b))
            : null;
          const staticLoc = locateStaticOnView(devView, triggers, "or");
          if (earliestDev && (!staticLoc || earliestDev.entryPath < staticLoc.entryPath)) {
            return {
              reasons: used.map((c) => c.reason),
              fill: earliestDev.fill,
              triggers: [],
              logic,
              pathLocated: earliestDev,
            };
          }
          if (staticLoc) {
            return {
              reasons: used.map((c) => c.reason),
              fill: staticLoc.fill,
              triggers,
              logic,
              pathLocated: staticLoc,
            };
          }
        }
      }
      if (devView && legacyWindowRanges.length && triggers.length) {
        const located = locateStaticOnView(devView, triggers, logic, legacyWindowRanges);
        if (!located) return null;
        return {
          reasons: used.map((c) => c.reason),
          fill: located.fill,
          triggers,
          logic,
          pathLocated: located,
          timeRanges: legacyWindowRanges,
        };
      }
      return {
        reasons: used.map((c) => c.reason),
        fill: entryFillFromTriggers(type, i, triggers, logic),
        triggers,
        logic,
        ...(legacyWindowRanges.length ? { timeRanges: legacyWindowRanges } : {}),
      };
    };

    if (entryCompositeMode) {
      const labels: Record<AutoEntryRuleKind, string> = {
        change: "涨跌幅", volume: "量倍数", deviation: "均价线偏离", time: "开仓时间",
        streak: "连续涨跌", deadline: "截止时间", batchOpen: "分批开仓",
      };
      const matchEntryGroup = (group: CompiledGroup, prefix: string): EntryHit | null => {
        const groupRules = entryRulesOf(group);
        const groupName = () => {
          const defaultName = groupRules
            .map((rule) => {
              const short =
                rule.name?.trim() ||
                labels[rule.kind as AutoEntryRuleKind] ||
                rule.kind;
              return `${short}${rule.threshold ? ` ${rule.threshold}` : ""}${rule.kind === "streak" ? `/${rule.bars || 3}根·${streakPeriodLabel(rule.period)}` : ""}`;
            })
            .join(group.logic === "and" ? "且" : "或");
          return group.name?.trim() || defaultName;
        };
        if (!groupRules.length) return null;
        const hasDeviation = groupRules.some((r) => r.kind === "deviation");
        const groupWindowRanges =
          group.logic === "and"
            ? groupRules.filter((r) => r.kind === "time").map((r) => r.ranges)
            : [];
        const checks = groupRules.map((rule) => {
          if (rule.kind === "change") {
            const move = change ? (type === "forward" ? change.neg() : change) : null;
            const ok = move !== null && move.gte(rule.threshold!);
            return {
              kind: rule.kind,
              ok,
              reason: `${rule.threshold!.toFixed(2)}%`,
              trigger: ok ? changeTrigger(rule.threshold!) : null,
              devLocated: null as LocatedPathEntry | null,
              devThreshold: undefined as Decimal | undefined,
            };
          }
          if (rule.kind === "volume")
            return {
              kind: rule.kind,
              ok: times !== null && times.gte(rule.threshold!),
              reason: `量${rule.threshold!.toFixed(2)}倍`,
              trigger: null,
              devLocated: null as LocatedPathEntry | null,
              devThreshold: undefined as Decimal | undefined,
            };
          if (rule.kind === "deviation") {
            const matched = matchDeviationSingle(rule.threshold!, groupWindowRanges);
            return {
              kind: rule.kind,
              ok: matched.ok,
              reason: matched.devPct
                ? `偏离${matched.devPct.toFixed(2)}%`
                : `偏离${rule.threshold!.toFixed(2)}%`,
              trigger: null,
              devLocated: matched.located,
              devThreshold: rule.threshold!,
            };
          }
          if (rule.kind === "streak") {
            const bars = rule.bars || 3;
            const info = streakInfo(i, bars, rule.period);
            // 连续上涨 → 反T（先卖后买）；连续下跌 → 正T（先买后卖）。
            const directionOk = type === "forward" ? info?.down : info?.up;
            const aux = rule.period ? auxStreak.get(rule.period) : undefined;
            const streakIndex = aux ? aux.at[i] : i;
            const streakPoints = aux?.series.points ?? points;
            const streakStartPoint =
              streakIndex != null && streakIndex >= bars ? streakPoints[streakIndex - bars] : undefined;
            const streakStart = streakStartPoint ? num(streakStartPoint.price, "价格") : null;
            const ok = !!directionOk && info!.pct.abs().gte(rule.threshold!);
            return {
              kind: rule.kind,
              ok,
              reason: `连${type === "forward" ? "跌" : "涨"}${bars}根${info ? info.pct.toFixed(2) : "无"}%`,
              trigger: ok && streakStart ? entryTriggerPrice(streakStart, rule.threshold!, type, config.asset) : null,
              devLocated: null as LocatedPathEntry | null,
              devThreshold: undefined as Decimal | undefined,
            };
          }
          const timeOk =
            devView && hasDeviation && group.logic === "and"
              ? devView.ids.some((j) => inWindows(devView.source.points[j].time, rule.ranges, true))
              : inWindows(liveWindowTime(i), rule.ranges, true);
          return {
            kind: rule.kind,
            ok: timeOk,
            reason: "开仓时段",
            trigger: null,
            devLocated: null as LocatedPathEntry | null,
            devThreshold: undefined as Decimal | undefined,
          };
        });
        const passed = checks.filter((c) => c.ok);
        if (group.logic === "and" ? passed.length !== checks.length : !passed.length) return null;
        const directional = checks.some(
          (c) => c.kind === "change" || c.kind === "deviation" || c.kind === "streak",
        );
        const passedVolumeOrTime = passed.filter((c) => c.kind === "volume" || c.kind === "time");
        if (!directional && passedVolumeOrTime.length === passed.length) {
          if (!volumeDirectionOk) return null;
          passed[passed.length - 1].reason += type === "forward" ? "·当根下跌" : "·当根上涨";
        }
        const name = groupName();
        const used = group.logic === "and" ? checks : passed;
        const triggers = used.map((c) => c.trigger).filter((v): v is Decimal => v !== null);
        const devUsed = used.filter((c) => c.kind === "deviation");
        if (devUsed.length) {
          if (group.logic === "and") {
            if (devView) {
              const matched = matchDeviationAndOnView(
                devView,
                devUsed.map((c) => c.devThreshold!),
                triggers,
                groupWindowRanges,
              );
              if (!matched) return null;
              return {
                reasons: [
                  `${prefix}[${name}]`,
                  ...used.map((c) =>
                    c.kind === "deviation" ? `偏离${matched.devPct.toFixed(2)}%` : c.reason,
                  ),
                ],
                fill: matched.located.fill,
                triggers: [],
                logic: group.logic,
                pathLocated: matched.located,
              };
            }
            return {
              reasons: [`${prefix}[${name}]`, ...used.map((c) => c.reason)],
              fill: formatPrice(price),
              triggers: [],
              logic: group.logic,
            };
          }
          if (devView) {
            const devLocs = devUsed
              .map((c) => c.devLocated)
              .filter((v): v is LocatedPathEntry => Boolean(v));
            const earliestDev = devLocs.length
              ? devLocs.reduce((a, b) => (a.entryPath <= b.entryPath ? a : b))
              : null;
            const staticLoc = locateStaticOnView(devView, triggers, "or");
            if (earliestDev && (!staticLoc || earliestDev.entryPath < staticLoc.entryPath)) {
              return {
                reasons: [`${prefix}[${name}]`, ...used.map((c) => c.reason)],
                fill: earliestDev.fill,
                triggers: [],
                logic: group.logic,
                pathLocated: earliestDev,
              };
            }
            if (staticLoc) {
              return {
                reasons: [`${prefix}[${name}]`, ...used.map((c) => c.reason)],
                fill: staticLoc.fill,
                triggers,
                logic: group.logic,
                pathLocated: staticLoc,
              };
            }
          }
        }
        if (devView && groupWindowRanges.length && triggers.length) {
          const located = locateStaticOnView(devView, triggers, group.logic, groupWindowRanges);
          if (!located) return null;
          return {
            reasons: [`${prefix}[${name}]`, ...used.map((c) => c.reason)],
            fill: located.fill,
            triggers,
            logic: group.logic,
            pathLocated: located,
            timeRanges: groupWindowRanges,
          };
        }
        return {
          reasons: [`${prefix}[${name}]`, ...used.map((c) => c.reason)],
          fill: entryFillFromTriggers(type, i, triggers, group.logic),
          triggers,
          logic: group.logic,
          ...(groupWindowRanges.length ? { timeRanges: groupWindowRanges } : {}),
        };
      };
      const globalGate = globalEntryGroup ? matchEntryGroup(globalEntryGroup, "全局开仓") : null;
      if (globalEntryGroup && !globalGate) return null;
      for (const group of entryGroups) {
        const hit = matchEntryGroup(group, "组");
        if (!hit) continue;
        if (!globalGate) return hit;
        const timeRanges = [...(globalGate.timeRanges ?? []), ...(hit.timeRanges ?? [])];
        return {
          ...hit,
          reasons: [...globalGate.reasons, ...hit.reasons],
          ...(timeRanges.length ? { timeRanges } : {}),
        };
      }
      return null;
    }

    const usableGroups = (rules.groups ?? []).filter((group) =>
      (group.change && rules.change) ||
      (group.volume && rules.volume) ||
      (group.deviation && rules.deviation),
    );
    if (usableGroups.length) {
      const labels: Record<string, string> = {
        change: "涨跌幅", volume: "量倍数", deviation: "均价线偏离",
      };
      for (const group of usableGroups) {
        const checks = allChecks.filter(
          (c) =>
            (c.key === "change" && group.change) ||
            (c.key === "volume" && group.volume) ||
            (c.key === "deviation" && group.deviation),
        );
        const hit = evaluate(checks, group.logic);
        if (hit) {
          const name = Object.entries(labels)
            .filter(([key]) =>
              (key === "change" && group.change) ||
              (key === "volume" && group.volume) ||
              (key === "deviation" && group.deviation),
            )
            .map(([, label]) => label)
            .join(group.logic === "and" ? "且" : "或");
          return {
            reasons: [`组[${name}]`, ...hit.reasons],
            fill: hit.fill,
            triggers: hit.triggers,
            logic: hit.logic,
            ...(hit.pathLocated !== undefined ? { pathLocated: hit.pathLocated } : {}),
          };
        }
      }
      return null;
    }
    // Once custom groups exist they take precedence; if none of them has a
    // usable rule (e.g. every selected rule was switched off globally), do not
    // silently fall back to the single-group logic.
    if (rules.groups?.length) return null;
    return evaluate(allChecks, (rules.logic ?? "and") === "or" ? "or" : "and");
  };

  /** Composite rules compiled once from both entry and exit sources. */
  const compiledGroupsAll: CompiledGroup[] = [
    ...(rules.groups ?? []).map((group, index) => ({ group, source: "entry" as const, index })),
    ...(config.exitGroups ?? []).map((group, index) => ({ group, source: "exit" as const, index })),
    ...(config.globalEntry?.rules?.length
      ? [{ group: { ...config.globalEntry, type: "entry" as const }, source: "globalEntry" as const, index: 0 }]
      : []),
    ...(config.globalExit?.rules?.length
      ? [{ group: { ...config.globalExit, type: "exit" as const }, source: "globalExit" as const, index: 0 }]
      : []),
  ]
    .filter(({ group }) => group?.rules?.length && group.enabled !== false)
    .map(({ group, source, index }) => {
      const rules: CompiledRule[] = group.rules!.map((rule, ruleIndex) => {
        const label =
          source === "globalEntry"
            ? `全局开仓规则${ruleIndex + 1}`
            : source === "globalExit"
              ? `平仓全局规则${ruleIndex + 1}`
              : source === "entry"
                ? `规则组${index + 1}规则${ruleIndex + 1}`
                : `平仓规则组${index + 1}规则${ruleIndex + 1}`;
        const isTime = rule.kind === "time" || rule.kind === "exitTime";
        const numeric =
          rule.kind === "change" ||
          rule.kind === "volume" ||
          rule.kind === "deviation" ||
          rule.kind === "streak" ||
          rule.kind === "move" ||
          rule.kind === "profit" ||
          rule.kind === "stop";
        const defaultBars = rule.kind === "hold" ? 4 : rule.kind === "holdDays" ? 5 : 3;
        return {
          kind: rule.kind,
          name: rule.name?.trim() || undefined,
          scope: effectiveRuleScope(rule),
          threshold: numeric ? num(rule.threshold ?? "", `${label}参数`) : null,
          windows: rule.windows ?? "",
          ranges: isTime
            ? timeWindowRanges(
                rule.windows ?? "",
                `${label}${rule.kind === "time" ? "开仓时间" : "平仓时间"}`,
              )
            : [],
          bars:
            rule.kind === "streak" || rule.kind === "stagnation" ||
            rule.kind === "hold" || rule.kind === "holdDays"
              ? (rule.bars ?? defaultBars)
              : 0,
          startBar: rule.kind === "stagnation" ? (rule.startBar ?? 1) : 0,
          period: rule.kind === "streak" ? rule.period : undefined,
          deadlineMinute:
            rule.kind === "deadline"
              ? clockMinutes(rule.deadline, "14:45", `${label}截止时间`)
              : 0,
          stopCooldown: rule.kind === "stop" ? (rule.cooldownBars ?? 2) : 0,
          raw: rule,
        };
      });
      return {
        logic: group.logic,
        name:
          group.name?.trim() ||
          (source === "globalEntry" ? "全局开仓" : source === "globalExit" ? "全局平仓" : undefined),
        scope: (group.type ?? (source === "entry" || source === "globalEntry" ? "entry" : "exit")) as AutoRuleScope,
        rules,
        source,
        index,
      };
    });
  // The entry-side deadline is a meta rule: it never votes on an entry signal,
  // it only sets the clock time by which an open leg must be closed.
  const entryRulesOf = (group: CompiledGroup): CompiledRule[] =>
    group.rules.filter(
      (rule) =>
        signalEntryKind(rule.kind) && scopeAllows(rule.scope, "entry"),
    );
  const exitRulesOf = (group: CompiledGroup): CompiledRule[] =>
    group.rules.filter((rule) => rule.kind !== "deadline" && scopeAllows(rule.scope, "exit"));
  const entryGroups = compiledGroupsAll.filter(
    (group) =>
      group.source !== "globalEntry" &&
      group.source !== "globalExit" &&
      scopeAllows(group.scope, "entry") &&
      entryRulesOf(group).length > 0,
  );
  const globalEntryGroup =
    compiledGroupsAll.find((group) => group.source === "globalEntry" && entryRulesOf(group).length > 0) ?? null;
  const exitGroups = compiledGroupsAll.filter(
    (group) =>
      group.source !== "globalEntry" &&
      scopeAllows(group.scope, "exit") &&
      exitRulesOf(group).length > 0,
  );
  const entryCompositeMode =
    (rules.groups ?? []).some((group) => group?.rules?.length) ||
    (config.exitGroups ?? []).some(
      (group) => group?.rules?.length && scopeAllows(group.type ?? "exit", "entry"),
    );
  /** Entry-side "force close by this clock time" rules; the earliest wins. */
  const deadlineRules = compiledGroupsAll
    .filter((group) => group.source !== "globalExit" && scopeAllows(group.scope, "entry"))
    .flatMap((group) => group.rules)
    .filter((rule) => rule.kind === "deadline");
  const deadlineMinute = deadlineRules.length
    ? Math.min(...deadlineRules.map((rule) => rule.deadlineMinute))
    : null;
  const exitCompositeMode =
    config.exitComposite === true ||
    exitGroups.length > 0 ||
    (config.exitGroups ?? []).some((group) => group?.rules?.length) ||
    (rules.groups ?? []).some(
      (group) => group?.rules?.length && scopeAllows(group.type ?? "entry", "exit"),
    );
  /** Per-rule stagnation state, reset whenever a new leg opens. */
  const exitStatesByCycle = new Map<number, Map<object, { seen: boolean; count: number }>>();
  const exitStatesOf = (cycle: number) => {
    let states = exitStatesByCycle.get(cycle);
    if (!states) {
      states = new Map();
      exitStatesByCycle.set(cycle, states);
    }
    return states;
  };
  /** A configured calendar-day exit replaces the session-end force-close,
   * allowing an open leg to be carried over trading days (overnight). */
  const overnightExit = exitGroups.some((group) =>
    exitRulesOf(group).some((rule) => rule.kind === "holdDays"),
  );
  const customStopCooldown = (() => {
    const stops = exitGroups.flatMap((group) => exitRulesOf(group)).filter((rule) => rule.kind === "stop");
    if (stops.length) return Math.max(...stops.map((rule) => rule.stopCooldown));
    return config.stopCooldownBars ?? 2;
  })();
  /** 持仓上手动改过的止盈/止损价，按绝对价格作为挂单条件。 */
  const customStandingHit = (
    leg: OpenLeg,
    held: number,
    close: string,
    high: string | undefined,
    low: string | undefined,
    allowStop: boolean,
  ): { kind: "stop" | "take"; target: string } | null => {
    if (
      allowStop &&
      leg.customStopPrice &&
      held >= customStopCooldown &&
      customExitTouched(leg.type, "stop", leg.customStopPrice, close, high, low)
    )
      return { kind: "stop", target: leg.customStopPrice };
    if (
      leg.customTakeProfitPrice &&
      customExitTouched(leg.type, "take", leg.customTakeProfitPrice, close, high, low)
    )
      return { kind: "take", target: leg.customTakeProfitPrice };
    return null;
  };

  const multiSession = sessionEndList.length > 1;
  const closeAtDayEnd = multiSession ? "当日收盘平仓" : "收盘平仓";
  const diagnostics: BarDiagnostic[] = [];
  for (let i = startIndex; i < points.length; i++) {
    const p = points[i];
    const price = D(p.price);
    const avg = D(avgLine[i]);
    const avgText = avgLine[i];
    // T+1: shares bought yesterday become sellable again at the next day's open.
    // 日线一根就是一个交易日，可做T数量按日恢复；整段日线仍作为可跨日持有的同一会话。
    if (dailySeries || i === sessionStartList[sessionOf[i]]) available = tradable;

    const s = sessionOf[i];
    const dayStart = i === sessionStartList[s];
    const change = barChangePct(i);
    const times = barVolumeTimes(i);
    const changeBase = !change
      ? "无基准"
      : dayStart
        ? s > 0 ? "昨收" : "前收种子"
        : "上一根";
    const volumeBase = !times
      ? "无基准"
      : dayStart
        ? s > 0 ? "昨日末根" : "前收种子"
        : "上一根";
    const deviationPct = avg.gt(0) ? price.minus(avg).div(avg).mul(100) : D(0);
    const detailParts: string[] = [];
    /** Neutral rule values all pass, but no allowed direction has a signal. */
    let directionMiss = false;
    if (entryCompositeMode) {
        const labels: Record<AutoEntryRuleKind, string> = {
          change: "涨跌", volume: "量", deviation: "偏离", time: "时间", streak: "连续",
          deadline: "截止时间", batchOpen: "分批开仓",
        };
      const groupDetails = [...(globalEntryGroup ? [globalEntryGroup] : []), ...entryGroups].map((group) => {
        const checks = entryRulesOf(group).map((rule) => {
          let ok: boolean;
          let text: string;
          const name = rule.name || labels[rule.kind as AutoEntryRuleKind] || rule.kind;
          if (rule.kind === "change") {
            const up = changeAt(i, barHighPx(i));
            const down = changeAt(i, barLowPx(i));
            ok =
              (up !== null && up.gte(rule.threshold!)) ||
              (down !== null && down.neg().gte(rule.threshold!));
            // Direction-free log: show the intrabar high/low change, not only the close.
            text = `${name}最高${up ? `${up.gt(0) ? "+" : ""}${up.toFixed(2)}` : "无"}%/最低${down ? `${down.gt(0) ? "+" : ""}${down.toFixed(2)}` : "无"}%/${rule.threshold}%`;
          } else if (rule.kind === "volume") {
            ok = times !== null && times.gte(rule.threshold!);
            text = `${name}${times ? times.toFixed(2) : "无"}/${rule.threshold}倍`;
          } else if (rule.kind === "deviation") {
            const view = getPathDevView(i);
            if (view) {
              const highDev = Decimal.max(...view.devs);
              const lowDev = Decimal.min(...view.devs);
              ok = highDev.gte(rule.threshold!) || lowDev.neg().gte(rule.threshold!);
              text = `${name}最高${highDev.toFixed(2)}%/最低${lowDev.toFixed(2)}%/${rule.threshold}%`;
            } else {
              ok = deviationPct.abs().gte(rule.threshold!);
              text = `${name}${deviationPct.gt(0) ? "+" : ""}${deviationPct.toFixed(2)}%/${rule.threshold}%`;
            }
          } else if (rule.kind === "streak") {
            const bars = rule.bars || 3;
            const info = streakInfo(i, bars, rule.period);
            ok = !!info && (info.up || info.down) && info.pct.abs().gte(rule.threshold!);
            text = `${name}${info ? (info.up ? "涨" : info.down ? "跌" : "—") + info.pct.toFixed(2) : "无"}%/${rule.threshold}%/${bars}根·${streakPeriodLabel(rule.period)}`;
          } else {
            ok = inWindows(liveWindowTime(i), rule.ranges, true);
            text = `${name}${parseTimeWindows(rule.windows).map(timeWindowLabel).join(",") || "未设置"}`;
          }
          return `${text}${ok ? "✓" : "✗"}`;
        });
        const ok = group.logic === "and"
          ? checks.every((c) => c.endsWith("✓"))
          : checks.some((c) => c.endsWith("✓"));
        return { text: `${checks.join(group.logic === "and" ? "且" : "或")}=>${ok ? "✓" : "✗"}`, ok };
      });
      detailParts.push(
        groupDetails.length
          ? `${globalEntryGroup ? "全局开仓且" : ""}规则组 ${groupDetails.map((g) => g.text).join(" | ")} 任一组命中`
          : "规则组无可用规则",
      );
      // The log's ✓ above is a direction-free value check; the real signal is
      // directional (change rule needs a falling bar for 正T, rising for 反T).
      const allowed = (["forward", "reverse"] as const).filter(
        (type) => config.direction === "both" || config.direction === type,
      );
      const hits = allowed.filter((type) => !!entrySignal(type, i, price, avg));
      const dirText = config.direction === "both" ? "双向" : config.direction === "forward" ? "仅正T" : "仅反T";
      const hasStreak = entryGroups.some((g) =>
        entryRulesOf(g).some((r) => r.kind === "streak"),
      );
      detailParts.push(
        `方向[${dirText}] ${allowed.map((type) => `${type === "forward" ? "正T" : "反T"}${hits.includes(type) ? "✓" : "✗"}`).join("/") || "无"} · 涨跌规则带方向：正T需当根下跌、反T需当根上涨${hasStreak ? "；连续涨跌同理（连跌→正T、连涨→反T）" : ""}`,
      );
      directionMiss = groupDetails.some((g) => g.ok) && !hits.length;
    } else {
      if (rules.change) {
        const need = num(rules.changeThreshold, "单根涨跌幅阈值");
        const up = changeAt(i, barHighPx(i));
        const down = changeAt(i, barLowPx(i));
        const pass =
          (up !== null && up.gte(need)) ||
          (down !== null && down.neg().gte(need));
        detailParts.push(
          `涨跌幅 最高${up ? up.toFixed(2) : "无"}%/最低${down ? down.toFixed(2) : "无"}%/${need}% ${pass ? "✓" : "✗"}`,
        );
      }
      if (rules.volume) {
        const need = num(rules.volumeMultiple, "成交量倍数");
        const pass = times !== null && times.gte(need);
        detailParts.push(`量倍数 ${times ? times.toFixed(2) : "无"}/${need} ${pass ? "✓" : "✗"}`);
      }
      if (rules.deviation) {
        const view = getPathDevView(i);
        const need = dev.mul(100);
        if (view) {
          const highDev = Decimal.max(...view.devs);
          const lowDev = Decimal.min(...view.devs);
          const pass = highDev.gte(need) || lowDev.neg().gte(need);
          detailParts.push(
            `均价线偏离 最高${highDev.toFixed(2)}%/最低${lowDev.toFixed(2)}%/${need.toFixed(2)}% ${pass ? "✓" : "✗"}`,
          );
        } else {
          const pass = deviationPct.abs().gte(need);
          detailParts.push(
            `均价线偏离 ${deviationPct.gt(0) ? "+" : ""}${deviationPct.toFixed(2)}%/${need.toFixed(2)}% ${pass ? "✓" : "✗"}`,
          );
        }
      }
      const upChange = changeAt(i, barHighPx(i));
      const downChange = changeAt(i, barLowPx(i));
      const changeNeed = num(rules.changeThreshold, "单根涨跌幅阈值");
      const neutral: Record<"change" | "volume" | "deviation", boolean> = {
        change:
          (upChange !== null && upChange.gte(changeNeed)) ||
          (downChange !== null && downChange.neg().gte(changeNeed)),
        volume: times !== null && times.gte(num(rules.volumeMultiple, "成交量倍数")),
        deviation: (() => {
          const view = getPathDevView(i);
          const need = dev.mul(100);
          if (view) {
            const highDev = Decimal.max(...view.devs);
            const lowDev = Decimal.min(...view.devs);
            return highDev.gte(need) || lowDev.neg().gte(need);
          }
          return deviationPct.abs().gte(need);
        })(),
      };
      const describeGroup = (group: AutoTRuleGroup) => {
        const keys: ("change" | "volume" | "deviation")[] = [];
        if (group.change && rules.change) keys.push("change");
        if (group.volume && rules.volume) keys.push("volume");
        if (group.deviation && rules.deviation) keys.push("deviation");
        const names: Record<string, string> = { change: "涨跌幅", volume: "量倍数", deviation: "偏离" };
        const text = keys.map((key) => `${names[key]}${neutral[key] ? "✓" : "✗"}`).join(group.logic === "and" ? "且" : "或");
        const ok = keys.length
          ? group.logic === "and"
            ? keys.every((key) => neutral[key])
            : keys.some((key) => neutral[key])
          : false;
        return `${text}=>${ok ? "✓" : "✗"}`;
      };
      const usableForDetail = (rules.groups ?? []).filter(
        (group) => (group.change && rules.change) || (group.volume && rules.volume) || (group.deviation && rules.deviation),
      );
      detailParts.push(
        usableForDetail.length
          ? `规则组 ${usableForDetail.map(describeGroup).join(" | ")} 任一组命中`
          : rules.groups?.length
            ? "规则组无可用规则"
            : `组合 ${(rules.logic ?? "and") === "and" ? "且" : "或"}`,
      );
    }
    const lateBlocked = !live && lateBars > 0 && sessionEndList[s] - i < lateBars;
    if (lateBars > 0 && !live)
      detailParts.push(
        `尾盘禁开 剩${sessionEndList[s] - i + 1}根/${lateBars}根 ${lateBlocked ? "✗" : "✓"}`,
      );
    if (entryRanges.length)
      detailParts.push(
        `开仓时段 ${windowTexts.length ? windowTexts.map(timeWindowLabel).join(",") : `${formatClock(timeFrom)}–${formatClock(timeTo)}`} ${inWindows(liveWindowTime(i), entryRanges, true) ? "✓" : "✗"}`,
      );
    const barClockMinutes = barClock(p.time);
    const deadlineHit =
      deadlineMinute !== null && barClockMinutes !== null && barClockMinutes >= deadlineMinute;
    const deadlineRule = deadlineHit
      ? deadlineRules.find((rule) => rule.deadlineMinute === deadlineMinute)
      : undefined;
    const deadlineReason = deadlineHit
      ? deadlineRule?.name
        ? `到达截止时间平仓（${deadlineRule.name}）`
        : "到达截止时间平仓"
      : null;
    if (deadlineMinute !== null)
      detailParts.push(`截止时间 ${formatClock(deadlineMinute)} ${deadlineHit ? "✓" : "✗"}`);
    if (!detailParts.length) detailParts.push("未启用规则");
    let action = "";
    let closed: string | null = null;
    let blocked: string | null = null;
    let exitDetail: string | null = null;
    let closedThisBar = false;

    if (legs.length) {
      for (const leg of [...legs]) {
      open = leg;
      favorableSeen = leg.favorableSeen ?? false;
      stagnationCount = leg.stagnationCount ?? 0;
      const held = i - open.index;
        // Gate on per-share percent move, not absolute yuan: gross ≈ move% ×
        // price × quantity, so a larger T quantity produces a larger profit.
        // Real K-lines carry high/low: a standing exit order can fill intrabar
        // even when the bar's close never reached the target.
        const openPrice = D(legRefPrice(open));
        const openQty = legQtyText(open);
        const extremeText = open.type === "forward" ? p.high : p.low;
        const hasRange = extremeText != null && extremeText !== "";
        const extreme = hasRange ? D(extremeText!) : price;
        const movePct = (at: Decimal) =>
          open!.type === "forward"
            ? at.minus(openPrice).div(openPrice).mul(100)
            : openPrice.minus(at).div(openPrice).mul(100);
        const closeHit = open.customTakeProfitPrice
          ? customExitTouched(open.type, "take", open.customTakeProfitPrice, price.toString())
          : movePct(price).gte(minMove);
        const intrabarHit = open.customTakeProfitPrice
          ? hasRange && customExitTouched(open.type, "take", open.customTakeProfitPrice, price.toString(), p.high, p.low)
          : hasRange && movePct(extreme).gte(minMove);
        const thresholdHit = closeHit || intrabarHit;
        const target = open.customTakeProfitPrice
          ? D(open.customTakeProfitPrice)
          : exitTargetPrice(openPrice, minMove, open.type, config.asset);
        const liveExitFill = (trigger: Decimal, side: "up" | "down") => {
          const filled = touchFillPrice(trigger, barOpenPx(i), barHighPx(i), barLowPx(i), side);
          return formatPrice(filled ?? trigger);
        };
        const exitParts: string[] = [];
        if (hasRange)
          exitParts.push(`盘中${open.type === "forward" ? "最高" : "最低"} ${extreme.toFixed(
            config.asset === "stock" ? 2 : 3,
          )}/目标 ${target.toFixed(config.asset === "stock" ? 2 : 3)} ${movePct(extreme).gte(minMove) ? "✓" : "✗"}`);

        // Adverse stop: check the bar's opposite extreme so a stop cannot be
        // hidden by a favourable close. Both touch and fill round against us.
        const adverseText = open.type === "forward" ? p.low : p.high;
        const hasAdverse = adverseText != null && adverseText !== "";
        const adverse = hasAdverse ? D(adverseText!) : price;
        const stopTarget = open.customStopPrice
          ? D(open.customStopPrice)
          : stopEnabled
            ? exitTargetPrice(openPrice, stopPct, open.type, config.asset, true)
            : null;
        const legacyStopCooldown = config.stopCooldownBars ?? 2;
        const stopHit =
          (stopEnabled || !!open.customStopPrice) &&
          held >= legacyStopCooldown &&
          (open.customStopPrice
            ? customExitTouched(open.type, "stop", open.customStopPrice, price.toString(), p.high, p.low)
            : movePct(adverse).lte(stopPct.neg()));
        if (stopEnabled && stopTarget)
          exitParts.push(
            `止损${open.type === "forward" ? "最低" : "最高"} ${adverse.toFixed(
              config.asset === "stock" ? 2 : 3,
            )}/目标 ${stopTarget.toFixed(config.asset === "stock" ? 2 : 3)} ${stopHit ? "✓" : "✗"}`,
          );

        // Profit-protection rule: from the Nth bar after the open, once an
        // intrabar price better than the open price has appeared, count bars
        // that fail to reach the movePercent target; close on X consecutive ones.
        let stagnationHit = false;
        if (stagnation && held >= stagnation.startBar) {
          const inProfit =
            open!.type === "forward" ? extreme.gt(openPrice) : extreme.lt(openPrice);
          if (inProfit) favorableSeen = true;
          const reached = movePct(extreme).gte(minMove) || movePct(price).gte(minMove);
          stagnationCount = favorableSeen && !reached ? stagnationCount + 1 : 0;
          stagnationHit =
            favorableSeen && stagnationCount >= stagnation.bars && !thresholdHit && !stopHit;
          exitParts.push(
            `盈利回落 ${stagnationCount}/${stagnation.bars}${favorableSeen ? "" : "（未出现盈利价）"}`,
          );
        }
        // Independent exit rule groups: OR between groups, each group uses its
        // own AND/OR logic. A matched group decides the close reason and fill;
        // the session-end force-close stays a global hard condition.
        let groupReason: string | null = null;
        let groupExitPrice: string | null = null;
        if (exitCompositeMode) {
          const digits = config.asset === "stock" ? 2 : 3;
          const labels: Record<AutoRuleKind, string> = {
            change: "单K线涨跌幅", volume: "成交量放大倍数", deviation: "均价线偏离",
            time: "时间窗口", streak: "连续涨跌", deadline: "截止时间平仓", batchOpen: "分批开仓",
            move: "达到涨跌幅度", profit: "盈利", exitTime: "到达平仓时间", stagnation: "盈利回落平仓",
            stop: "达到逆向止损", hold: "时间止损", holdDays: "时间平仓（天）",
          };
          const detailGroups: string[] = [];
          for (let gi = 0; gi < exitGroups.length; gi++) {
            const group = exitGroups[gi];
            const checks = exitRulesOf(group).map((rule) => {
              let ok = false;
              let stopFill: string | null = null;
              let moveFill: string | null = null;
              let text = "";
              if (rule.kind === "move") {
                const need = rule.threshold!;
                const custom = open!.customTakeProfitPrice;
                const closeOk = custom
                  ? customExitTouched(open!.type, "take", custom, price.toString())
                  : movePct(price).gte(need);
                const intrabar = custom
                  ? hasRange && customExitTouched(open!.type, "take", custom, price.toString(), p.high, p.low)
                  : hasRange && movePct(extreme).gte(need);
                ok = closeOk || intrabar;
                const tgt = custom ? D(custom) : exitTargetPrice(openPrice, need, open!.type, config.asset);
                if (ok)
                  moveFill = hasRange
                    ? liveExitFill(tgt, open!.type === "forward" ? "up" : "down")
                    : price.toFixed(digits);
                text = custom
                  ? `止盈价${custom}`
                  : `浮度${movePct(hasRange ? extreme : price).toFixed(2)}%/${need}%`;
              } else if (rule.kind === "profit") {
                const need = rule.threshold!;
                const custom = open!.customTakeProfitPrice;
                const profitAt = (at: Decimal) =>
                  legProfitPct(legRefPrice(open!), formatPrice(at), open!.type, config.asset, openQty, config.fees);
                const closeOk = custom
                  ? customExitTouched(open!.type, "take", custom, price.toString())
                  : profitAt(price).gte(need);
                const intrabar = custom
                  ? hasRange && customExitTouched(open!.type, "take", custom, price.toString(), p.high, p.low)
                  : hasRange && profitAt(extreme).gte(need);
                ok = closeOk || intrabar;
                const targetText = custom ?? positionProfitPrice(
                  legRefPrice(open!),
                  need.toString(),
                  open!.type,
                  config.asset,
                  openQty,
                  config.fees,
                );
                if (ok && targetText)
                  moveFill = hasRange
                    ? liveExitFill(D(targetText), open!.type === "forward" ? "up" : "down")
                    : price.toFixed(digits);
                else ok = false;
                text = custom
                  ? `止盈价${custom}`
                  : `盈利${profitAt(hasRange ? extreme : price).toFixed(2)}%/${need}%`;
              } else if (rule.kind === "stop") {
                const need = rule.threshold!;
                const cooled = held >= rule.stopCooldown;
                const custom = open!.customStopPrice;
                ok = cooled && (custom
                  ? customExitTouched(open!.type, "stop", custom, price.toString(), p.high, p.low)
                  : movePct(adverse).lte(need.neg()));
                const tgt = custom ? D(custom) : exitTargetPrice(openPrice, need, open!.type, config.asset, true);
                if (ok)
                  stopFill = hasAdverse
                    ? liveExitFill(tgt, open!.type === "forward" ? "down" : "up")
                    : price.toFixed(digits);
                text = cooled
                  ? custom
                    ? `止损价${custom}`
                    : `止损${movePct(adverse).toFixed(2)}%/-${need}%`
                  : `止损冷却${held}/${rule.stopCooldown}根`;
              } else if (rule.kind === "exitTime" || rule.kind === "time") {
                ok = inWindows(p.time, rule.ranges, false);
                text = `时间${parseTimeWindows(rule.windows).map(timeWindowLabel).join(",") || "未设置"}`;
              } else if (rule.kind === "hold") {
                ok = held >= rule.bars;
                text = `持有${held}/${rule.bars}根`;
              } else if (rule.kind === "holdDays") {
                const days = elapsedCalendarDays(open!.time, p.time);
                ok = days >= rule.bars;
                text = `持有${days}/${rule.bars}天`;
              } else if (rule.kind === "change") {
                const favorable = open!.type === "forward" ? changeAt(i, barHighPx(i)) : changeAt(i, barLowPx(i));
                const barMove = favorable ? (open!.type === "forward" ? favorable : favorable.neg()) : null;
                const need = rule.threshold!;
                ok = barMove !== null && barMove.gte(need);
                text = `涨跌${favorable ? favorable.abs().toFixed(2) : "无"}%/${need}%`;
              } else if (rule.kind === "volume") {
                const need = rule.threshold!;
                ok = times !== null && times.gte(need);
                text = `量${times ? times.toFixed(2) : "无"}/${need}倍`;
              } else if (rule.kind === "deviation") {
                const need = rule.threshold!;
                const devMove = open!.type === "forward" ? deviationPct : deviationPct.neg();
                ok = devMove.gte(need);
                text = `偏离${deviationPct.toFixed(2)}%/${need}%`;
              } else if (rule.kind === "streak") {
                const bars = rule.bars || 3;
                const info = streakInfo(i, bars, rule.period);
                const need = rule.threshold!;
                // Exit on a favourable streak: up closes a long, down closes a short.
                const directionOk = open!.type === "forward" ? info?.up : info?.down;
                ok = !!directionOk && info!.pct.abs().gte(need);
                text = `连续${open!.type === "forward" ? "涨" : "跌"}${bars}根${info ? info.pct.toFixed(2) : "无"}%/${need}%`;
              } else {
                const state = exitStatesOf(open!.cycle).get(rule) ?? { seen: false, count: 0 };
                if (held >= rule.startBar) {
                  const inProfit =
                    open!.type === "forward" ? extreme.gt(openPrice) : extreme.lt(openPrice);
                  if (inProfit) state.seen = true;
                  const reached = movePct(extreme).gte(minMove) || movePct(price).gte(minMove);
                  state.count = state.seen && !reached ? state.count + 1 : 0;
                  ok = state.seen && state.count >= rule.bars;
                }
                exitStatesOf(open!.cycle).set(rule, state);
                text = `盈利回落${state.count}/${rule.bars}${state.seen ? "" : "（未出现盈利价）"}`;
              }
              return {
                rule,
                ok,
                text,
                stopFill,
                moveFill,
                label: rule.name || labels[rule.kind],
              };
            });
            const passed = checks.filter((c) => c.ok);
            const hit = group.logic === "and" ? passed.length === checks.length : passed.length > 0;
            detailGroups.push(
              `${checks.map((c) => `${c.label}${c.ok ? "✓" : "✗"}`).join(group.logic === "and" ? "且" : "或")}=>${hit ? "✓" : "✗"}`,
            );
            if (hit && !groupReason) {
              const shown = group.logic === "and" ? checks : passed;
              const groupPrefix = group.name ? `组[${group.name}]` : `组${gi + 1}`;
              groupReason = `${groupPrefix}[${shown.map((c) => c.label).join(group.logic === "and" ? "且" : "或")}]`;
              // Worst-case fill first: a stop target beats an intrabar profit target.
              groupExitPrice = passed.find((c) => c.stopFill)?.stopFill
                ?? passed.find((c) => c.moveFill)?.moveFill
                ?? null;
            }
          }
          exitParts.push(`平仓规则组 ${detailGroups.join(" | ")} 任一组命中`);
          if (!groupReason) {
            const standing = customStandingHit(
              open,
              held,
              price.toString(),
              p.high,
              p.low,
              true,
            );
            if (standing) {
              const stopSide = open.type === "forward" ? "down" : "up";
              const takeSide = open.type === "forward" ? "up" : "down";
              const touched = standing.kind === "stop" ? hasAdverse : hasRange;
              groupReason = standing.kind === "stop" ? "达到逆向止损" : "达到涨跌幅度";
              groupExitPrice = touched
                ? liveExitFill(D(standing.target), standing.kind === "stop" ? stopSide : takeSide)
                : standing.kind === "stop"
                  ? formatPrice(D(standing.target))
                  : price.toFixed(digits);
              exitParts.push(
                standing.kind === "stop" ? `止损价${standing.target}✓` : `止盈价${standing.target}✓`,
              );
            }
          }
        }
        exitDetail = exitParts.length ? exitParts.join(" · ") : null;
        if (exitDetail) detailParts.push(exitDetail);

        // Fill at the standing target price, clamped inside the bar's range so
        // the simulated fill is actually attainable. A close-based hit keeps
        // the original close-price exit.
        let exitPrice = p.price;
        if (stopHit && stopTarget) {
          exitPrice = hasAdverse
            ? liveExitFill(stopTarget, open.type === "forward" ? "down" : "up")
            : formatPrice(stopTarget);
        } else if (thresholdHit) {
          exitPrice = hasRange
            ? liveExitFill(target, open.type === "forward" ? "up" : "down")
            : p.price;
        }

        if (exitCompositeMode) exitPrice = groupExitPrice ?? p.price;

        const exitWindowHit = inWindows(p.time, exitRanges, false) && !thresholdHit && !stopHit;
        const timeStop = config.maxHoldBars > 0 && held >= config.maxHoldBars;
        const atEnd = isSessionEnd[i] && !live && !overnightExit;
        const legacyReason = stopHit
          ? "达到逆向止损"
          : thresholdHit
            ? intrabarHit
              ? "达到涨跌幅度（盘中触价）"
              : "达到涨跌幅度"
          : exitWindowHit
            ? "到达平仓时间"
            : stagnationHit
              ? `盈利回落平仓（连续${stagnation!.bars}根未达浮度）`
              : timeStop
                ? "时间止损"
                : deadlineReason
                  ? deadlineReason
                  : atEnd
                    ? closeAtDayEnd
                    : null;
        const reason = exitCompositeMode
          ? groupReason ?? deadlineReason ?? (atEnd ? closeAtDayEnd : null)
          : legacyReason;
        if (reason && liveExitHeld(open)) {
          detailParts.push("等待券商开仓成交，暂不平仓");
        } else if (reason) {
          const intrabarExit = exitCompositeMode ? Boolean(groupReason) : (stopHit || thresholdHit);
          const confirmed = !live && intrabarExit ? pathExitOnBar(open, i, held) : null;
          const finalReason = confirmed?.reason ?? reason;
          const finalPrice = confirmed?.price ?? exitPrice;
          const finalTime = confirmed?.time;
          closeLeg(p, i, avgText, finalReason, finalPrice, finalTime);
          exitStatesByCycle.delete(leg.cycle);
          closed = finalReason;
          closedThisBar = true;
        } else if (legs.includes(leg)) {
          leg.favorableSeen = favorableSeen;
          leg.stagnationCount = stagnationCount;
        }
      }
      open = legs[0] ?? null;
    }

    const cooling = lastOpenIndex !== null && i < lastOpenIndex + openCooldown;
    const canOpen: boolean =
      !legs.length &&
      !closedThisBar &&
      !cooling &&
      (live || !isSessionEnd[i]) &&
      !lateBlocked &&
      (config.maxCycles === 0 || roundsStarted < config.maxCycles) &&
      available.gte(firstQty) &&
      !(live && config.liveSuppressOpen);
    const forwardHit: EntryHit | null =
      canOpen && (config.direction === "both" || config.direction === "forward")
        ? entrySignal("forward", i, price, avg)
        : null;
    const reverseHit: EntryHit | null =
      canOpen && (config.direction === "both" || config.direction === "reverse")
        ? entrySignal("reverse", i, price, avg)
        : null;
    const forwardReasons = forwardHit?.reasons ?? null;
    const reverseReasons = reverseHit?.reasons ?? null;

    const pathHit = (type: "forward" | "reverse", hit: EntryHit) =>
      live ? null : (hit.pathLocated !== undefined ? hit.pathLocated : locatePathEntry(type, i, hit));
    let entryLocated: LocatedPathEntry | null = null;
    if (forwardHit) {
      entryLocated = pathHit("forward", forwardHit);
      const fill: string = entryLocated?.fill ?? forwardHit.fill;
      const liveLastIndex = (config.liveSeriesLength ?? points.length) - 1;
      const openTime: string =
        live && config.liveExecutionTime && i === liveLastIndex
          ? config.liveExecutionTime
          : (entryLocated?.time ?? p.time);
      const buy = calculateFee({
        asset: config.asset, side: "buy", price: fill, quantity: firstQtyText, fees: config.fees,
      });
      if (cash.gte(D(buy.cash))) {
        cash = cash.minus(D(buy.cash));
        cycleNo++;
        roundsStarted++;
        exitStatesByCycle.clear();
        const openReason: string = `${forwardHit.reasons.join("·")}·正T买入`;
        open = {
          type: "forward",
          price: fill,
          time: openTime,
          index: i,
          cycle: cycleNo,
          reason: openReason,
          ...(entryLocated?.period ? { openPathPeriod: entryLocated.period } : {}),
          ...(batchPlan.length > 1
            ? {
                quantity: firstQtyText,
                avgPrice: fill,
                batches: 1,
                batchCount: batchPlan.length,
                lastBatchPrice: fill,
                lastBatchIndex: i,
                fills: [{ price: fill, quantity: firstQtyText, time: openTime }],
              }
            : {}),
        };
        legs = [open];
        batchFilled = batchPlan.length > 1 ? 1 : 0;
        lastBatchPrice = fill;
        lastBatchIndex = i;
        lastOpenIndex = i;
        action = "正T买入";
        trades.push({
          index: i, time: openTime, side: "buy", price: fill, quantity: firstQtyText,
          avg: avgText, cycle: cycleNo,
          reason: openReason,
        });
      } else if (config.direction !== "reverse") {
        notes.push(`${openTime} 现金不足，正T买入信号未执行`);
      }
    } else if (reverseHit) {
      entryLocated = pathHit("reverse", reverseHit);
      const fill: string = entryLocated?.fill ?? reverseHit.fill;
      const liveLastIndex = (config.liveSeriesLength ?? points.length) - 1;
      const openTime: string =
        live && config.liveExecutionTime && i === liveLastIndex
          ? config.liveExecutionTime
          : (entryLocated?.time ?? p.time);
      const sell = calculateFee({
        asset: config.asset, side: "sell", price: fill, quantity: firstQtyText, fees: config.fees,
      });
      cash = cash.plus(D(sell.cash));
      available = available.minus(firstQty);
      cycleNo++;
      roundsStarted++;
      exitStatesByCycle.clear();
      const openReason: string = `${reverseHit.reasons.join("·")}·反T卖出`;
      open = {
        type: "reverse",
        price: fill,
        time: openTime,
        index: i,
        cycle: cycleNo,
        reason: openReason,
        ...(entryLocated?.period ? { openPathPeriod: entryLocated.period } : {}),
        ...(batchPlan.length > 1
          ? {
              quantity: firstQtyText,
              avgPrice: fill,
              batches: 1,
              batchCount: batchPlan.length,
              lastBatchPrice: fill,
              lastBatchIndex: i,
              fills: [{ price: fill, quantity: firstQtyText, time: openTime }],
            }
          : {}),
      };
      legs = [open];
      batchFilled = batchPlan.length > 1 ? 1 : 0;
      lastBatchPrice = fill;
      lastBatchIndex = i;
      lastOpenIndex = i;
      action = "反T卖出";
      trades.push({
        index: i, time: openTime, side: "sell", price: fill, quantity: firstQtyText,
        avg: avgText, cycle: cycleNo,
        reason: openReason,
      });
    }

    // 历史回测得不到开仓当根的盘中先后时，平仓价无法确认，当根不止盈也不止损。
    // 实时模式按已经走出的价格判断，开仓当根可以止盈，仍然不止损。
    if (open && open.index === i && action) {
      const opened = open;
      let profitReason: string | null = null;
      let profitPrice: string | null = null;
      let profitTime: string | undefined;
      let sameBarText = "";
      if (live) {
        const openPrice = D(legRefPrice(opened));
        const openQty = legQtyText(opened);
        const extremeText = opened.type === "forward" ? p.high : p.low;
        const hasRange = extremeText != null && extremeText !== "";
        const extreme = hasRange ? D(extremeText!) : price;
        const movePct = (at: Decimal) =>
          opened.type === "forward"
            ? at.minus(openPrice).div(openPrice).mul(100)
            : openPrice.minus(at).div(openPrice).mul(100);
        const profitFill = (trigger: Decimal) =>
          formatPrice(
            touchFillPrice(trigger, trigger, barHighPx(i), barLowPx(i), opened.type === "forward" ? "up" : "down") ??
              trigger,
          );
        if (exitCompositeMode) {
          for (let gi = 0; gi < exitGroups.length && !profitReason; gi++) {
            const group = exitGroups[gi];
            const rules = exitRulesOf(group).filter((rule) => rule.kind !== "stop");
            if (!rules.length) continue;
            const checks = rules.map((rule) => {
              if (rule.kind !== "move" && rule.kind !== "profit") return { rule, ok: false, fill: null as string | null };
              const need = rule.threshold!;
              const profitAt = (at: Decimal) =>
                rule.kind === "profit"
                  ? legProfitPct(legRefPrice(opened), formatPrice(at), opened.type, config.asset, openQty, config.fees)
                  : movePct(at);
              const ok = profitAt(price).gte(need) || (hasRange && profitAt(extreme).gte(need));
              const targetText =
                rule.kind === "profit"
                  ? positionProfitPrice(legRefPrice(opened), need.toString(), opened.type, config.asset, openQty, config.fees)
                  : null;
              const target = targetText ? D(targetText) : exitTargetPrice(openPrice, need, opened.type, config.asset);
              return {
                rule,
                ok: ok && (rule.kind !== "profit" || targetText !== null),
                fill: ok && (rule.kind !== "profit" || targetText)
                  ? (hasRange ? profitFill(target) : price.toFixed(config.asset === "stock" ? 2 : 3))
                  : null,
              };
            });
            const passed = checks.filter((c) => c.ok);
            const hit = group.logic === "and" ? passed.length === checks.length && checks.length > 0 : passed.length > 0;
            if (!hit) continue;
            const moveHit = passed.find((c) => (c.rule.kind === "move" || c.rule.kind === "profit") && c.fill);
            if (!moveHit?.fill) continue;
            const prefix = group.name ? `组[${group.name}]` : `组${gi + 1}`;
            profitReason = `${prefix}[${moveHit.rule.name || (moveHit.rule.kind === "profit" ? "盈利" : "达到涨跌幅度")}]`;
            profitPrice = moveHit.fill;
          }
          if (!profitReason) {
            const standing = customStandingHit(opened, 0, price.toString(), p.high, p.low, false);
            if (standing) {
              profitReason = "达到涨跌幅度";
              profitPrice = hasRange ? profitFill(D(standing.target)) : p.price;
            }
          }
        } else if (movePct(price).gte(minMove) || (hasRange && movePct(extreme).gte(minMove))) {
          const target = exitTargetPrice(openPrice, minMove, opened.type, config.asset);
          profitReason = hasRange && movePct(extreme).gte(minMove) ? "达到涨跌幅度（盘中触价）" : "达到涨跌幅度";
          profitPrice = hasRange ? profitFill(target) : p.price;
        }
        sameBarText = profitReason
          ? `开仓当根止盈 ${profitReason}✓ · 开仓当根不止损`
          : "开仓当根止盈✗ · 开仓当根不止损";
      } else {
        const located = entryLocated;
        const profit = located ? pathProfitAfter(opened, located, i) : null;
        profitReason = profit?.reason ?? null;
        profitPrice = profit?.price ?? null;
        profitTime = profit?.time;
        sameBarText = profit
          ? `开仓当根止盈 ${profit.reason}✓ · 开仓当根不止损`
          : located
            ? "开仓当根不止盈 · 更小周期未确认开仓后的价格走向 · 开仓当根不止损"
            : "开仓当根不止盈 · 缺少更小周期，无法确认平仓价 · 开仓当根不止损";
      }
      exitDetail = exitDetail ? `${exitDetail} · ${sameBarText}` : sameBarText;
      detailParts.push(sameBarText);
      if (profitReason && profitPrice && liveExitHeld(open)) {
        detailParts.push("等待券商开仓成交，暂不平仓");
      } else if (profitReason && profitPrice) {
        closeLeg(p, i, avgText, profitReason, profitPrice, profitTime);
        closed = profitReason;
        closedThisBar = true;
      }
    }

    if (legs.length && !closedThisBar && tryAddBatches(i, p, price, avgText) && !action)
      action = legs[0].type === "forward" ? "正T加仓" : "反T加仓";

    if (!action) {
      blocked = closedThisBar
        ? "当根已平仓，不再开新仓"
        : open
        ? "已有未平仓腿"
        : cooling
          ? `开仓冷却中（${openCooldown}根）`
        : !live && isSessionEnd[i]
          ? "当日末根禁止开仓"
          : lateBlocked
            ? `临近收盘（最后${lateBars}根）禁止开仓`
            : config.maxCycles !== 0 && cycleNo >= config.maxCycles
            ? "已达最多次数"
            : available.lt(firstQty)
              ? "可做T数量不足（T+1）"
              : !forwardReasons && !reverseReasons
                ? directionMiss
                  ? "涨跌方向与做T方向不符（正T需跌/反T需涨）"
                  : entryRanges.length && !inWindows(liveWindowTime(i), entryRanges, true)
                    ? "不在开仓时间段"
                    : "规则未同时满足"
                : "现金不足";
    }
    diagnostics.push({
      index: i,
      time: p.time,
      price: p.price,
      avg: avgText,
      changePct: change ? change.toFixed(2) : null,
      changeBase,
      volumeTimes: times ? times.toFixed(2) : null,
      volumeBase,
      deviationPct: deviationPct.toFixed(2),
      detail: detailParts.join(" · "),
      exitDetail,
      high: p.high ?? null,
      low: p.low ?? null,
      action,
      closed,
      blocked,
    });

    let openLegValue = D(0);
    for (const l of legs) {
      const heldQty = D(legQtyText(l));
      const heldPrice = D(legRefPrice(l));
      openLegValue = openLegValue.plus(
        l.type === "forward"
          ? price.minus(heldPrice).mul(heldQty)
          : heldPrice.minus(price).mul(heldQty),
      );
    }
    equity.push({
      index: i,
      time: p.time,
      price: p.price,
      avg: avgText,
      cumulativeNet: cumulativeNet.toFixed(2),
      openLegValue: openLegValue.toFixed(2),
      cumulativeWithFloating: cumulativeNet.plus(openLegValue).toFixed(2),
    });
  }

  const lastEquity = equity[equity.length - 1];
  const floatingNet = lastEquity ? D(lastEquity.openLegValue) : D(0);
  const cumulativeWithFloating = lastEquity
    ? D(lastEquity.cumulativeWithFloating)
    : cumulativeNet;

  const lastPoint = points[points.length - 1];
  const holdReason = live
    ? "实时模式中，等待平仓规则"
    : overnightExit
      ? "时间平仓可过夜，持有满规则天数前不平仓"
      : config.lastSessionOpen
        ? "最新交易日尚未收盘，继续持有"
        : "尚未触发平仓规则";
  const toOpenPosition = (leg: OpenLeg): OpenPosition => {
    const heldQty = D(legQtyText(leg));
    const heldPrice = D(legRefPrice(leg));
    const last = D(lastPoint.price);
    const floating = leg.type === "forward"
      ? last.minus(heldPrice).mul(heldQty)
      : heldPrice.minus(last).mul(heldQty);
    return {
      cycle: leg.cycle,
      type: leg.type,
      quantity: legQtyText(leg),
      openTime: leg.time,
      openPrice: leg.price,
      ...(leg.fills && leg.fills.length > 1
        ? { avgOpenPrice: legRefPrice(leg), fills: leg.fills.map((fill) => ({ ...fill })) }
        : leg.fills
          ? { fills: leg.fills.map((fill) => ({ ...fill })) }
          : {}),
      ...(leg.customStopPrice ? { customStopPrice: leg.customStopPrice } : {}),
      ...(leg.customTakeProfitPrice ? { customTakeProfitPrice: leg.customTakeProfitPrice } : {}),
      lastTime: lastPoint.time,
      lastPrice: lastPoint.price,
      floating: floating.toFixed(2),
      calendarDays: elapsedCalendarDays(leg.time, lastPoint.time),
      openReason: leg.reason,
      reason: holdReason,
    };
  };
  const openPositions = legs.map(toOpenPosition);
  const openPosition: OpenPosition | null = openPositions[0] ?? null;

  if (multiSession)
    notes.push(
      `多日日内回测：共 ${sessionEndList.length} 个交易日，每个已收盘交易日末根K线按收盘价强制平掉未平仓腿，隔夜不持仓；做T池次日按 T+1 恢复。`,
    );
  if (config.lastSessionOpen)
    notes.push("最新交易日尚未收盘：最后一根K线不是收盘价，当日不强制平仓，允许在该根继续开仓。");
  if (points.some((p) => p.high != null || p.low != null))
    notes.push(
      live
        ? "模拟实盘：开仓按K线最高/最低价相对前收的涨跌幅判断，触及阈值即按触发价成交（开盘已越过则按开盘价）；平仓同样在盘中触及目标价时按目标价成交，不用收盘价。实时模式按已经走出的价格判断，开仓当根可以止盈，不允许止损。"
        : "历史回测：开仓按K线最高/最低价相对前收的涨跌幅判断，触及阈值即按触发价成交（开盘已越过则按开盘价）；平仓同样在盘中触及目标价时按目标价成交，不用收盘价。开仓当根只有在更小周期K线确认开仓之后的价格走向时才允许止盈；得不到更小周期时，无法确认平仓价，开仓当根不止盈也不止损。",
    );
  if (entryRanges.length)
    notes.push(
      `开仓时间段 ${windowTexts.length ? windowTexts.map(timeWindowLabel).join("、") : `${formatClock(timeFrom)}–${formatClock(timeTo)}`}（含端点），只有时段内的K线允许开仓；结束为空或 - 表示到收盘。`,
    );
  if (entryGroups.length) {
    const labels: Record<AutoEntryRuleKind, string> = {
      change: "涨跌幅", volume: "量倍数", deviation: "均价线偏离", time: "开仓时间",
      streak: "连续涨跌", deadline: "截止时间平仓", batchOpen: "分批开仓",
    };
    const text = entryGroups
      .map((group, index) => {
        const parts = entryRulesOf(group).map((rule) => {
          const label = rule.name || labels[rule.kind as AutoEntryRuleKind] || rule.kind;
          const suffix = rule.threshold ? ` ${rule.threshold}${rule.kind === "volume" ? "倍" : "%"}` : "";
          return `${label}${suffix}${rule.kind === "streak" ? `/${rule.bars || 3}根·${streakPeriodLabel(rule.period)}` : ""}`;
        });
        return `组${index + 1}${group.name ? `「${group.name}」` : ""}：${parts.join(group.logic === "and" ? " 且 " : " 或 ")}`;
      })
      .join("；");
    notes.push(
      `多规则组合：${text}。组间为「或」，任一组命中即开仓；组内按各自「且/或」判断；开仓时间作为普通规则参与组合，尾盘禁开仍为全局硬条件；仅量比/时间触发时仍要求当根价格方向正确。`,
    );
    const streakRules = entryGroups.flatMap((g) =>
      entryRulesOf(g).filter((r) => r.kind === "streak"),
    );
    if (streakRules.length) {
      notes.push(
        "连续涨跌规则：在规则指定的K线周期上，从当前K线往前数 X 根。前面各根按收盘价逐根同向，当前这根按盘中最高/最低价确认同向，累计幅度也按该最高/最低价计算；达到设定百分比即触发。连续上涨触发反T（先卖后买），连续下跌触发正T（先买后卖）。分钟周期的连续段不跨交易日；日线按交易日连续计算。回测周期更短时，日线连续涨跌按当日已经走出的最高/最低价计入当天这根，不等到 15:00；其他更高分钟周期仍按已收盘K线对齐，不使用未来数据。",
      );
      const missing = streakRules.filter((r) => r.period && !auxStreak.has(r.period));
      if (missing.length)
        notes.push(
          `连续涨跌规则指定的周期（${[...new Set(missing.map((r) => streakPeriodLabel(r.period)))].join("、")}）没有对应K线序列，该规则不改用当前回测周期。`,
        );
    }
  } else {
    const usableGroups = (rules.groups ?? []).filter(
      (group) => (group.change && rules.change) || (group.volume && rules.volume) || (group.deviation && rules.deviation),
    );
    if (usableGroups.length) {
      const names: Record<string, string> = { change: "涨跌幅", volume: "量倍数", deviation: "均价线偏离" };
      const text = usableGroups
        .map((group, index) => {
          const parts: string[] = [];
          if (group.change && rules.change) parts.push(names.change);
          if (group.volume && rules.volume) parts.push(names.volume);
          if (group.deviation && rules.deviation) parts.push(names.deviation);
          return `组${index + 1}：${parts.join(group.logic === "and" ? " 且 " : " 或 ")}`;
        })
        .join("；");
      notes.push(
        `多规则组合：${text}。组与组之间为「或」，任一组命中即开仓；组内按各自「且/或」判断；开仓时间段与尾盘禁开仍为全局硬条件；仅量比触发时仍要求当根价格方向正确。`,
      );
    }
  }
  if (deadlineMinute !== null)
    notes.push(
      `开仓侧截止时间规则：到达 ${formatClock(deadlineMinute)} 后，若当日未平仓腿仍未命中任何平仓规则，则按该K线收盘价强制平仓；平仓规则先命中则以其为准。多个截止时间取最早的一个。`,
    );
  if (!entryCompositeMode && (rules.groups?.length ?? 0) === 0 && rules.logic === "or")
    notes.push("规则组合为「或」：任一启用的信号规则满足即可开仓；仅量比触发时仍要求当根价格方向正确。");
  if (exitGroups.length) {
    const labels: Record<AutoRuleKind, string> = {
      change: "单K线涨跌幅", volume: "成交量放大倍数", deviation: "均价线偏离",
      time: "时间窗口", streak: "连续涨跌", deadline: "截止时间平仓", batchOpen: "分批开仓",
      move: "达到涨跌幅度", profit: "盈利", exitTime: "到达平仓时间", stagnation: "盈利回落平仓",
      stop: "达到逆向止损", hold: "时间止损", holdDays: "时间平仓（天）",
    };
    const text = exitGroups
      .map((group, index) => {
        const parts = exitRulesOf(group).map((rule) => {
          const label = rule.name || labels[rule.kind] || rule.kind;
          if (rule.kind === "change" || rule.kind === "deviation" || rule.kind === "streak" || rule.kind === "move" || rule.kind === "profit" || rule.kind === "stop")
            return `${label} ${rule.threshold}%${rule.kind === "streak" ? `/${rule.bars || 3}根·${streakPeriodLabel(rule.period)}` : ""}`;
          if (rule.kind === "volume") return `${label} ${rule.threshold}倍`;
          if (rule.kind === "time" || rule.kind === "exitTime")
            return `${label} ${parseTimeWindows(rule.windows).map(timeWindowLabel).join(",") || "未设置"}`;
          if (rule.kind === "hold") return `${label} ${rule.bars}根`;
          if (rule.kind === "holdDays") return `${label} ${rule.bars}天`;
          return `${label} 第${rule.startBar}根起/${rule.bars}根`;
        });
        return `组${index + 1}${group.name ? `「${group.name}」` : ""}：${parts.join(group.logic === "and" ? " 且 " : " 或 ")}`;
      })
      .join("；");
    notes.push(
      `平仓规则组：${text}。组间为「或」，任一组命中即按该组规则平仓；组内按各自「且/或」判断；逆向止损与盘中触价按目标价成交，其余按收盘价；${
        overnightExit ? "时间平仓规则启用后可跨夜持仓，交易日末不再强制平仓" : "收盘强平仍为全局硬条件"
      }。`,
    );
  }
  if (!exitCompositeMode && stopEnabled && stopPct.gt(0))
    notes.push(
      `逆向止损：未平仓腿逆向浮动达到 ${stopPct}% 时，按开仓价往不利方向取整的目标价平仓；盘中最低/最高价触及即成交，且优先于盈利触价和平仓时间。开仓后须满冷却根数才可止损（默认 2 根：开仓当根和下一根都不止损）。`,
    );
  if (lateBars > 0 && !live)
    notes.push(`尾盘禁开：每个交易日最后 ${lateBars} 根K线内不再新开仓，避免被收盘强平随机决定盈亏。`);
  if (!exitCompositeMode && exitRanges.length)
    notes.push(
      `平仓时间段 ${parseTimeWindows(config.exitWindows!).map(timeWindowLabel).join("、")}（含端点）：未平仓腿在该时段内按当前K线收盘价强制平仓。`,
    );
  if (!exitCompositeMode && stagnation)
    notes.push(
      `盈利回落平仓：开仓后从第 ${stagnation.startBar} 根起，盘中出现过优于开仓价的价格后，连续 ${stagnation.bars} 根K线未达单股浮动条件即按收盘价平仓。`,
    );
  if (open && !live) {
    notes.push(
      overnightExit
        ? `价格序列结束时仍有未平仓腿；已启用时间平仓（可过夜），持有满规则天数前不按交易日末强平，浮动盈亏已计入做T累计收益`
        : config.lastSessionOpen
          ? "当前交易日尚未收盘：最后一根K线不是收盘价，未平仓腿继续持有，其浮动盈亏已计入做T累计收益"
          : "价格序列结束时仍有未平仓腿；已在最后一根价格按收盘口径强制平仓",
    );
  } else if (open) {
    notes.push("当前仍有未平仓腿，实时模式继续等待下一次报价平仓");
  }

  const wins = cycles.filter((c) => D(c.net).gt(0)).length;
  const losses = cycles.filter((c) => D(c.net).lt(0)).length;
  const flats = cycles.length - wins - losses;
  const totalNet = cycles.reduce((s, c) => s.plus(c.net), D(0));
  const totalGross = cycles.reduce((s, c) => s.plus(c.gross), D(0));
  const totalFees = cycles.reduce((s, c) => s.plus(c.fees), D(0));
  const holdTrip = calculateRoundTrip({
    asset: config.asset,
    buyPrice: points[0].price,
    sellPrice: points[points.length - 1].price,
    quantity: openingPosition.toString(),
    fees: config.fees,
  });
  const buyHoldNet = holdTrip.net;

  return {
    avgLine,
    trades,
    cycles,
    openPosition,
    openPositions,
    equity,
    sessionEnds: breaks,
    diagnostics,
    summary: {
      cycles: cycles.length,
      wins,
      losses,
      flats,
      winRate: cycles.length ? D(wins).div(cycles.length).mul(100).toFixed(1) : "0.0",
      totalNet: totalNet.toFixed(2),
      totalGross: totalGross.toFixed(2),
      totalFees: totalFees.toFixed(2),
      avgNetPerCycle: cycles.length ? totalNet.div(cycles.length).toFixed(2) : "0.00",
      maxDrawdown: maxDrawdown.toFixed(2),
      finalCash: cash.toFixed(2),
      finalAvailable: available.toString(),
      baseRetained: config.tradableQuantity !== undefined ? base.toString() : "0",
      tradableStart: tradable.toString(),
      maxSharedCycles: maxShared,
      buyHoldNet,
      excessNet: totalNet.minus(buyHoldNet).toFixed(2),
      floatingNet: floatingNet.toFixed(2),
      cumulativeWithFloating: cumulativeWithFloating.toFixed(2),
      sessions: sessionEndList.length,
    },
    notes,
    checkpoint: {
      cash: cash.toString(),
      available: available.toString(),
      cycleNo,
      roundsStarted,
      open: open ? { ...open } : null,
      opens: legs.map((item) => ({ ...item })),
      batchFilled,
      lastBatchPrice,
      lastBatchIndex,
      cycles: cycles.map((cycle) => ({ ...cycle })),
      trades: trades.map((trade) => ({ ...trade })),
      cumulativeNet: cumulativeNet.toString(),
      peak: peak.toString(),
      maxDrawdown: maxDrawdown.toString(),
      favorableSeen,
      stagnationCount,
      lastOpenIndex,
      nextIndex: points.length,
    },
  };
}

/** 按现价平掉 result 中的未平仓腿（用于界面「平仓」按钮）。 */
export function closeOpenLegAtPrice(
  result: AutoTResult,
  config: AutoTConfig,
  closePrice: string,
  closeTime: string,
  closeReason = "手动平仓",
  targetCycle?: number,
): AutoTResult | null {
  const positions = result.openPositions?.length
    ? result.openPositions
    : result.openPosition
      ? [result.openPosition]
      : [];
  const pos = targetCycle == null ? positions[0] : positions.find((item) => item.cycle === targetCycle);
  if (!pos) return null;
  let price: Decimal;
  try {
    price = D(closePrice);
    if (!price.gt(0)) return null;
  } catch {
    return null;
  }
  const priceText = closePrice;
  const openTrade = result.trades.find(
    (t) =>
      t.cycle === pos.cycle &&
      ((pos.type === "forward" && t.side === "buy") || (pos.type === "reverse" && t.side === "sell")),
  );
  const avg = openTrade?.avg ?? priceText;
  const tradeIndex =
    result.trades.length > 0 ? Math.max(...result.trades.map((t) => t.index)) + 1 : 0;
  const fills = pos.fills?.length
    ? pos.fills
    : [{ price: pos.openPrice, quantity: pos.quantity || config.quantity, time: pos.openTime }];
  const fillQty = fills.reduce((sum, fill) => sum.plus(fill.quantity), D(0)).toString();
  const settled = settleOpenFills(pos.type, fills, priceText, config.asset, config.fees);
  const gross = settled.gross;
  const fees = settled.fees;
  const net = settled.net;
  const side: "buy" | "sell" = pos.type === "forward" ? "sell" : "buy";
  const cycle: SimCycle = {
    index: pos.cycle,
    type: pos.type,
    quantity: fillQty,
    openTime: pos.openTime,
    openPrice: pos.openPrice,
    ...(fills.length > 1
      ? {
          avgOpenPrice: pos.avgOpenPrice ?? averageFillPrice(fills, config.asset === "stock" ? 2 : 3),
          fills: fills.map((fill) => ({ ...fill })),
        }
      : {}),
    closeTime,
    closePrice: priceText,
    gross,
    fees,
    net,
    openReason: pos.openReason,
    closeReason,
  };
  const trades = [
    ...result.trades,
    {
      index: tradeIndex,
      time: closeTime,
      side,
      price: priceText,
      quantity: fillQty,
      avg,
      cycle: pos.cycle,
      reason: closeReason,
    },
  ];
  const cycles = [...result.cycles, cycle];
  const totalNet = D(result.summary.totalNet).plus(net);
  const totalGross = D(result.summary.totalGross).plus(gross);
  const totalFees = D(result.summary.totalFees).plus(fees);
  const wins = result.summary.wins + (D(net).gt(0) ? 1 : 0);
  const losses = result.summary.losses + (D(net).lt(0) ? 1 : 0);
  const flats = result.summary.flats + (D(net).eq(0) ? 1 : 0);
  const cycleCount = cycles.length;
  const remaining = positions
    .filter((item) => item.cycle !== pos.cycle)
    .map((item) => ({ ...item }));
  const remainingLegs = (result.checkpoint.opens?.length
    ? result.checkpoint.opens
    : result.checkpoint.open
      ? [result.checkpoint.open]
      : []
  ).filter((item) => item && item.cycle !== pos.cycle);
  const floating = remaining.reduce((sum, item) => sum.plus(item.floating), D(0));
  return {
    ...result,
    trades,
    cycles,
    openPosition: remaining[0] ?? null,
    openPositions: remaining,
    summary: {
      ...result.summary,
      cycles: cycleCount,
      wins,
      losses,
      flats,
      winRate: cycleCount ? D(wins).div(cycleCount).mul(100).toFixed(1) : "0.0",
      totalNet: totalNet.toFixed(2),
      totalGross: totalGross.toFixed(2),
      totalFees: totalFees.toFixed(2),
      avgNetPerCycle: cycleCount ? totalNet.div(cycleCount).toFixed(2) : "0.00",
      floatingNet: floating.toFixed(2),
      cumulativeWithFloating: totalNet.plus(floating).toFixed(2),
    },
    checkpoint: {
      ...result.checkpoint,
      open: remainingLegs[0] ? { ...remainingLegs[0] } : null,
      opens: remainingLegs.map((item) => ({ ...item! })),
      cycles: cycles.map((c) => ({ ...c })),
      trades: trades.map((t) => ({ ...t })),
      cumulativeNet: totalNet.toString(),
      favorableSeen: false,
      stagnationCount: 0,
    },
  };
}

/** 券商撤掉尚未成交的后续批次时，回退策略里对应的那一笔加仓。首批仍用整腿撤销。 */
export function dropLastOpenBatch(
  result: AutoTResult,
  config: AutoTConfig,
  batchPrice: string,
  batchIndex: number,
): AutoTResult | null {
  const pos = result.openPosition;
  const leg = result.checkpoint.open;
  if (!pos?.fills || !leg?.fills || batchIndex < 2 || pos.fills.length !== batchIndex) return null;
  const last = pos.fills[pos.fills.length - 1];
  if (last.price !== batchPrice) return null;
  const fills = pos.fills.slice(0, -1).map((fill) => ({ ...fill }));
  const digits = config.asset === "stock" ? 2 : 3;
  const fee = calculateFee({
    asset: config.asset,
    side: pos.type === "forward" ? "buy" : "sell",
    price: last.price,
    quantity: last.quantity,
    fees: config.fees,
  });
  const cash = pos.type === "forward"
    ? D(result.checkpoint.cash).plus(fee.cash)
    : D(result.checkpoint.cash).minus(fee.cash);
  const available = pos.type === "reverse"
    ? D(result.checkpoint.available).plus(last.quantity)
    : D(result.checkpoint.available);
  const quantity = fills.reduce((sum, fill) => sum.plus(fill.quantity), D(0)).toString();
  const avgOpenPrice = averageFillPrice(fills, digits);
  const trades = [...result.trades];
  for (let i = trades.length - 1; i >= 0; i--) {
    const trade = trades[i];
    if (trade.cycle === pos.cycle && trade.price === last.price && trade.quantity === last.quantity) {
      trades.splice(i, 1);
      break;
    }
  }
  const openPosition: OpenPosition = {
    ...pos,
    quantity,
    fills,
    ...(fills.length > 1 ? { avgOpenPrice } : { avgOpenPrice: undefined }),
  };
  if (fills.length <= 1) delete openPosition.avgOpenPrice;
  const nextOpen = {
    ...leg,
    quantity,
    avgPrice: avgOpenPrice,
    batches: fills.length,
    lastBatchPrice: fills[fills.length - 1]?.price ?? leg.price,
    fills,
  };
  return {
    ...result,
    trades,
    openPosition,
    openPositions: [openPosition],
    checkpoint: {
      ...result.checkpoint,
      cash: cash.toString(),
      available: available.toString(),
      trades: trades.map((trade) => ({ ...trade })),
      open: nextOpen,
      opens: [nextOpen],
      batchFilled: fills.length,
      lastBatchPrice: nextOpen.lastBatchPrice,
    },
  };
}

/** Deterministic mean-reverting walk for browser preview and demos. */
export function demoPoints(options: {
  count?: number;
  start?: string;
  seed?: number;
  volatility?: string;
} = {}): PricePoint[] {
  const count = Math.min(options.count ?? 240, INTRADAY_TIMES.length);
  const start = options.start ?? "10.00";
  const volatility = options.volatility ?? "0.004";
  let seed = options.seed ?? 20261214;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const anchor = num(start, "起始价");
  const vol = num(volatility, "波动率");
  let price = anchor;
  let cumAmount = D(0),
    cumVolume = D(0);
  const points: PricePoint[] = [];
  for (let i = 0; i < count; i++) {
    const drift = anchor.minus(price).mul("0.06");
    const shock = D(rand() - 0.5).mul(2).mul(vol).mul(anchor);
    price = Decimal.max(D("0.01"), price.plus(drift).plus(shock)).toDecimalPlaces(
      configDecimals("stock"),
    );
    const lots = Math.floor(20 + rand() * 180);
    cumVolume = cumVolume.plus(lots);
    cumAmount = cumAmount.plus(price.mul(lots).mul(100));
    const time = INTRADAY_TIMES[i];
    points.push({
      time: `${time.slice(0, 2)}:${time.slice(2)}`,
      price: price.toFixed(2),
      volume: cumVolume.toString(),
      amount: cumAmount.toFixed(2),
    });
  }
  return points;
}

function configDecimals(asset: Asset): number {
  return asset === "stock" ? 2 : 3;
}

/** 配对明细删除用的稳定键：序号、方向、开平仓时间和价格、数量。 */
export function cyclePairKey(cycle: Pick<SimCycle, "index" | "type" | "openTime" | "openPrice" | "closeTime" | "closePrice" | "quantity">): string {
  return [cycle.index, cycle.type, cycle.openTime, cycle.openPrice, cycle.closeTime, cycle.closePrice, cycle.quantity].join("|");
}

/** 同一笔配对在补年份前后的时间文本不同，比较时忽略单侧缺失的年份。 */
function pairKeyParts(key: string): { loose: string; years: string[] } {
  const parts = key.split("|");
  const years: string[] = [];
  for (const at of [2, 4]) {
    const text = parts[at] ?? "";
    const m = /^(?:(\d{4})[/-])?(\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(text.trim());
    if (!m) {
      years.push("");
      continue;
    }
    years.push(m[1] ?? "");
    const day = `${m[2].padStart(2, "0")}/${m[3].padStart(2, "0")}`;
    parts[at] = m[4] ? `${day} ${m[4].padStart(2, "0")}:${m[5]}` : day;
  }
  return { loose: parts.join("|"), years };
}

/** 从结果里去掉已删除的配对，并按剩余配对重算收益汇总。持仓和检查点现金保持不变。 */
export function removePairedCycles(result: AutoTResult, keys: Iterable<string>): AutoTResult {
  const deleted = new Map<string, string[][]>();
  for (const key of keys) {
    const { loose, years } = pairKeyParts(key);
    const list = deleted.get(loose) ?? [];
    list.push(years);
    deleted.set(loose, list);
  }
  if (!deleted.size) return result;
  const removed = result.cycles.filter((cycle) => {
    const { loose, years } = pairKeyParts(cyclePairKey(cycle));
    return deleted.get(loose)?.some((other) =>
      other.every((year, i) => !year || !years[i] || year === years[i]),
    ) ?? false;
  });
  if (!removed.length) return result;
  const removedIndexes = new Set(removed.map((cycle) => cycle.index));
  const cycles = result.cycles.filter((cycle) => !removedIndexes.has(cycle.index));
  const trades = result.trades.filter((trade) => !removedIndexes.has(trade.cycle));
  const wins = cycles.filter((cycle) => D(cycle.net).gt(0)).length;
  const losses = cycles.filter((cycle) => D(cycle.net).lt(0)).length;
  const flats = cycles.length - wins - losses;
  const totalNet = cycles.reduce((sum, cycle) => sum.plus(cycle.net), D(0));
  const totalGross = cycles.reduce((sum, cycle) => sum.plus(cycle.gross), D(0));
  const totalFees = cycles.reduce((sum, cycle) => sum.plus(cycle.fees), D(0));
  let cumulative = D(0);
  let peak = D(0);
  let maxDrawdown = D(0);
  for (const cycle of cycles) {
    cumulative = cumulative.plus(cycle.net);
    peak = Decimal.max(peak, cumulative);
    maxDrawdown = Decimal.max(maxDrawdown, peak.minus(cumulative));
  }
  const floating = D(result.summary.floatingNet);
  const buyHold = D(result.summary.buyHoldNet);
  return {
    ...result,
    cycles,
    trades,
    summary: {
      ...result.summary,
      cycles: cycles.length,
      wins,
      losses,
      flats,
      winRate: cycles.length ? D(wins).div(cycles.length).mul(100).toFixed(1) : "0.0",
      totalNet: totalNet.toFixed(2),
      totalGross: totalGross.toFixed(2),
      totalFees: totalFees.toFixed(2),
      avgNetPerCycle: cycles.length ? totalNet.div(cycles.length).toFixed(2) : "0.00",
      maxDrawdown: maxDrawdown.toFixed(2),
      excessNet: totalNet.minus(buyHold).toFixed(2),
      cumulativeWithFloating: totalNet.plus(floating).toFixed(2),
    },
    checkpoint: {
      ...result.checkpoint,
      cycles: cycles.map((cycle) => ({ ...cycle })),
      trades: trades.map((trade) => ({ ...trade })),
      cumulativeNet: totalNet.toString(),
      peak: peak.toString(),
      maxDrawdown: maxDrawdown.toString(),
    },
  };
}

/** 修改某一笔未平仓持仓的止损价或止盈价。传 null 表示恢复按平仓规则计算。 */
export function setOpenExitPrices(
  result: AutoTResult,
  cycle: number,
  prices: { stopPrice?: string | null; takeProfitPrice?: string | null },
): AutoTResult | null {
  const positions = result.openPositions?.length
    ? result.openPositions
    : result.openPosition
      ? [result.openPosition]
      : [];
  if (!positions.some((item) => item.cycle === cycle)) return null;
  const patch = <T extends { cycle: number; customStopPrice?: string; customTakeProfitPrice?: string }>(item: T): T => {
    if (item.cycle !== cycle) return item;
    const next = { ...item };
    if (prices.stopPrice === null) delete next.customStopPrice;
    else if (prices.stopPrice) next.customStopPrice = prices.stopPrice;
    if (prices.takeProfitPrice === null) delete next.customTakeProfitPrice;
    else if (prices.takeProfitPrice) next.customTakeProfitPrice = prices.takeProfitPrice;
    return next;
  };
  const openPositions = positions.map((item) => patch(item));
  const legs = (result.checkpoint.opens?.length
    ? result.checkpoint.opens
    : result.checkpoint.open
      ? [result.checkpoint.open]
      : []
  ).map((item) => (item ? patch(item) : item));
  return {
    ...result,
    openPosition: openPositions[0] ?? null,
    openPositions,
    checkpoint: {
      ...result.checkpoint,
      open: legs[0] ? { ...legs[0] } : null,
      opens: legs.filter((item): item is NonNullable<typeof item> => !!item).map((item) => ({ ...item })),
    },
  };
}
