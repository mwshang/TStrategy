import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import AutoTTradeManager from "./AutoTTradeManager.vue";
import { defaults } from "./core/calculator";

const KEY = "t-calculator.autotrade.trades.v1";
let wrapper: ReturnType<typeof mount>;

function mountManager() {
  wrapper = mount(AutoTTradeManager, {
    props: {
      securityId: "sh600519",
      securityName: "贵州茅台",
      asset: "stock" as const,
      fees: defaults.stock,
      price: "10",
      defaultQuantity: "100",
    },
  });
  return wrapper;
}

function daysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} 09:45`;
}

beforeEach(() => localStorage.clear());
afterEach(() => wrapper?.unmount());

describe("做T交易管理", () => {
  it("手动开仓后可查看明细并按现价平仓，记录持久化", async () => {
    const w = mountManager();
    await flushPromises();
    expect((w.find(".tm-form input[inputmode='decimal']").element as HTMLInputElement).value).toBe("10");
    await w.findAll(".tm-form input[inputmode='numeric']")[0].setValue("300");
    await w.find(".tm-primary").trigger("click");
    await flushPromises();
    expect(w.findAll(".tm-item")).toHaveLength(1);
    expect(w.find(".tm-list-heading").text()).toContain("未平仓持仓");
    expect(w.find(".tm-item").text()).toContain("300 股 @ 10");
    expect(w.text()).toContain("已手动开仓");

    await w.find(".tm-item button").trigger("click");
    expect(w.find(".tm-detail").text()).toContain("0 / 5 天");

    await w.find(".tm-close").trigger("click");
    await flushPromises();
    expect(w.findAll(".tm-item")).toHaveLength(0);
    await w.find(".tm-toggle-closed").trigger("click");
    expect(w.findAll(".tm-item.closed")).toHaveLength(1);
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    expect(saved[0].closePrice).toBe("10");
    expect(saved[0].closeReason).toBe("手动平仓");
    expect(Number(saved[0].net)).toBeLessThan(0);
  });

  it("持有超过设定天数时标记已到期，自定义平仓价生效", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([
        {
          id: "seed-1",
          securityId: "sh600519",
          securityName: "贵州茅台",
          direction: "reverse",
          openTime: daysAgo(10),
          openPrice: "10",
          quantity: "100",
          note: "隔夜单",
        },
      ]),
    );
    const w = mountManager();
    await flushPromises();
    expect(w.find(".tm-days-held").classes()).toContain("due");
    expect(w.find(".tm-days-held").text()).toContain("已到期");
    await w.find(".tm-item button").trigger("click");
    await w.find(".tm-detail-close input").setValue("9");
    await w.find(".tm-detail-close button").trigger("click");
    await flushPromises();
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    expect(saved[0].closePrice).toBe("9");
    expect(Number(saved[0].net)).toBeGreaterThan(0);
  });

  it("时间平仓天数可配置并持久化", async () => {
    const w = mountManager();
    await flushPromises();
    await w.find(".tm-days input").setValue("3");
    await flushPromises();
    expect(localStorage.getItem("t-calculator.autotrade.hold-days.v1")).toBe("3");
  });
});
