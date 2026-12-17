import { describe, expect, it } from "vitest";
import { isDomesticTradingSession } from "./model";

const sh = (y: number, m: number, d: number, h: number, min: number) =>
  new Date(Date.UTC(y, m - 1, d, h - 8, min));

describe("isDomesticTradingSession", () => {
  it("工作日连续竞价时段内为交易时间", () => {
    expect(isDomesticTradingSession(sh(2026, 12, 17, 9, 30))).toBe(true);
    expect(isDomesticTradingSession(sh(2026, 12, 17, 11, 30))).toBe(true);
    expect(isDomesticTradingSession(sh(2026, 12, 17, 13, 0))).toBe(true);
    expect(isDomesticTradingSession(sh(2026, 12, 17, 15, 0))).toBe(true);
  });

  it("午间、盘前盘后和周末非交易时间", () => {
    expect(isDomesticTradingSession(sh(2026, 12, 17, 11, 31))).toBe(false);
    expect(isDomesticTradingSession(sh(2026, 12, 17, 12, 0))).toBe(false);
    expect(isDomesticTradingSession(sh(2026, 12, 17, 9, 29))).toBe(false);
    expect(isDomesticTradingSession(sh(2026, 12, 17, 15, 1))).toBe(false);
    expect(isDomesticTradingSession(sh(2026, 12, 19, 10, 0))).toBe(false);
  });
});