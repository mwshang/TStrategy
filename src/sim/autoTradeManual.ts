import Decimal from "decimal.js";
import { calculateRoundTrip, type Asset, type FeeProfile } from "../core/calculator";
import { estimatePlan } from "./planner";
import type { SimCycle } from "./autoT";

export type ManualDirection = "forward" | "reverse";
/** 手动单创建于「历史回测」还是「实时模式」，避免试试盘污染回测配对明细。 */
export type ManualTradeOrigin = "backtest" | "live";

export interface ManualTrade {
  id: string;
  securityId: string;
  securityName: string;
  /** 缺省视为 live（旧数据在回测视图下不展示）。 */
  originMode?: ManualTradeOrigin;
  direction: ManualDirection;
  openTime: string;
  openPrice: string;
  quantity: string;
  note: string;
  customStopPrice?: string;
  customTakeProfitPrice?: string;
  closeTime?: string;
  closePrice?: string;
  closeReason?: string;
  net?: string;
}

export const MANUAL_TRADES_KEY = "t-calculator.autotrade.trades.v1";
export const MANUAL_HOLD_DAYS_KEY = "t-calculator.autotrade.hold-days.v1";

export function loadManualTrades(): ManualTrade[] {
  try {
    const raw = JSON.parse(localStorage.getItem(MANUAL_TRADES_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((t) => t && typeof t === "object" && typeof t.id === "string")
      .slice(0, 50)
      .map((t) => {
        const row = t as Record<string, unknown>;
        return {
          id: String(row.id),
          securityId: String(row.securityId ?? ""),
          securityName: String(row.securityName ?? ""),
          ...(row.originMode === "backtest" || row.originMode === "live"
            ? { originMode: row.originMode as ManualTradeOrigin }
            : {}),
          direction: row.direction === "reverse" ? "reverse" : "forward",
          openTime: String(row.openTime ?? ""),
          openPrice: String(row.openPrice ?? "0"),
          quantity: String(row.quantity ?? "100"),
          note: String(row.note ?? ""),
          ...(typeof row.customStopPrice === "string" && row.customStopPrice
            ? { customStopPrice: row.customStopPrice }
            : {}),
          ...(typeof row.customTakeProfitPrice === "string" && row.customTakeProfitPrice
            ? { customTakeProfitPrice: row.customTakeProfitPrice }
            : {}),
          ...(row.closeTime ? { closeTime: String(row.closeTime) } : {}),
          ...(row.closePrice ? { closePrice: String(row.closePrice) } : {}),
          ...(row.closeReason ? { closeReason: String(row.closeReason) } : {}),
          ...(row.net !== undefined ? { net: String(row.net) } : {}),
        } as ManualTrade;
      });
  } catch {
    return [];
  }
}

export const DELETED_PAIRS_KEY = "t-calculator.autotrade.deleted-pairs.v1";

export function deletedPairScope(securityId: string, period: string, mode: "backtest" | "live"): string {
  return `${securityId}|${period}|${mode}`;
}

export function loadDeletedPairKeys(scope: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(DELETED_PAIRS_KEY) ?? "{}") as Record<string, unknown>;
    const list = raw?.[scope];
    if (!Array.isArray(list)) return [];
    return list.filter((item): item is string => typeof item === "string" && item.length > 0).slice(-500);
  } catch {
    return [];
  }
}

export function saveDeletedPairKeys(scope: string, keys: string[]): void {
  try {
    const raw = JSON.parse(localStorage.getItem(DELETED_PAIRS_KEY) ?? "{}") as Record<string, unknown>;
    const next = raw && typeof raw === "object" ? { ...raw } : {};
    if (keys.length) next[scope] = keys.slice(-500);
    else delete next[scope];
    localStorage.setItem(DELETED_PAIRS_KEY, JSON.stringify(next));
  } catch {
    /* 本地存储不可用时静默跳过 */
  }
}

export function saveManualTrades(trades: ManualTrade[]): void {
  try {
    localStorage.setItem(MANUAL_TRADES_KEY, JSON.stringify(trades));
  } catch {
    /* 本地存储不可用时静默跳过 */
  }
}

export function loadManualHoldDays(): number {
  const n = Number(localStorage.getItem(MANUAL_HOLD_DAYS_KEY));
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : 5;
}

export function saveManualHoldDays(days: number): void {
  try {
    localStorage.setItem(MANUAL_HOLD_DAYS_KEY, String(days));
  } catch {
    /* 本地存储不可用时静默跳过 */
  }
}

export function manualTradeOrigin(trade: ManualTrade): ManualTradeOrigin {
  return trade.originMode === "backtest" ? "backtest" : "live";
}

export function manualTradeMatchesMode(
  trade: ManualTrade,
  mode: ManualTradeOrigin,
): boolean {
  return manualTradeOrigin(trade) === mode;
}

export function manualNowText(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function manualDaysHeld(trade: ManualTrade, now = new Date()): number {
  const raw = trade.openTime.trim();
  const dated = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(raw);
  if (dated) {
    const opened = Date.UTC(Number(dated[1]), Number(dated[2]) - 1, Number(dated[3])) / 86400000;
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;
    return Math.max(0, today - opened);
  }
  const m = /^(\d{1,2})\/(\d{1,2})/.exec(raw);
  if (!m) return 0;
  const opened = Date.UTC(2000, Number(m[1]) - 1, Number(m[2])) / 86400000;
  const today = Date.UTC(2000, now.getMonth(), now.getDate()) / 86400000;
  let diff = today - opened;
  if (diff < -180) diff += 365;
  else if (diff > 180) diff -= 365;
  return Math.max(0, diff);
}

function positive(value: string): boolean {
  try {
    return new Decimal(value).gt(0);
  } catch {
    return false;
  }
}

export function manualTradeNet(
  trade: ManualTrade,
  closePrice: string,
  asset: Asset,
  fees: FeeProfile,
): string | null {
  if (!positive(closePrice) || !positive(trade.openPrice)) return null;
  try {
    if (trade.direction === "forward") {
      return calculateRoundTrip({
        asset,
        buyPrice: trade.openPrice,
        sellPrice: closePrice,
        quantity: trade.quantity,
        fees,
      }).net;
    }
    return estimatePlan({
      asset,
      buyPrice: closePrice,
      sellPrice: trade.openPrice,
      buyQty: trade.quantity,
      sellQty: trade.quantity,
      fees,
    }).exactProfit;
  } catch {
    return null;
  }
}

export function manualFloating(
  trade: ManualTrade,
  markPrice: string,
  asset: Asset,
  fees: FeeProfile | null,
): string {
  if (!fees || !markPrice) return "0.00";
  return manualTradeNet(trade, markPrice, asset, fees) ?? "0.00";
}

export function closeManualTrade(
  trade: ManualTrade,
  closePrice: string,
  asset: Asset,
  fees: FeeProfile,
): ManualTrade | null {
  if (!positive(closePrice)) return null;
  const net = manualTradeNet(trade, closePrice, asset, fees);
  return {
    ...trade,
    closeTime: manualNowText(),
    closePrice,
    closeReason: "手动平仓",
    net: net ?? "0",
  };
}

export function manualTradeToCycle(
  trade: ManualTrade,
  index: number,
  asset: Asset,
  fees: FeeProfile,
): SimCycle | null {
  if (!trade.closeTime || !trade.closePrice) return null;
  try {
    if (trade.direction === "forward") {
      const trip = calculateRoundTrip({
        asset,
        buyPrice: trade.openPrice,
        sellPrice: trade.closePrice,
        quantity: trade.quantity,
        fees,
      });
      return {
        index,
        type: "forward",
        quantity: trade.quantity,
        openTime: trade.openTime,
        openPrice: trade.openPrice,
        closeTime: trade.closeTime,
        closePrice: trade.closePrice,
        gross: trip.gross,
        fees: trip.totalFees,
        net: trip.net,
        openReason: "手动开仓",
        closeReason: trade.closeReason ?? "手动平仓",
      };
    }
    const plan = estimatePlan({
      asset,
      buyPrice: trade.closePrice,
      sellPrice: trade.openPrice,
      buyQty: trade.quantity,
      sellQty: trade.quantity,
      fees,
    });
    return {
      index,
      type: "reverse",
      quantity: trade.quantity,
      openTime: trade.openTime,
      openPrice: trade.openPrice,
      closeTime: trade.closeTime,
      closePrice: trade.closePrice,
      gross: plan.gross,
      fees: plan.fees,
      net: plan.exactProfit,
      openReason: "手动开仓",
      closeReason: trade.closeReason ?? "手动平仓",
    };
  } catch {
    return null;
  }
}