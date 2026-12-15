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
const securitySelect = () =>
  wrapper
    .findAll("select")
    .find((s) => s.findAll("option").some((o) => o.attributes("value") === "sh600975"))!;

describe("自动做T参数面板折叠", () => {
  it("默认收起：基础设置、规则与数据源参数均不可见", () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    expect(hidden(".lab-basics")).toBe(true);
    expect(hidden(".lab-rules")).toBe(true);
    expect(hidden(".lab-source-params")).toBe(true);
  });

  it("点击「交易基础设置」展开与收起周期、仓位、方向及平仓阈值", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const basicsBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("交易基础设置"))!;
    expect(basicsBtn.text()).toContain("5分钟 · 双向 · 浮度 1.5%");
    await basicsBtn.trigger("click");
    expect(hidden(".lab-basics")).toBe(false);
    const labels = wrapper.findAll(".lab-basics .lab-field").map((f) => f.text());
    expect(labels.some((t) => t.includes("K线周期"))).toBe(true);
    expect(labels.some((t) => t.includes("底仓数量"))).toBe(true);
    expect(labels.some((t) => t.includes("做T方向"))).toBe(true);
    expect(labels.some((t) => t.includes("单股涨跌浮度"))).toBe(true);
    expect(labels.some((t) => t.includes("最多次数"))).toBe(true);
    expect(labels.some((t) => t.includes("时间止损"))).toBe(true);
    // 这些字段不再出现在平仓规则区之外
    expect(wrapper.findAll(".lab-rules .lab-field").some((f) => f.text().includes("最多次数"))).toBe(false);
    await basicsBtn.trigger("click");
    expect(hidden(".lab-basics")).toBe(true);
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

  it("点击「设置数据源」按钮展开与收起数据源及演示参数区", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const toggles = wrapper.findAll(".lab-collapse-toggle");
    const srcBtn = toggles.find((t) => t.text().includes("设置数据源"))!;
    expect(srcBtn.text()).toContain("真实K线");
    await srcBtn.trigger("click");
    expect(hidden(".lab-source-params")).toBe(false);
    expect(
      wrapper.findAll(".lab-source-params .lab-field").some((f) => f.text().includes("数据来源")),
    ).toBe(true);
    const sourceSelect = wrapper.findAll("select").find((s) =>
      s.findAll("option").some((o) => o.attributes("value") === "demo"),
    )!;
    await sourceSelect.setValue("demo");
    expect(srcBtn.text()).toContain("演示序列");
    await srcBtn.trigger("click");
    expect(hidden(".lab-source-params")).toBe(true);
  });
});

describe("左右区域宽度调整", () => {
  const gridStyle = () => wrapper.find(".lab-grid").attributes("style") ?? "";

  it("提供可拖拽分隔条，支持拖动、键盘微调与双击复位", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const handle = wrapper.find(".lab-resizer");
    expect(handle.attributes("role")).toBe("separator");
    expect(gridStyle()).toContain("--lab-left-width: 320px");

    await handle.trigger("pointerdown", { clientX: 100, pointerId: 1 });
    await handle.trigger("pointermove", { clientX: 180, pointerId: 1 });
    await handle.trigger("pointerup", { pointerId: 1 });
    expect(gridStyle()).toContain("--lab-left-width: 400px");

    await handle.trigger("keydown", { key: "ArrowLeft" });
    expect(gridStyle()).toContain("--lab-left-width: 384px");

    await handle.trigger("dblclick");
    expect(gridStyle()).toContain("--lab-left-width: 320px");
  });
});

describe("按证券 + 周期保存输入的属性", () => {
  const baseInput = () =>
    wrapper
      .findAll(".lab-field")
      .find((f) => f.text().includes("底仓数量"))!
      .find("input");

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

describe("规则勾选状态", () => {
  it("切换证券后点击「开仓时间段」标签文字也能展开可添加的时间段规则", async () => {
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.ruleTime = "1";
    saved.entryWindows = "09:38~-";
    saveScopeParams("sh600519", "5", saved);

    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(true), symbol: "", quotes: {} },
    });
    await securitySelect().setValue("sh600975");
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");

    const label = wrapper
      .findAll(".lab-rules .lab-check")
      .find((l) => l.text().includes("开仓时间段"))!;
    expect((label.find("input").element as HTMLInputElement).checked).toBe(false);
    expect(hidden(".lab-rules .lab-window-rows")).toBe(true);

    // 点击 label 文字：部分 webview 只派发 click、不派发原生 change。
    await label.trigger("click");
    expect((label.find("input").element as HTMLInputElement).checked).toBe(true);
    expect(hidden(".lab-rules .lab-window-rows")).toBe(false);
    expect(wrapper.findAll(".lab-rules .lab-window-row")).toHaveLength(1);
    expect(wrapper.find(".lab-rules .lab-add-row").exists()).toBe(true);
    expect(rulesBtn.text()).toContain("时间段 09:38–15:00");

    await wrapper.find(".lab-rules .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-rules .lab-window-row")).toHaveLength(2);
    await label.trigger("click");
    expect((label.find("input").element as HTMLInputElement).checked).toBe(false);
    expect(hidden(".lab-rules .lab-window-rows")).toBe(true);
  });

  it("来回切换证券后「盈利回落平仓」可反复勾选与取消", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(true), symbol: "", quotes: {} },
    });
    const sel = securitySelect();
    await sel.setValue("sh600975");
    await sel.setValue("sh600519");
    await sel.setValue("sh600975");

    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    const label = wrapper
      .findAll(".lab-exit-rules .lab-check")
      .find((l) => l.text().includes("盈利回落"))!;
    const checked = () => (label.find("input").element as HTMLInputElement).checked;

    expect(checked()).toBe(false);
    await label.trigger("click");
    expect(checked()).toBe(true);
    expect(exitBtn.text()).toContain("盈利回落");
    await label.trigger("click");
    expect(checked()).toBe(false);
    expect(exitBtn.text()).not.toContain("盈利回落");

    // 再次开启后直接点勾选框也能取消，且只切换一次
    await label.trigger("click");
    expect(checked()).toBe(true);
    await label.find("input").trigger("click");
    expect(checked()).toBe(false);
    expect(exitBtn.text()).not.toContain("盈利回落");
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
    expect(headers).toContain("最高/最低");
    expect(headers).toContain("规则判定");
    expect(wrapper.findAll(".lab-signal-table tbody tr").length).toBeGreaterThan(0);
  });

  it("开仓时间段规则可勾选并进入生效参数与诊断表", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"));
    await rulesBtn!.trigger("click");
    const timeCheck = wrapper
      .findAll(".lab-rules .lab-check")
      .find((l) => l.text().includes("开仓时间段"))!;
    expect(timeCheck.find('input[type="checkbox"]').exists()).toBe(true);
    await timeCheck.trigger("click");
    expect(wrapper.text()).toContain("时间段 09:38–15:00");

    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"));
    await sourceSelect!.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-signal-params").text()).toContain("时间段 09:38–15:00");
    expect(wrapper.find(".lab-signal-table").text()).toContain("时段 09:38–15:00");
  });

  it("可添加多个开仓/平仓时间段并启用盈利回落平仓", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"));
    await rulesBtn!.trigger("click");
    const timeCheck = wrapper
      .findAll(".lab-rules .lab-check")
      .find((l) => l.text().includes("开仓时间段"))!;
    await timeCheck.trigger("click");
    expect(wrapper.findAll(".lab-rules .lab-window-row")).toHaveLength(1);
    await wrapper.find(".lab-rules .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-rules .lab-window-row")).toHaveLength(2);

    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"));
    expect(exitBtn).toBeDefined();
    await exitBtn!.trigger("click");
    expect(wrapper.findAll(".lab-exit-rules .lab-window-row")).toHaveLength(0);
    await wrapper.find(".lab-exit-rules .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-exit-rules .lab-window-row")).toHaveLength(1);
    await wrapper.find(".lab-exit-rules .lab-check").trigger("click");

    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"));
    await sourceSelect!.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    const params = wrapper.find(".lab-signal-params").text();
    expect(params).toContain("平仓时间[");
    expect(params).toContain("盈利回落");
  });
});
