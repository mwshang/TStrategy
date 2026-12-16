import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import AutoTradeLab from "./AutoTradeLab.vue";
import { newAccount } from "./sim/ledger";
import { defaults } from "./core/calculator";
import type { Account } from "./sim/model";
import {
  autoTradeDefaults,
  periodParamsFrom,
  encodeRuleGroups,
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

  it("点击「交易基础设置」展开与收起周期、仓位、方向等基础项（浮度已移入平仓规则）", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const basicsBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("交易基础设置"))!;
    expect(basicsBtn.text()).toContain("5分钟 · 双向 · 每次T 500 股");
    await basicsBtn.trigger("click");
    expect(hidden(".lab-basics")).toBe(false);
    const labels = wrapper.findAll(".lab-basics .lab-field").map((f) => f.text());
    expect(labels.some((t) => t.includes("K线周期"))).toBe(true);
    expect(labels.some((t) => t.includes("底仓数量"))).toBe(true);
    expect(labels.some((t) => t.includes("做T方向"))).toBe(true);
    expect(labels.some((t) => t.includes("单股涨跌浮度"))).toBe(false);
    expect(wrapper.find(".lab-basics").text()).not.toContain("单股涨跌浮度");
    expect(labels.some((t) => t.includes("最多次数"))).toBe(true);
    expect(labels.some((t) => t.includes("时间止损"))).toBe(true);
    // 浮度改由平仓规则组内的「达到涨跌幅度」规则配置
    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    expect(wrapper.find(".lab-exit-rules").text()).toContain("达到涨跌幅度");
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
  it("开仓时间作为组内独立规则可添加多个时间段，切换证券后保留", async () => {
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.ruleGroups = encodeRuleGroups([
      { logic: "and", rules: [{ kind: "time", windows: "09:38~-" }] },
    ]);
    saveScopeParams("sh600519", "5", saved);

    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(true), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");

    expect(wrapper.findAll(".lab-rule-row")).toHaveLength(1);
    expect(wrapper.findAll(".lab-rule-row .lab-window-row")).toHaveLength(1);
    expect(rulesBtn.text()).toContain("开仓时间 09:38–15:00");

    await wrapper.find(".lab-rule-row .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-rule-row .lab-window-row")).toHaveLength(2);

    await securitySelect().setValue("sh600975");
    await flushPromises();
    expect(wrapper.findAll(".lab-rule-row .lab-window-row")).toHaveLength(0);
    await securitySelect().setValue("sh600519");
    await flushPromises();
    expect(wrapper.findAll(".lab-rule-row .lab-window-row")).toHaveLength(2);
  });

  it("来回切换证券后平仓规则组可反复增删并保留各自配置", async () => {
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
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(2);

    // 默认组里加一条规则并改成盈利回落，摘要应同步
    await wrapper.find(".lab-exit-group .lab-group-body > .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(3);
    await wrapper.findAll(".lab-exit-rule-head select")[2].setValue("stagnation");
    expect(exitBtn.text()).toContain("盈利回落");

    // 删除后摘要移除所述规则
    await wrapper.findAll(".lab-exit-rule-row")[2].find(".lab-rule-remove").trigger("click");
    expect(exitBtn.text()).not.toContain("盈利回落");
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(2);

    // 切换证券再回来，规则组仍按作用域保存
    await sel.setValue("sh600519");
    await flushPromises();
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(2);
    await sel.setValue("sh600975");
    await flushPromises();
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(2);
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

  it("开仓时间规则进入生效参数与诊断表", async () => {
    localStorage.clear();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"));
    await rulesBtn!.trigger("click");
    const kindSelect = wrapper.find(".lab-rule-row select");
    await kindSelect.setValue("time");
    expect(wrapper.text()).toContain("开仓时间 09:38–15:00");

    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"));
    await sourceSelect!.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-signal-params").text()).toContain("开仓时间 09:38–15:00");
    expect(wrapper.find(".lab-signal-table").text()).toContain("时间09:38–15:00");
  });

  it("开仓/平仓时间规则均可添加多个时间段，平仓规则组进入生效参数", async () => {
    localStorage.clear();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    await wrapper.find(".lab-rule-row select").setValue("time");
    expect(wrapper.findAll(".lab-rule-row .lab-window-row")).toHaveLength(1);
    await wrapper.find(".lab-rule-row .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-rule-row .lab-window-row")).toHaveLength(2);

    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    // 默认平仓规则组：达到涨跌幅度 + 逆向止损
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(2);
    await wrapper.find(".lab-exit-group .lab-group-body > .lab-add-row").trigger("click");
    await wrapper.findAll(".lab-exit-rule-head select")[2].setValue("exitTime");
    expect(wrapper.findAll(".lab-exit-rules .lab-window-row")).toHaveLength(1);
    await wrapper.find(".lab-exit-rules .lab-rule-windows .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-exit-rules .lab-window-row")).toHaveLength(2);
    await wrapper.find(".lab-exit-group .lab-group-body > .lab-add-row").trigger("click");
    await wrapper.findAll(".lab-exit-rule-head select")[3].setValue("stagnation");
    expect(exitBtn.text()).toContain("盈利回落");

    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"))!;
    await sourceSelect.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    const params = wrapper.find(".lab-signal-params").text();
    expect(params).toContain("平仓规则组[");
    expect(params).toContain("盈利回落");
  });

  it("组内且/或、平仓逆向止损与尾盘禁开均可配置并进入生效参数", async () => {
    localStorage.clear();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const logicSelect = wrapper.find(".lab-rule-group select");
    expect((logicSelect.element as HTMLSelectElement).value).toBe("and");
    await logicSelect.setValue("or");
    expect(wrapper.text()).toContain("组1[涨跌 1.2或量倍数 2]");

    const lateCheck = wrapper
      .findAll(".lab-rules .lab-check")
      .find((l) => l.text().includes("尾盘禁开"))!;
    expect((lateCheck.find("input").element as HTMLInputElement).checked).toBe(true);
    await lateCheck.trigger("click");
    expect((lateCheck.find("input").element as HTMLInputElement).checked).toBe(false);

    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    const exitLogic = wrapper.find(".lab-exit-group .lab-group-row select");
    expect((exitLogic.element as HTMLSelectElement).value).toBe("or");
    expect(exitBtn.text()).toContain("达到逆向止损 1%");
    // 删掉默认的逆向止损规则，摘要与生效参数都不再出现
    await wrapper.findAll(".lab-exit-rule-row")[1].find(".lab-rule-remove").trigger("click");
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(1);
    expect(exitBtn.text()).not.toContain("逆向止损");

    const sourceSelect = wrapper
      .findAll("select")
      .find((s) => s.findAll("option").some((o) => o.attributes("value") === "demo"))!;
    await sourceSelect.setValue("demo");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    const params = wrapper.find(".lab-signal-params").text();
    expect(params).toContain("组1[涨跌 1.2或量倍数 2]");
    expect(params).toContain("平仓规则组[");
    expect(params).not.toContain("达到逆向止损");
  });

  it("规则行独立设置参数，切换证券后仍保留各自的组合", async () => {
    localStorage.clear();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(true), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");

    // 默认规则组包含单根涨跌幅与成交量两条规则。
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(1);
    expect(wrapper.findAll(".lab-rule-row")).toHaveLength(2);
    expect(wrapper.text()).toContain("涨跌 1.2");
    expect(wrapper.text()).toContain("量倍数 2");

    const firstParams = wrapper.findAll(".lab-rule-param input");
    await firstParams[0].setValue("1.8");
    await firstParams[1].setValue("3");
    expect(rulesBtn.text()).toContain("涨跌 1.8");
    expect(rulesBtn.text()).toContain("量倍数 3");

    await wrapper.find(".lab-group-title button").trigger("click");
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(2);
    const second = wrapper.findAll(".lab-rule-group")[1];
    await second.find("select").setValue("or");
    await second.find(".lab-rule-row select").setValue("deviation");
    await second.find(".lab-rule-param input").setValue("0.8");
    expect(wrapper.text()).toContain("均价线偏离 0.8");

    await securitySelect().setValue("sh600975");
    await flushPromises();
    expect(wrapper.findAll(".lab-rule-row")).toHaveLength(2);
    await securitySelect().setValue("sh600519");
    await flushPromises();
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(2);
    expect(wrapper.text()).toContain("均价线偏离 0.8");

    await wrapper.findAll(".lab-rule-group")[1].findAll(".lab-rule-row button")[0].trigger("click");
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(2);
    expect(wrapper.findAll(".lab-rule-group")[1].findAll(".lab-rule-row")).toHaveLength(1);
  });
});

describe("连续涨跌规则界面", () => {
  it("可选择连续涨跌规则并设置幅度与连续根数，且按作用域持久化", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const row = wrapper.find(".lab-rule-row");
    await row.find("select").setValue("streak");
    const params = wrapper.findAll(".lab-rule-row .lab-rule-param");
    // 默认规则组还有第二条「成交量放大倍数」规则
    expect(params.map((p) => p.find("span").text())).toEqual(["幅度 %", "连续根数", "倍数"]);
    expect((params[0].find("input").element as HTMLInputElement).value).toBe("5");
    expect((params[1].find("input").element as HTMLInputElement).value).toBe("3");
    expect(wrapper.find(".lab-rule-row").text()).toContain("连涨触发反T");

    await params[1].find("input").setValue("4");
    await flushPromises();
    expect(rulesBtn.text()).toContain("连续涨跌 5%/4根");
    const saved = JSON.parse(localStorage.getItem("t-calculator.autotrade.v1") ?? "{}");
    expect(saved.ruleGroups).toContain('"bars":4');
  });
});

describe("规则组命名、收缩与连续涨跌周期", () => {
  it("默认组名为子规则名组合，可重命名、可收缩，连续涨跌可指定K线周期", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const group = wrapper.find(".lab-rule-group");
    const nameInput = group.find(".lab-group-name");
    expect((nameInput.element as HTMLInputElement).value).toBe("涨跌1.2且量倍数2");
    await nameInput.setValue("早盘信号");
    expect(rulesBtn.text()).toContain("组1「早盘信号」");

    await group.find(".lab-group-toggle").trigger("click");
    expect(hidden(".lab-group-body")).toBe(true);
    await group.find(".lab-group-toggle").trigger("click");
    expect(hidden(".lab-group-body")).toBe(false);

    await wrapper.find(".lab-rule-row select").setValue("streak");
    const periodSelect = wrapper.find(".lab-rule-period");
    expect(periodSelect.exists()).toBe(true);
    expect((periodSelect.element as HTMLSelectElement).value).toBe("5");
    await periodSelect.setValue("15");
    await flushPromises();
    expect(rulesBtn.text()).toContain("连续涨跌 5%/3根·15分钟");
    const saved = JSON.parse(localStorage.getItem("t-calculator.autotrade.v1") ?? "{}");
    expect(saved.ruleGroups).toContain('"name":"早盘信号"');
    expect(saved.ruleGroups).toContain('"period":"15"');
  });
});
