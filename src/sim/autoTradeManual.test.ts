import { describe, expect, it } from "vitest";
import { defaults } from "../core/calculator";
import {
  closeManualTrade,
  manualTradeMatchesMode,
  manualTradeToCycle,
  type ManualTrade,
} from "./autoTradeManual";

const sample = (): ManualTrade => ({
  id: "t1",
  securityId: "sh600519",
  securityName: "贵州茅台",
  direction: "forward",
  openTime: "12/17 10:00",
  openPrice: "10",
  quantity: "100",
  note: "",
});

describe("autoTradeManual", () => {
  it("无 originMode 的手动单默认归实时模式，回测视图不展示", () => {
    const trade = sample();
    expect(manualTradeMatchesMode(trade, "live")).toBe(true);
    expect(manualTradeMatchesMode(trade, "backtest")).toBe(false);
    trade.originMode = "backtest";
    expect(manualTradeMatchesMode(trade, "backtest")).toBe(true);
  });

  it("手动平仓后记入配对周期，开仓与平仓原因固定", () => {
    const closed = closeManualTrade(sample(), "10.2", "stock", defaults.stock);
    expect(closed?.closeReason).toBe("手动平仓");
    const cycle = manualTradeToCycle(closed!, 1, "stock", defaults.stock);
    expect(cycle?.openReason).toBe("手动开仓");
    expect(cycle?.closeReason).toBe("手动平仓");
    expect(cycle?.closePrice).toBe("10.2");
  });
});