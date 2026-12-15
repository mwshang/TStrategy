import Decimal from "decimal.js";
import {
  calculateFee,
  calculateRoundTrip,
  priceInput,
  quantityInput,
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
}

export type AutoTDirection = "both" | "forward" | "reverse";

/** Selectable entry rules. Enabled rules must ALL match on the same bar. */
export interface AutoTRules {
  /** Single-bar close change threshold in percent, e.g. "2.5". */
  change: boolean;
  changeThreshold: string;
  /** Current bar volume divided by previous bar volume, e.g. "3". */
  volume: boolean;
  volumeMultiple: string;
  /** Legacy VWAP deviation rule. */
  deviation: boolean;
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
  closeTime: string;
  closePrice: string;
  gross: string;
  fees: string;
  net: string;
  closeReason: string;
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
  equity: EquityPoint[];
  summary: AutoTSummary;
  notes: string[];
  /** Indices of the last bar of each session except the final one (chart separators). */
  sessionEnds: number[];
  /** One diagnosis row per bar, in the same order as points. */
  diagnostics: BarDiagnostic[];
}

const D = (value: Decimal.Value) => new Decimal(value);
const num = (value: string | number | Decimal, label: string) => {
  const d = D(value as Decimal.Value);
  if (!d.isFinite()) throw new Error(`${label}无效`);
  return d;
};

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
  if (!Number.isInteger(config.maxHoldBars) || config.maxHoldBars < 0)
    throw new Error("最长持有分钟数须为非负整数");
  if (config.rules) {
    if (!config.rules.change && !config.rules.volume && !config.rules.deviation)
      throw new Error("至少要启用一种做T规则");
    if (config.rules.change) {
      const pct = num(config.rules.changeThreshold, "单根涨跌幅阈值");
      if (pct.lt(0) || pct.gt(50)) throw new Error("单根涨跌幅阈值须在 0 至 50 之间");
    }
    if (config.rules.volume) {
      const times = num(config.rules.volumeMultiple, "成交量倍数");
      if (times.lt(0)) throw new Error("成交量倍数不能为负");
    }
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
  const maxShared = tradable.div(qty).floor().toNumber();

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

  const avgLine = averageLine(points, sessionStartList);
  const trades: SimTrade[] = [];
  const cycles: SimCycle[] = [];
  const equity: EquityPoint[] = [];
  let cash = D(config.cash);
  let available = tradable;
  let open: OpenLeg | null = null;
  let cycleNo = 0;
  let cumulativeNet = D(0);
  let peak = D(0),
    maxDrawdown = D(0);

  const closeLeg = (p: PricePoint, index: number, avg: string, closeReason: string) => {
    if (!open) return;
    const leg = open;
    const price = p.price;
    let gross: Decimal, fees: Decimal, net: Decimal, buyPrice: string, sellPrice: string;
    if (leg.type === "forward") {
      buyPrice = leg.price;
      sellPrice = price;
      const trip = calculateRoundTrip({
        asset: config.asset,
        buyPrice,
        sellPrice,
        quantity: config.quantity,
        fees: config.fees,
      });
      gross = D(trip.gross);
      fees = D(trip.totalFees);
      net = D(trip.net);
      available = available.minus(qty);
      cash = cash.plus(D(trip.sell.cash));
      trades.push({
        index, time: p.time, side: "sell", price, quantity: config.quantity, avg,
        cycle: leg.cycle, reason: closeReason,
      });
    } else {
      sellPrice = leg.price;
      buyPrice = price;
      const plan = estimatePlan({
        asset: config.asset,
        buyPrice,
        sellPrice,
        buyQty: config.quantity,
        sellQty: config.quantity,
        fees: config.fees,
      });
      gross = D(plan.gross);
      fees = D(plan.allocatedFees);
      net = D(plan.exactProfit);
      const buy = calculateFee({
        asset: config.asset, side: "buy", price, quantity: config.quantity, fees: config.fees,
      });
      if (cash.lt(D(buy.cash)))
        notes.push(`${p.time} 现金不足以回补反T卖出，按模拟口径允许资金为负，请核对资金`);
      cash = cash.minus(D(buy.cash));
      trades.push({
        index, time: p.time, side: "buy", price, quantity: config.quantity, avg,
        cycle: leg.cycle, reason: closeReason,
      });
    }
    cycles.push({
      index: leg.cycle,
      type: leg.type,
      quantity: config.quantity,
      openTime: leg.time,
      openPrice: leg.price,
      closeTime: p.time,
      closePrice: price,
      gross: gross.toFixed(2),
      fees: fees.toFixed(2),
      net: net.toFixed(2),
      closeReason,
    });
    cumulativeNet = cumulativeNet.plus(net);
    peak = Decimal.max(peak, cumulativeNet);
    maxDrawdown = Decimal.max(maxDrawdown, peak.minus(cumulativeNet));
    open = null;
  };

  /** Change of the current bar vs the previous close, in percent.
   *  A day's first bar uses the previous session's close (or config.seed for
   *  the very first session), never an overnight gap inside a cumulative series. */
  const barChangePct = (i: number): Decimal | null => {
    const cur = num(points[i].price, "价格");
    const s = sessionOf[i];
    let prevText: string | undefined;
    if (i > sessionStartList[s]) prevText = points[i - 1].price;
    else if (s > 0) prevText = points[sessionEndList[s - 1]].price;
    else prevText = config.seed?.price;
    if (!prevText) return null;
    const prev = num(prevText, "价格");
    if (prev.lte(0)) return null;
    return cur.minus(prev).div(prev).mul(100);
  };

  /** This bar's traded volume (increment of the day's cumulative series), in lots. */
  const barVolume = (i: number): Decimal | null => {
    if (!points[i].volume) return null;
    const cum = num(points[i].volume!, "成交量");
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

  /** All enabled rules must match; returns the human-readable reasons on a hit. */
  const entrySignal = (
    type: "forward" | "reverse",
    i: number,
    price: Decimal,
    avg: Decimal,
  ): string[] | null => {
    const reasons: string[] = [];
    const change = barChangePct(i);
    const times = barVolumeTimes(i);
    if (rules.change) {
      if (!change) return null;
      const move = type === "forward" ? change.neg() : change;
      if (move.lt(num(rules.changeThreshold, "单根涨跌幅阈值"))) return null;
      reasons.push(`${type === "forward" ? "跌幅" : "涨幅"}${change.toFixed(2)}%`);
    }
    if (rules.volume) {
      if (!times) return null;
      if (times.lt(num(rules.volumeMultiple, "成交量倍数"))) return null;
      reasons.push(`量${times.toFixed(2)}倍`);
    }
    if (rules.deviation) {
      const lower = avg.mul(D(1).minus(dev));
      const upper = avg.mul(D(1).plus(dev));
      if (type === "forward" ? price.gt(lower) : price.lt(upper)) return null;
      reasons.push(type === "forward" ? "低于均价线" : "高于均价线");
    }
    // Volume alone has no direction; fall back to the bar's own price direction.
    if (!rules.change && !rules.deviation && rules.volume) {
      if (!change) return null;
      if (type === "forward" ? change.gte(0) : change.lte(0)) return null;
      reasons.push(type === "forward" ? "当根下跌" : "当根上涨");
    }
    return reasons;
  };

  const live = config.forceCloseAtEnd === false;
  const multiSession = sessionEndList.length > 1;
  const closeAtDayEnd = multiSession ? "当日收盘平仓" : "收盘平仓";
  const diagnostics: BarDiagnostic[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const price = D(p.price);
    const avg = D(avgLine[i]);
    const avgText = avgLine[i];
    // T+1: shares bought yesterday become sellable again at the next day's open.
    if (i === sessionStartList[sessionOf[i]]) available = tradable;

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
    if (rules.change) {
      const need = num(rules.changeThreshold, "单根涨跌幅阈值");
      const pass = change !== null && change.abs().gte(need);
      detailParts.push(`涨跌幅 ${change ? `${change.abs().toFixed(2)}%` : "无"}/${need}% ${pass ? "✓" : "✗"}`);
    }
    if (rules.volume) {
      const need = num(rules.volumeMultiple, "成交量倍数");
      const pass = times !== null && times.gte(need);
      detailParts.push(`量倍数 ${times ? times.toFixed(2) : "无"}/${need} ${pass ? "✓" : "✗"}`);
    }
    if (rules.deviation)
      detailParts.push(`均价线偏离 ${deviationPct.toFixed(2)}%/${dev}%`);
    if (!detailParts.length) detailParts.push("未启用规则");
    let action = "";
    let closed: string | null = null;
    let blocked: string | null = null;

    if (open) {
      const held = i - open.index;
      // Gate on per-share percent move, not absolute yuan: gross ≈ move% ×
      // price × quantity, so a larger T quantity produces a larger profit.
      const openPrice = D(open.price);
      const movePct =
        open.type === "forward"
          ? price.minus(openPrice).div(openPrice).mul(100)
          : openPrice.minus(price).div(openPrice).mul(100);
      const thresholdHit = movePct.gte(minMove);

      const timeStop = config.maxHoldBars > 0 && held >= config.maxHoldBars;
      const atEnd = isSessionEnd[i] && !live;
      if (thresholdHit || timeStop || atEnd) {
        const reason =
          atEnd && !thresholdHit && !timeStop
            ? closeAtDayEnd
            : timeStop && !thresholdHit
              ? "时间止损"
              : "达到涨跌幅度";
        closeLeg(p, i, avgText, reason);
        closed = reason;
      }
    }

    const canOpen =
      !open &&
      (live || !isSessionEnd[i]) &&
      (config.maxCycles === 0 || cycleNo < config.maxCycles) &&
      available.gte(qty);
    const forwardReasons =
      canOpen && (config.direction === "both" || config.direction === "forward")
        ? entrySignal("forward", i, price, avg)
        : null;
    const reverseReasons =
      canOpen && (config.direction === "both" || config.direction === "reverse")
        ? entrySignal("reverse", i, price, avg)
        : null;

    if (forwardReasons) {
      const buy = calculateFee({
        asset: config.asset, side: "buy", price: p.price, quantity: config.quantity, fees: config.fees,
      });
      if (cash.gte(D(buy.cash))) {
        cash = cash.minus(D(buy.cash));
        cycleNo++;
        open = { type: "forward", price: p.price, time: p.time, index: i, cycle: cycleNo };
        action = "正T买入";
        trades.push({
          index: i, time: p.time, side: "buy", price: p.price, quantity: config.quantity,
          avg: avgText, cycle: cycleNo,
          reason: `${forwardReasons.join("·")}·正T买入`,
        });
      } else if (config.direction !== "reverse") {
        notes.push(`${p.time} 现金不足，正T买入信号未执行`);
      }
    } else if (reverseReasons) {
      const sell = calculateFee({
        asset: config.asset, side: "sell", price: p.price, quantity: config.quantity, fees: config.fees,
      });
      cash = cash.plus(D(sell.cash));
      available = available.minus(qty);
      cycleNo++;
      open = { type: "reverse", price: p.price, time: p.time, index: i, cycle: cycleNo };
      action = "反T卖出";
      trades.push({
        index: i, time: p.time, side: "sell", price: p.price, quantity: config.quantity,
        avg: avgText, cycle: cycleNo,
        reason: `${reverseReasons.join("·")}·反T卖出`,
      });
    }

    if (!action) {
      blocked = open
        ? "已有未平仓腿"
        : !live && isSessionEnd[i]
          ? "当日末根禁止开仓"
          : config.maxCycles !== 0 && cycleNo >= config.maxCycles
            ? "已达最多次数"
            : available.lt(qty)
              ? "可做T数量不足（T+1）"
              : !forwardReasons && !reverseReasons
                ? "规则未同时满足"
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
      action,
      closed,
      blocked,
    });

    let openLegValue = D(0);
    if (open) {
      const l = open;
      openLegValue =
        l.type === "forward"
          ? price.minus(D(l.price)).mul(qty)
          : D(l.price).minus(price).mul(qty);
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

  if (multiSession)
    notes.push(
      `多日日内回测：共 ${sessionEndList.length} 个交易日，每日末根K线按收盘价强制平掉未平仓腿，隔夜不持仓；做T池次日按 T+1 恢复。`,
    );
  if (open && !live) {
    notes.push("价格序列结束时仍有未平仓腿；已在最后一根价格按收盘口径强制平仓");
  } else if (open) {
    notes.push("当前仍有未平仓腿，实时模拟继续等待下一次报价平仓");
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
