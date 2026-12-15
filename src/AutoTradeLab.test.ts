import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import AutoTradeLab from "./AutoTradeLab.vue";
import { newAccount } from "./sim/ledger";
import { defaults } from "./core/calculator";
import type { Account } from "./sim/model";
import {
  autoTradeDefaults,
  periodParamsFrom,
  saveScopeParams,
} from "./sim/autoTradeSettings";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(),
}));

function makeAccount(withSecond = false): Account {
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
      ...(withSecond
        ? [
            {
              id: "sh600975",
              market: "sh",
              code: "600975",
              name: "新五丰",
              asset: "stock",
              category: "domestic",
              settlement: "T+1",
            } as const,
          ]
        : []),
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

describe("按证券 + 周期保存输入的属性", () => {
  const baseInput = () =>
    wrapper
      .findAll(".lab-field")
      .find((f) => f.text().includes("底仓数量"))!
      .find("input");
  const securitySelect = () =>
    wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "sh600975"))!;

  it("切换证券时载入该证券专属参数，改动后再切回仍保留", async () => {
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.baseQuantity = "7777";
    saveScopeParams("sh600975", "5", saved);

    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(true), symbol: "", quotes: {} },
    });
    expect((baseInput().element as HTMLInputElement).value).toBe("1000");

    await securitySelect().setValue("sh600975");
    expect((baseInput().element as HTMLInputElement).value).toBe("7777");

    await baseInput().setValue("8888");
    await securitySelect().setValue("sh600519");
    expect((baseInput().element as HTMLInputElement).value).toBe("1000");
    await securitySelect().setValue("sh600975");
    expect((baseInput().element as HTMLInputElement).value).toBe("8888");
    expect(wrapper.text()).toContain("载入该证券该周期专属参数");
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

  it("回测后显示逐根K线信号诊断与生效参数", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"));
    await sourceSelect!.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();

    expect(wrapper.find(".lab-signals").exists()).toBe(true);
    expect(wrapper.find(".lab-signal-params").text()).toContain("生效参数");
    const headers = wrapper.findAll(".lab-signal-table th").map((th) => th.text());
    expect(headers).toContain("涨跌幅");
    expect(headers).toContain("量倍数");
    expect(headers).toContain("规则判定");
    expect(wrapper.findAll(".lab-signal-table tbody tr").length).toBeGreaterThan(0);
  });
});
