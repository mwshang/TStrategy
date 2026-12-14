import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import AutoTradeLab from "./AutoTradeLab.vue";
import { newAccount } from "./sim/ledger";
import { defaults } from "./core/calculator";
import type { Account } from "./sim/model";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(),
}));

function makeAccount(): Account {
  return {
    ...newAccount(),
    initialized: true,
    schemaVersion: 3,
    securities: [
      {
        id: "sh600519",
        market: "sh",
        code: "600519",
        name: "贵州茅台",
        asset: "stock",
        category: "domestic",
        settlement: "T+1",
      },
    ],
    profiles: defaults,
    feeConfirmed: { stock: true, etf: true },
  };
}

let wrapper: ReturnType<typeof mount>;
beforeEach(() => localStorage.clear());
afterEach(() => wrapper?.unmount());

const hidden = (sel: string) =>
  (wrapper.find(sel).attributes("style") ?? "").includes("display: none");

describe("自动做T参数面板折叠", () => {
  it("默认收起：规则与数据源参数均不可见", () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    expect(hidden(".lab-rules")).toBe(true);
    expect(hidden(".lab-source-params")).toBe(true);
  });

  it("点击「做T触发规则」按钮展开与收起规则区", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const toggles = wrapper.findAll(".lab-collapse-toggle");
    const rulesBtn = toggles.find((t) => t.text().includes("做T触发规则"));
    expect(rulesBtn).toBeDefined();
    await rulesBtn!.trigger("click");
    expect(hidden(".lab-rules")).toBe(false);
    await rulesBtn!.trigger("click");
    expect(hidden(".lab-rules")).toBe(true);
  });

  it("点击「设置数据源参数」按钮展开与收起演示参数区", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const toggles = wrapper.findAll(".lab-collapse-toggle");
    const srcBtn = toggles.find((t) => t.text().includes("设置数据源参数"));
    expect(srcBtn).toBeDefined();
    await srcBtn!.trigger("click");
    expect(hidden(".lab-source-params")).toBe(false);
    await srcBtn!.trigger("click");
    expect(hidden(".lab-source-params")).toBe(true);
  });
});

describe("回测结果展示", () => {
  it("配对明细显示开仓数量，KPI 显示含浮动的做T累计收益", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"));
    expect(sourceSelect).toBeDefined();
    await sourceSelect!.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();

    const headers = wrapper.findAll(".lab-table-scroll th").map((th) => th.text());
    expect(headers).toContain("开仓数量");
    expect(wrapper.text()).toContain("做T累计收益（含浮动）");
    expect(wrapper.text()).toContain("相对持有超额 = 配对净收益");
    expect(wrapper.find(".lab-error").exists()).toBe(false);
  });
});
