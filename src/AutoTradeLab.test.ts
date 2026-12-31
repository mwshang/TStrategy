import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import AutoTradeLab from "./AutoTradeLab.vue";
import { demoPoints, runAutoT, type AutoTResult } from "./sim/autoT";
import { newAccount } from "./sim/ledger";
import { defaults } from "./core/calculator";
import type { Account } from "./sim/model";
import {
  autoTradeDefaults,
  periodParamsFrom,
  encodeRuleGroups,
  saveScopeParams,
  encodeExitGroups,
  loadScopeParams,
} from "./sim/autoTradeSettings";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(),
}));

const fetchKlineWithSource = vi.fn();
vi.mock("./kline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./kline")>();
  return {
    ...actual,
    fetchKlineWithSource: (...args: unknown[]) => fetchKlineWithSource(...args),
  };
});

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
function defaultKlineFixture() {
  const raw = demoPoints({ count: 240, start: "10.00", seed: 20261214, volatility: "0.004" });
  const points = raw.map((point, index) => ({
    ...point,
    open: point.open ?? (index === 0 ? point.price : raw[index - 1].price),
    high: point.high ?? point.price,
    low: point.low ?? point.price,
    barVolume: point.barVolume ?? point.volume ?? "1000",
  }));
  return {
    points,
    source: "tencent" as const,
    seed: { price: "10.00", volume: "500" },
    window: {
      totalBars: points.length,
      sessions: 1,
      from: points[0].time,
      to: points[points.length - 1].time,
      usedBars: points.length,
      usedFrom: points[0].time,
      usedTo: points[points.length - 1].time,
      usedSessions: 1,
      sessionEnds: [] as number[],
      lastSessionComplete: false,
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  fetchKlineWithSource.mockReset();
  fetchKlineWithSource.mockResolvedValue(defaultKlineFixture());
});
afterEach(() => wrapper?.unmount());

const hidden = (sel: string) =>
  (wrapper.find(sel).attributes("style") ?? "").includes("display: none");
const securitySelect = () =>
  wrapper
    .findAll("select")
    .find((s) => s.findAll("option").some((o) => o.attributes("value") === "sh600975"))!;

describe("T策略参数面板折叠", () => {
  it("默认收起：基础设置、规则与数据源参数均不可见", () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    expect(hidden(".lab-basics")).toBe(true);
    expect(hidden(".lab-global-rules")).toBe(true);
    expect(hidden(".lab-entry-rules")).toBe(true);
    expect(hidden(".lab-source-params")).toBe(true);
    const toggles = wrapper.findAll(".lab-collapse-toggle").map((t) => t.text());
    expect(toggles.findIndex((t) => t.includes("全局规则"))).toBeLessThan(
      toggles.findIndex((t) => t.includes("做T触发规则")),
    );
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
    expect(labels.some((t) => t.includes("开仓冷却K线根数"))).toBe(true);
    expect(wrapper.find(".lab-basics").text()).not.toContain("分批开仓");
    const cooldown = wrapper
      .findAll(".lab-basics .lab-field")
      .find((field) => field.text().includes("开仓冷却K线根数"))!
      .get("input");
    expect((cooldown.element as HTMLInputElement).value).toBe("1");
    expect(
      wrapper
        .findAll(".lab-basics .lab-field")
        .find((field) => field.text().includes("开仓冷却K线根数"))!
        .attributes("title"),
    ).toContain("下一根可以开");
    expect(labels.some((t) => t.includes("时间止损"))).toBe(false);
    expect(wrapper.find(".lab-basics").text()).not.toContain("时间止损");
    // 浮度改由平仓规则组内的「达到涨跌幅度」规则配置
    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    expect(wrapper.find(".lab-exit-rules").text()).toContain("达到涨跌幅度");
    const stopCooldown = wrapper
      .findAll(".lab-exit-rules .lab-rule-param")
      .find((field) => field.text().includes("冷却K线根数"))!;
    expect((stopCooldown.get("input").element as HTMLInputElement).value).toBe("2");
    expect(stopCooldown.attributes("title")).toContain("开仓当根不算进冷却");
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
    expect(hidden(".lab-entry-rules")).toBe(false);
    await rulesBtn!.trigger("click");
    expect(hidden(".lab-entry-rules")).toBe(true);
  });

  it("点击「设置数据源」按钮展开与收起，并只保留一个数据源下拉", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const toggles = wrapper.findAll(".lab-collapse-toggle");
    const srcBtn = toggles.find((t) => t.text().includes("设置数据源"))!;
    expect(srcBtn.text()).toContain("自动回退");
    await srcBtn.trigger("click");
    expect(hidden(".lab-source-params")).toBe(false);
    expect(
      wrapper.findAll(".lab-source-params .lab-field").some((f) => f.text().includes("数据源")),
    ).toBe(true);
    const lengthField = wrapper
      .findAll(".lab-source-params .lab-field")
      .find((field) => field.text().includes("K线长度"))!;
    expect((lengthField.get("input").element as HTMLInputElement).value).toBe("1000");
    expect(wrapper.text()).not.toContain("数据来源");
    expect(wrapper.text()).not.toContain("演示序列");
    expect(wrapper.text()).not.toContain("K线数据源");
    const sourceSelect = wrapper.findAll("select").find((s) =>
      s.findAll("option").some((o) => o.attributes("value") === "eastmoney"),
    )!;
    expect(sourceSelect.findAll("option").some((o) => o.attributes("value") === "auto")).toBe(true);
    await sourceSelect.setValue("eastmoney");
    expect(srcBtn.text()).toContain("东方财富");
    await srcBtn.trigger("click");
    expect(hidden(".lab-source-params")).toBe(true);
  });

  it("实时模式也能看到并切换数据源", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    const srcBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("设置数据源"));
    expect(srcBtn).toBeDefined();
    expect(srcBtn!.text()).toContain("自动回退");
    await srcBtn!.trigger("click");
    expect(hidden(".lab-source-params")).toBe(false);
    const sourceSelect = wrapper.findAll("select").find((s) =>
      s.findAll("option").some((o) => o.attributes("value") === "sina"),
    )!;
    await sourceSelect.setValue("sina");
    expect(srcBtn!.text()).toContain("新浪财经");
  });

  it("可以导出并导入当前策略参数", async () => {
    const createObjectURL = vi.fn(() => "blob:strategy");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      wrapper = mount(AutoTradeLab, {
        props: { account: makeAccount(), symbol: "", quotes: {} },
      });
      await flushPromises();
      const basics = wrapper
        .findAll(".lab-collapse-toggle")
        .find((btn) => btn.text().includes("交易基础设置"))!;
      await basics.trigger("click");
      const quantity = wrapper
        .findAll(".lab-basics .lab-field")
        .find((field) => field.text().includes("每次T数量"))!
        .get("input");
      await quantity.setValue("700");
      const exportBtn = wrapper.findAll("button").find((btn) => btn.text() === "导出策略参数")!;
      await exportBtn.trigger("click");
      await flushPromises();
      expect(createObjectURL).toHaveBeenCalled();
      expect(click).toHaveBeenCalled();
      expect(wrapper.get(".lab-status").text()).toContain("已导出策略参数");

      await quantity.setValue("200");
      const backup = {
        format: "t-calculator-strategy-params",
        version: 1,
        exportedAt: "2026-12-17T00:00:00.000Z",
        backtest: {
          "sh600519|5": { ...periodParamsFrom(autoTradeDefaults()), quantity: "700" },
        },
        live: {},
      };
      const input = wrapper.get("input.lab-file");
      const file = new File([JSON.stringify(backup)], "strategy.json", { type: "application/json" });
      if (typeof file.text !== "function") {
        Object.defineProperty(file, "text", {
          value: async () => JSON.stringify(backup),
        });
      }
      Object.defineProperty(input.element, "files", { configurable: true, value: [file] });
      await input.trigger("change");
      await flushPromises();
      expect(wrapper.find(".lab-error").exists()).toBe(false);
      expect(wrapper.get(".lab-status").text()).toContain("已导入策略参数");
      expect((quantity.element as HTMLInputElement).value).toBe("700");
      expect(loadScopeParams("sh600519", "5")?.quantity).toBe("700");
    } finally {
      click.mockRestore();
    }
  });

  it("实时模式导入回测导出的同证券同周期参数时直接生效并保存到实时存档", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const liveTab = wrapper.findAll("button").find((btn) => btn.text().includes("实时模式"))!;
    await liveTab.trigger("click");
    await flushPromises();
    const basics = wrapper
      .findAll(".lab-collapse-toggle")
      .find((btn) => btn.text().includes("交易基础设置"))!;
    await basics.trigger("click");
    const quantity = wrapper
      .findAll(".lab-basics .lab-field")
      .find((field) => field.text().includes("每次T数量"))!
      .get("input");
    await quantity.setValue("200");

    const backup = {
      format: "t-calculator-strategy-params",
      version: 1,
      exportedAt: "2026-12-18T00:00:00.000Z",
      active: { securityId: "sh600519", period: "5", mode: "backtest" },
      backtest: {
        "sh600519|5": { ...periodParamsFrom(autoTradeDefaults()), quantity: "800" },
      },
      live: {
        "sh600519|5": { ...periodParamsFrom(autoTradeDefaults()), quantity: "200" },
      },
    };
    const input = wrapper.get("input.lab-file");
    const file = new File([JSON.stringify(backup)], "strategy.json", { type: "application/json" });
    if (typeof file.text !== "function") {
      Object.defineProperty(file, "text", {
        value: async () => JSON.stringify(backup),
      });
    }
    Object.defineProperty(input.element, "files", { configurable: true, value: [file] });
    await input.trigger("change");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    expect(wrapper.get(".lab-status").text()).toContain("已用同周期回测参数覆盖当前实时模式");
    expect((quantity.element as HTMLInputElement).value).toBe("800");
    expect(loadScopeParams("sh600519", "5", "live")?.quantity).toBe("800");
  });

  it("导入文件的周期与当前周期不一致时弹窗提示确认，确认后切换周期并覆盖当前参数", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      wrapper = mount(AutoTradeLab, {
        props: { account: makeAccount(), symbol: "", quotes: {} },
      });
      const basics = wrapper
        .findAll(".lab-collapse-toggle")
        .find((btn) => btn.text().includes("交易基础设置"))!;
      await basics.trigger("click");
      const quantity = wrapper
        .findAll(".lab-basics .lab-field")
        .find((field) => field.text().includes("每次T数量"))!
        .get("input");
      const backup = {
        format: "t-calculator-strategy-params",
        version: 1,
        exportedAt: "2026-12-18T00:00:00.000Z",
        active: { securityId: "sh600519", period: "15", mode: "backtest" },
        periods: { backtest: "15", live: "5" },
        backtest: {
          "sh600519|15": { ...periodParamsFrom(autoTradeDefaults()), quantity: "900" },
        },
        live: {},
      };
      const input = wrapper.get("input.lab-file");
      const file = new File([JSON.stringify(backup)], "strategy.json", { type: "application/json" });
      if (typeof file.text !== "function") {
        Object.defineProperty(file, "text", { value: async () => JSON.stringify(backup) });
      }
      Object.defineProperty(input.element, "files", { configurable: true, value: [file] });
      await input.trigger("change");
      await flushPromises();
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy.mock.calls[0][0]).toContain("15分钟");
      expect(confirmSpy.mock.calls[0][0]).toContain("5分钟");
      expect(wrapper.get(".lab-status").text()).toContain("已切换为「15分钟」并覆盖当前参数");
      expect((quantity.element as HTMLInputElement).value).toBe("900");
    } finally {
      confirmSpy.mockRestore();
    }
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

  it("开仓结束时间写成 9:48 时按 09:48 识别，实时模式不再报 HH:MM 错误", async () => {
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.ruleGroups = encodeRuleGroups([
      {
        logic: "and",
        rules: [
          { kind: "change", threshold: "1.7" },
          { kind: "time", windows: "09:38~9:48;13:04~13:20" },
        ],
      },
    ]);
    saveScopeParams("sh600519", "5", saved);
    fetchKlineWithSource.mockResolvedValue(
      klineFixture([{ time: "2026/12/30 11:30", price: "4.22", high: "4.23", low: "4.21" }]),
    );
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await flushPromises();
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await flushPromises();
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((btn) => btn.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const ends = wrapper.findAll(".lab-rule-row .lab-window-row input:nth-child(3)").map((input) =>
      (input.element as HTMLInputElement).value,
    );
    expect(ends).toEqual(["09:48", "13:20"]);
    expect(wrapper.text()).not.toContain("须为 HH:MM 格式");
    expect(wrapper.find(".lab-error").exists()).toBe(false);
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
    await wrapper.find(".lab-exit-group .lab-subrules-box > .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(3);
    await wrapper.findAll(".lab-exit-rule-row .lab-rule-kind")[2].setValue("stagnation");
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
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();

    const headers = wrapper.findAll(".lab-table-scroll th").map((th) => th.text());
    expect(headers).toContain("开仓数量");
    const tradeHeaders = wrapper
      .findAll(".lab-trades .lab-table-scroll th")
      .map((th) => th.text());
    expect(tradeHeaders).toContain("平仓时间");
    expect(tradeHeaders).toContain("开仓原因");
    expect(wrapper.find(".lab-signals").exists()).toBe(false);
    expect(wrapper.find(".lab-chart").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("价格、均价线与累计收益");
    expect(wrapper.text()).not.toContain("K线信号诊断");
    expect(wrapper.text()).toContain("做T累计收益（含浮动）");
    expect(wrapper.text()).toContain("相对持有超额 = 配对净收益");
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    expect(wrapper.find("button.lab-tune").text()).toBe("组合调优");
  });

  it("调优只出现在历史回测，实时模式不显示", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    expect(wrapper.find("button.lab-tune").exists()).toBe(true);
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await flushPromises();
    expect(wrapper.find("button.lab-tune").exists()).toBe(false);
  });

  it("配对明细的平仓时间列显示实际平仓时刻", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const engineResult = runAutoT(
      {
        asset: "stock",
        fees: defaults.stock,
        quantity: "100",
        baseQuantity: "1000",
        cash: "50000",
        deviation: "0.5",
        movePercent: "2",
        direction: "forward",
        maxCycles: 0,
        maxHoldBars: 0,
      },
      [
        { time: "T0", price: "10" },
        { time: "T1", price: "9.8" },
        { time: "T2", price: "10.2" },
      ],
    );
    expect(engineResult.cycles).toHaveLength(1);
    (wrapper.vm as unknown as { result: AutoTResult | null }).result = engineResult;
    await nextTick();

    const row = wrapper.find(".lab-trades tbody tr");
    expect(row.exists()).toBe(true);
    const cells = row.findAll("td").map((td) => td.text());
    expect(cells[3]).toBe("T1");
    expect(cells[5]).toBe("5分钟（主周期）");
    expect(cells[6]).toBe("T2");
    expect(cells[7]).toBe("10.2");
  });

  it("配对明细可删除错误配对，并在再次回测后保持删除", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const engineResult = runAutoT(
      {
        asset: "stock",
        fees: defaults.stock,
        quantity: "100",
        baseQuantity: "1000",
        cash: "50000",
        deviation: "0.5",
        movePercent: "2",
        direction: "forward",
        maxCycles: 0,
        maxHoldBars: 0,
      },
      [
        { time: "T0", price: "10" },
        { time: "T1", price: "9.8" },
        { time: "T2", price: "10.2" },
        { time: "T3", price: "10" },
        { time: "T4", price: "9.8" },
        { time: "T5", price: "10.2" },
      ],
    );
    expect(engineResult.cycles.length).toBeGreaterThan(1);
    (wrapper.vm as unknown as { result: AutoTResult | null }).result = engineResult;
    await nextTick();
    const before = wrapper.findAll(".lab-trades tbody tr").length;
    expect(wrapper.get(".lab-trades").text()).toContain("删除");
    await wrapper.get(".lab-trades .lab-pair-delete").trigger("click");
    await nextTick();
    expect(confirm).not.toHaveBeenCalled();
    expect(wrapper.get(".lab-confirm-box").text()).toContain("删除配对明细");
    await wrapper.get(".lab-confirm-actions button").trigger("click");
    expect(wrapper.findAll(".lab-trades tbody tr")).toHaveLength(before);
    await wrapper.get(".lab-trades .lab-pair-delete").trigger("click");
    await wrapper.get(".lab-confirm-actions button.primary").trigger("click");
    await nextTick();
    expect(wrapper.find(".lab-confirm-box").exists()).toBe(false);
    expect(wrapper.findAll(".lab-trades tbody tr")).toHaveLength(before - 1);
    const keptOpen = engineResult.cycles[1].openTime;
    expect(wrapper.get(".lab-trades").text()).toContain(keptOpen);

    wrapper.unmount();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    (wrapper.vm as unknown as { result: AutoTResult | null }).result = engineResult;
    await nextTick();
    expect(wrapper.findAll(".lab-trades tbody tr")).toHaveLength(before - 1);
    confirm.mockRestore();
  });

  it("配对明细的开仓时间和平仓时间显示年份", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const engineResult = runAutoT(
      {
        asset: "stock",
        fees: defaults.stock,
        quantity: "100",
        baseQuantity: "1000",
        cash: "50000",
        deviation: "0.5",
        movePercent: "2",
        direction: "forward",
        maxCycles: 0,
        maxHoldBars: 0,
      },
      [
        { time: "2026/12/14 09:35", price: "10" },
        { time: "2026/12/14 09:40", price: "9.8" },
        { time: "2026/12/14 10:15", price: "10.2" },
      ],
    );
    expect(engineResult.cycles).toHaveLength(1);
    (wrapper.vm as unknown as { result: AutoTResult | null }).result = engineResult;
    await nextTick();

    const cells = wrapper.find(".lab-trades tbody tr").findAll("td").map((td) => td.text());
    expect(cells[3]).toBe("2026/12/14 09:40");
    expect(cells[6]).toBe("2026/12/14 10:15");
  });

  it("旧的月日开平仓时间补上年份后，K线刷新也不会退回月日", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const engineResult = runAutoT(
      {
        asset: "stock",
        fees: defaults.stock,
        quantity: "100",
        baseQuantity: "1000",
        cash: "50000",
        deviation: "0.5",
        movePercent: "2",
        direction: "forward",
        maxCycles: 0,
        maxHoldBars: 0,
      },
      [
        { time: "12/14 09:35", price: "10" },
        { time: "12/14 09:40", price: "9.8" },
        { time: "12/14 10:15", price: "10.2" },
      ],
    );
    const vm = wrapper.vm as unknown as {
      result: AutoTResult | null;
      backtestPoints: { time: string; price: string }[];
    };
    vm.result = engineResult;
    vm.backtestPoints = [
      { time: "2026/12/14 09:35", price: "10" },
      { time: "2026/12/14 09:40", price: "9.8" },
      { time: "2026/12/14 10:15", price: "10.2" },
    ];
    await nextTick();
    const cells = wrapper.find(".lab-trades tbody tr").findAll("td").map((td) => td.text());
    expect(cells[3]).toBe("2026/12/14 09:40");
    expect(cells[6]).toBe("2026/12/14 10:15");
    vm.backtestPoints = [];
    await nextTick();
    const again = wrapper.find(".lab-trades tbody tr").findAll("td").map((td) => td.text());
    expect(again[3]).toBe("2026/12/14 09:40");
    expect(again[6]).toBe("2026/12/14 10:15");
  });

  it("持仓面板显示序列结束时仍未平仓的腿，并给出止损价和止盈价", async () => {
    wrapper = mount(AutoTradeLab, {
      props: {
        account: makeAccount(),
        symbol: "",
        quotes: {
          sh600519: {
            market: "sh",
            code: "600519",
            name: "贵州茅台",
            latest: "10.00",
            bid: null,
            ask: null,
            quoteTime: "20261217103000",
            fetchedAt: "2026-12-17T02:30:00.000Z",
            kind: "stock",
          },
        },
      },
    });
    const engineResult = runAutoT(
      {
        asset: "stock",
        fees: defaults.stock,
        quantity: "100",
        baseQuantity: "1000",
        cash: "50000",
        deviation: "0.5",
        movePercent: "50",
        direction: "forward",
        maxCycles: 0,
        maxHoldBars: 0,
        forceCloseAtEnd: false,
      },
      [
        { time: "T0", price: "10" },
        { time: "T1", price: "9.8" },
        { time: "T2", price: "10" },
      ],
    );
    expect(engineResult.openPosition).not.toBeNull();
    (wrapper.vm as unknown as { result: AutoTResult | null }).result = engineResult;
    await nextTick();

    const panel = wrapper.find(".lab-main .lab-open-position");
    expect(panel.exists()).toBe(true);
    expect(wrapper.find(".lab-config .lab-open-position").exists()).toBe(false);
    expect(panel.find("h3").text()).toBe("持仓");
    expect(panel.text()).not.toContain("未平仓持仓");
    expect(panel.text()).toContain("9.8");
    expect(panel.text()).toContain("20.00");
    expect(panel.findAll("th").map((th) => th.text())).toContain("持有天数");
    expect(panel.findAll("th").map((th) => th.text())).toContain("开仓原因");
    expect(panel.findAll("th").map((th) => th.text())).toEqual(
      ["#", "类型", "数量", "开仓时间", "开仓价", "止损价", "止盈价", "最新时间", "最新价", "持有天数", "浮动盈亏", "开仓原因", "状态", "操作"],
    );
    const openCells = panel.find("tbody tr").findAll("td");
    expect(openCells[5].text()).toBe("9.70");
    expect(openCells[6].text()).toBe("9.95");
    expect(panel.find(".lab-exit-price").exists()).toBe(false);
    expect(panel.find(".lab-position-edit").text()).toBe("编辑");
    await panel.find(".lab-position-edit").trigger("click");
    await nextTick();
    const priceInputs = panel.findAll(".lab-exit-price");
    expect((priceInputs[0].element as HTMLInputElement).value).toBe("9.70");
    expect((priceInputs[1].element as HTMLInputElement).value).toBe("9.95");
    await priceInputs[1].setValue("10.20");
    await panel.findAll(".lab-position-edit").find((btn) => btn.text() === "保存")!.trigger("click");
    await nextTick();
    expect(panel.find(".lab-exit-price").exists()).toBe(false);
    expect(panel.find("tbody tr").findAll("td")[6].text()).toBe("10.20");
    await panel.find(".lab-position-edit").trigger("click");
    await nextTick();
    await panel.findAll(".lab-exit-price")[1].setValue("9.00");
    await panel.findAll(".lab-position-edit").find((btn) => btn.text() === "保存")!.trigger("click");
    await nextTick();
    expect(panel.get(".lab-error").text()).toContain("正T止盈价须高于开仓价");
    expect((panel.findAll(".lab-exit-price")[1].element as HTMLInputElement).value).toBe("9.00");
    await panel.findAll(".lab-position-edit").find((btn) => btn.text() === "取消")!.trigger("click");
    await nextTick();
    expect(panel.find("tbody tr").findAll("td")[6].text()).toBe("10.20");
    await panel.find(".lab-position-edit").trigger("click");
    await nextTick();
    await panel.findAll(".lab-exit-price")[1].setValue("");
    await panel.findAll(".lab-position-edit").find((btn) => btn.text() === "保存")!.trigger("click");
    await nextTick();
    expect(panel.find("tbody tr").findAll("td")[6].text()).toBe("9.95");
    await panel.find(".lab-position-edit").trigger("click");
    await nextTick();
    await panel.findAll(".lab-exit-price")[1].setValue("10.20");
    await panel.findAll(".lab-position-edit").find((btn) => btn.text() === "保存")!.trigger("click");
    await nextTick();
    expect(panel.text()).toContain("正T买入");
    expect(panel.text()).toContain("任意行可点「平仓」");
    expect(panel.find(".lab-position-close").text()).toBe("平仓");
    await panel.find(".lab-position-close").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-open-position").exists()).toBe(false);
    expect(wrapper.get(".lab-trades").text()).toContain("手动平仓");
  });

  it("回测后配对明细显示开仓原因，且不展示信号诊断和收益曲线", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();

    expect(wrapper.find(".lab-signals").exists()).toBe(false);
    expect(wrapper.find(".lab-chart").exists()).toBe(false);
    const headers = wrapper.findAll(".lab-trades th").map((th) => th.text());
    expect(headers).toContain("开仓原因");
    expect(headers).toContain("平仓原因");
    const reasons = wrapper.findAll(".lab-trades tbody tr").map((row) => row.findAll("td")[10]?.text() ?? "");
    if (reasons.length) expect(reasons.some((text) => text.includes("正T买入") || text.includes("反T卖出"))).toBe(true);
  });

  it("开仓时间规则进入规则摘要，步进日志仍显示该时段判定", async () => {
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

    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(rulesBtn!.text()).toContain("开仓时间 09:38–15:00");
    expect(wrapper.find(".lab-signals").exists()).toBe(false);
    expect(wrapper.find(".lab-step-log").text()).toContain("时间09:38–15:00");
  });

  it("开仓/平仓时间规则均可添加多个时间段，平仓规则组进入规则摘要", async () => {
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
    await wrapper.find(".lab-exit-group .lab-subrules-box > .lab-add-row").trigger("click");
    await wrapper.findAll(".lab-exit-rule-row .lab-rule-kind")[2].setValue("exitTime");
    expect(wrapper.findAll(".lab-exit-rules .lab-window-row")).toHaveLength(1);
    await wrapper.find(".lab-exit-rules .lab-rule-windows .lab-add-row").trigger("click");
    expect(wrapper.findAll(".lab-exit-rules .lab-window-row")).toHaveLength(2);
    await wrapper.find(".lab-exit-group .lab-subrules-box > .lab-add-row").trigger("click");
    await wrapper.findAll(".lab-exit-rule-row .lab-rule-kind")[3].setValue("stagnation");
    expect(exitBtn.text()).toContain("盈利回落");

    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    expect(exitBtn.text()).toContain("盈利回落");
    expect(wrapper.find(".lab-trades").text()).toContain("盈利回落");
  });

  it("组内且/或、平仓逆向止损与尾盘禁开均可配置并进入规则摘要", async () => {
    localStorage.clear();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const logicSelect = wrapper.find(".lab-rule-group .lab-group-logic");
    expect((logicSelect.element as HTMLSelectElement).value).toBe("and");
    await logicSelect.setValue("or");
    expect(wrapper.text()).toContain("组合1[涨跌 1.2%或量倍数 2倍]");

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
    const exitLogic = wrapper.find(".lab-exit-group .lab-group-logic");
    expect((exitLogic.element as HTMLSelectElement).value).toBe("or");
    expect(exitBtn.text()).toContain("达到逆向止损 1%");
    // 删掉默认的逆向止损规则，摘要与生效参数都不再出现
    await wrapper.findAll(".lab-exit-rule-row")[1].find(".lab-rule-remove").trigger("click");
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(1);
    expect(exitBtn.text()).not.toContain("逆向止损");

    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    expect(rulesBtn.text()).toContain("组合1[涨跌 1.2%或量倍数 2倍]");
    expect(exitBtn.text()).not.toContain("逆向止损");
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
    await second.find(".lab-group-logic").setValue("or");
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

    await wrapper.findAll(".lab-rule-group")[1].find(".lab-rule-row .lab-rule-remove").trigger("click");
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
    expect(params.map((p) => p.find("span").text())).toEqual(["幅度 %", "连续根数", "周期", "倍数"]);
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
    expect(rulesBtn.text()).toContain("组合1「早盘信号」");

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

describe("组合规则适用类型与子规则命名", () => {
  const toggleRules = async () => {
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    return rulesBtn;
  };
  const toggleExit = async () => {
    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    return exitBtn;
  };
  const savedSettings = () =>
    JSON.parse(localStorage.getItem("t-calculator.autotrade.v1") ?? "{}");

  it("组合可设为两者都适用：同时出现在开仓与平仓面板，改为仅平仓后移出开仓面板", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await toggleRules();
    await toggleExit();
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(1);
    expect(wrapper.findAll(".lab-exit-group")).toHaveLength(1);

    const typeSelect = wrapper.find(".lab-rule-group .lab-group-type");
    expect((typeSelect.element as HTMLSelectElement).value).toBe("entry");
    await typeSelect.setValue("both");
    await flushPromises();
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(1);
    expect(wrapper.findAll(".lab-exit-group")).toHaveLength(2);
    expect(savedSettings().ruleGroups).toContain('"type":"both"');
    expect(savedSettings().exitRuleGroups).not.toContain('"type":"both"');

    await wrapper.find(".lab-rule-group .lab-group-type").setValue("exit");
    await flushPromises();
    expect(wrapper.findAll(".lab-rule-group")).toHaveLength(0);
    expect(wrapper.findAll(".lab-exit-group")).toHaveLength(2);
    expect(savedSettings().ruleGroups).toBe("[]");
    expect(savedSettings().exitRuleGroups).toContain('"kind":"change"');
  });

  it("子规则不再显示名称与类型，参数框按内容长度自适应；子规则选项按组合类型筛选，切换组合类型会清理不适用规则", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await toggleRules();
    const row = wrapper.find(".lab-rule-row");
    // 名称已在子规则下拉框中显示，无需再单独输入
    expect(row.find(".lab-rule-name").exists()).toBe(false);
    expect(row.find(".lab-rule-kind").attributes("value")).toBe("change");
    expect(row.find(".lab-rule-type").exists()).toBe(false);
    expect(savedSettings().ruleGroups).not.toContain('"type":"entry"');

    // 参数最短 60px，内容变长时随之变宽
    const param = row.find(".lab-rule-param input");
    expect(param.attributes("style")).toContain("width: 60px");
    await param.setValue("1234567890");
    await flushPromises();
    expect(wrapper.find(".lab-rule-row .lab-rule-param input").attributes("style")).toContain(
      "width: 102px",
    );

    // 组合布局从上到下：类型 -> 子规则关系 -> 带标题的子规则框
    const group = wrapper.find(".lab-rule-group");
    const config = group.find(".lab-group-config");
    expect(config.find(".lab-group-type").exists()).toBe(true);
    expect(config.find(".lab-group-logic").exists()).toBe(true);
    const box = group.find(".lab-subrules-box");
    expect(box.exists()).toBe(true);
    expect(box.find("legend").text()).toContain("子规则");
    expect(box.find(".lab-rule-kind").exists()).toBe(true);

    // 开仓组合只提供通用规则，不能选择仅平仓规则
    const entryOptions = row
      .find(".lab-rule-kind")
      .findAll("option")
      .map((o) => o.attributes("value"));
    expect(entryOptions).toEqual(["change", "volume", "deviation", "time", "streak", "deadline", "batchOpen"]);

    // 平仓组合提供通用 + 仅平仓规则
    await toggleExit();
    const exitKind = wrapper.find(".lab-exit-rule-row .lab-rule-kind");
    const exitOptions = exitKind.findAll("option").map((o) => o.attributes("value"));
    expect(exitOptions).toEqual([
      "change", "volume", "deviation", "time", "streak",
      "move", "profit", "stop", "exitTime", "stagnation", "hold", "holdDays",
    ]);
    expect(wrapper.find(".lab-exit-rule-row .lab-rule-type").exists()).toBe(false);

    // 平仓组合改为两者都适用时，仅平仓规则被清理并回退为通用规则
    await wrapper.find(".lab-exit-group .lab-group-type").setValue("both");
    await flushPromises();
    expect(wrapper.findAll(".lab-exit-rule-row")).toHaveLength(1);
    expect(wrapper.find(".lab-exit-rule-row .lab-rule-kind").attributes("value")).toBe("change");
    const bothOptions = wrapper
      .find(".lab-exit-rule-row .lab-rule-kind")
      .findAll("option")
      .map((o) => o.attributes("value"));
    expect(bothOptions).toEqual(["change", "volume", "deviation", "time", "streak"]);
  });

  it("开仓组合可添加截止时间平仓子规则，默认 14:45 并写入存档", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = await toggleRules();
    const row = wrapper.find(".lab-rule-row");
    await row.find(".lab-rule-kind").setValue("deadline");
    await flushPromises();
    const input = wrapper.find(".lab-rule-row .lab-rule-param input");
    expect((input.element as HTMLInputElement).value).toBe("14:45");
    expect(rulesBtn.text()).toContain("截止时间平仓 14:45");
    await input.setValue("14:50");
    await flushPromises();
    expect(savedSettings().ruleGroups).toContain('"kind":"deadline","deadline":"14:50"');
    const exitOptions = wrapper
      .find(".lab-exit-rule-row .lab-rule-kind")
      .findAll("option")
      .map((o) => o.attributes("value"));
    expect(exitOptions).not.toContain("deadline");
    expect(exitOptions).not.toContain("batchOpen");
  });

  it("做T触发规则可添加分批开仓，合批默认开启并写入存档", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper.findAll(".lab-collapse-toggle").find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const add = wrapper.findAll(".lab-entry-rules .lab-add-row").find((btn) => btn.text().includes("添加子规则"));
    expect(add).toBeTruthy();
    await add!.trigger("click");
    await flushPromises();
    const kinds = wrapper.findAll(".lab-entry-rules .lab-rule-kind");
    const added = kinds[kinds.length - 1];
    expect(added.findAll("option").map((o) => o.attributes("value"))).toContain("batchOpen");
    await added.setValue("batchOpen");
    await flushPromises();
    const row = wrapper.findAll(".lab-entry-rules .lab-rule-row").find((item) => item.find(".lab-rule-kind").element instanceof HTMLSelectElement && (item.find(".lab-rule-kind").element as HTMLSelectElement).value === "batchOpen")!;
    const labels = row.findAll(".lab-rule-param").map((item) => item.text());
    expect(labels.some((text) => text.includes("分几次"))).toBe(true);
    expect(labels.some((text) => text.includes("再跌/涨"))).toBe(true);
    const merge = row.findAll(".lab-rule-param").find((item) => item.text().includes("合批"))!.get("select");
    expect((merge.element as HTMLSelectElement).value).toBe("1");
    await merge.setValue("0");
    await flushPromises();
    const saved = savedSettings().ruleGroups;
    expect(saved).toContain('"kind":"batchOpen"');
    expect(saved).toContain('"merge":false');
    const globalOptions = wrapper
      .findAll(".lab-global-rules .lab-rule-kind")
      .flatMap((select) => select.findAll("option").map((o) => o.attributes("value")));
    expect(globalOptions).not.toContain("batchOpen");
  });

  it("做T交易管理区可展开并手动开仓", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const toggle = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T交易管理"))!;
    expect(toggle.text()).toContain("手动开仓");
    expect(hidden(".lab-trade-manager")).toBe(true);
    await toggle.trigger("click");
    expect(hidden(".lab-trade-manager")).toBe(false);
    expect(wrapper.find(".tm-primary").text()).toContain("手动开仓做T");
  });

  it("手动开仓显示在右侧持仓，手动平仓后进入配对明细", async () => {
    const liveBtn = () =>
      wrapper.findAll("button").find((b) => b.text().includes("实时模式"))!;
    wrapper = mount(AutoTradeLab, {
      props: {
        account: makeAccount(),
        symbol: "",
        quotes: {
          sh600519: {
            market: "sh",
            code: "600519",
            name: "贵州茅台",
            latest: "10.20",
            bid: null,
            ask: null,
            quoteTime: "20261217103000",
            fetchedAt: "2026-12-17T02:30:00.000Z",
            kind: "stock",
          },
        },
      },
    });
    await liveBtn().trigger("click");
    const toggle = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T交易管理"))!;
    await toggle.trigger("click");
    await wrapper.find(".tm-primary").trigger("click");
    await flushPromises();
    const panel = wrapper.get(".lab-open-position").text();
    expect(panel).toContain("手动开仓");
    expect(panel).toContain("M1");
    await wrapper.get(".lab-position-close").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-open-position").exists()).toBe(false);
    const pairs = wrapper.get(".lab-trades").text();
    expect(pairs).toContain("手动开仓");
    expect(pairs).toContain("手动平仓");
    await wrapper.get(".lab-trades .lab-pair-delete").trigger("click");
    await wrapper.get(".lab-confirm-actions button.primary").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-trades").exists() ? wrapper.get(".lab-trades").text() : "").not.toContain("手动平仓");
    await wrapper
      .findAll("button")
      .find((b) => b.text().includes("历史回测"))!
      .trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-trades").exists()
      ? wrapper.find(".lab-trades").text()
      : ""
    ).not.toContain("手动平仓");
    await liveBtn().trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-trades").exists() ? wrapper.get(".lab-trades").text() : "").not.toContain("手动平仓");
  });

  it("平仓面板选择时间窗口子规则时默认从 14:45 起，子标题带完整悬停提示", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await toggleRules();
    await toggleExit();
    await wrapper.find(".lab-exit-rule-row .lab-rule-kind").setValue("time");
    await flushPromises();
    expect(savedSettings().exitRuleGroups).toContain('"windows":"14:45~-"');

    const entryTitle = wrapper.find(".lab-entry-rules .lab-rules-title");
    expect(entryTitle.find(".lab-rules-sub").text()).toBe(entryTitle.attributes("title"));
    expect(entryTitle.attributes("title")).toContain("组合1");
    const exitTitle = wrapper.find(".lab-exit-rules .lab-rules-title");
    expect(exitTitle.find(".lab-rules-sub").text()).toBe(exitTitle.attributes("title"));
    expect(exitTitle.attributes("title")).toContain("平仓时间 14:45–15:00");
  });
});

describe("子规则 ? 说明按钮", () => {
  it("每条子规则右上角有 ?，点击显示该规则说明，再点收起", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const entryToggle = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await entryToggle.trigger("click");
    const help = wrapper.findAll(".lab-rule-row .lab-rule-help");
    expect(help.length).toBeGreaterThan(0);
    expect(wrapper.find(".lab-rule-help-pop").exists()).toBe(false);

    await help[0].trigger("click");
    const pop = wrapper.find(".lab-rule-row .lab-rule-help-pop");
    expect(pop.exists()).toBe(true);
    expect(pop.text()).toContain("当前配置");
    expect(pop.text()).toContain("涨跌幅");
    expect(pop.text()).toContain("正T要求下跌");
    expect(wrapper.findAll(".lab-rule-help.active")).toHaveLength(1);

    await help[0].trigger("click");
    expect(wrapper.find(".lab-rule-help-pop").exists()).toBe(false);
  });

  it("说明随该规则配置变化，且同时只展开一条", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const entryToggle = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    const exitToggle = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await entryToggle.trigger("click");
    await exitToggle.trigger("click");
    await wrapper.find(".lab-rule-row .lab-rule-kind").setValue("deadline");
    await wrapper.find(".lab-exit-rule-row .lab-rule-kind").setValue("holdDays");
    await flushPromises();

    await wrapper.find(".lab-rule-row .lab-rule-help").trigger("click");
    let pop = wrapper.find(".lab-rule-row .lab-rule-help-pop");
    expect(pop.text()).toContain("截止时间平仓 14:45");
    expect(pop.text()).toContain("若平仓规则未命中则按当根收盘价平仓");

    await wrapper.find(".lab-exit-rule-row .lab-rule-help").trigger("click");
    expect(wrapper.find(".lab-rule-row .lab-rule-help-pop").exists()).toBe(false);
    pop = wrapper.find(".lab-exit-rule-row .lab-rule-help-pop");
    expect(pop.text()).toContain("时间平仓 5天");
    expect(pop.text()).toContain("可跨夜");
  });
});

describe("回测步进 K线明细", () => {
  async function runDemo() {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    return wrapper.find(".lab-step-panel");
  }

  it("回测后逐根前进后退，显示当前K线OHLCV与蜡烛图", async () => {
    const panel = await runDemo();
    expect(panel.exists()).toBe(true);
    const countText = panel.find(".lab-step-count").text();
    const total = Number(/\/ (\d+) 根/.exec(countText)?.[1]);
    expect(total).toBeGreaterThan(1);
    expect(countText).toContain(`第 1 / ${total} 根`);
    const labels = panel.findAll(".lab-step-ohlcv span").map((s) => s.text());
    expect(labels).toEqual(["时间", "开盘", "最高", "最低", "收盘", "涨跌幅", "成交量(手)", "成交额(元)"]);
    expect(panel.findAll(".lab-candle-body")).toHaveLength(1);
    expect(panel.findAll(".lab-step-volume")).toHaveLength(1);
    expect(panel.findAll(".lab-step-time")).toHaveLength(1);
    expect(panel.findAll(".lab-step-change")).toHaveLength(1);
    expect(panel.find(".lab-step-ohlcv").text()).toContain(panel.find(".lab-step-time").text());

    const firstClose = panel.findAll(".lab-step-ohlcv b")[4].text();
    await panel.find(".lab-step-next").trigger("click");
    expect(panel.find(".lab-step-count").text()).toContain(`第 2 / ${total} 根`);
    expect(panel.findAll(".lab-candle-body")).toHaveLength(2);
    expect(panel.findAll(".lab-step-time")).toHaveLength(2);
    expect(panel.findAll(".lab-step-change")).toHaveLength(2);
    const times = panel.findAll(".lab-step-time").map((t) => t.text());
    expect(new Set(times).size).toBe(2);
    const secondClose = panel.findAll(".lab-step-ohlcv b")[4].text();
    expect(secondClose).not.toBe(firstClose);

    await panel.findAll(".lab-step-controls button")[1].trigger("click");
    expect(panel.find(".lab-step-count").text()).toContain(`第 1 / ${total} 根`);

    await panel.findAll(".lab-step-controls button")[3].trigger("click");
    expect(panel.find(".lab-step-count").text()).toContain(`第 ${total} / ${total} 根`);
    expect(panel.findAll(".lab-candle-body")).toHaveLength(Math.min(total, 60));
    expect((panel.findAll(".lab-step-controls button")[3].element as HTMLButtonElement).disabled).toBe(true);
  });

  it("步进面板用当前K线的信号与拦截原因补充说明", async () => {
    const panel = await runDemo();
    expect(panel.find(".lab-step-detail").text()).toContain("当前K线信号");
    expect(panel.find(".lab-step-detail").text()).toContain("红涨绿跌");
  });

  it("步进时显示当前K线判断日志，下一根后日志随该根诊断更新", async () => {
    const panel = await runDemo();
    const log = panel.find(".lab-step-log");
    expect(log.exists()).toBe(true);
    expect(log.text()).toContain("当前K线判断日志");
    expect(log.text()).toContain("规则判定");
    expect(log.text()).toContain("结果");
    const firstTime = panel.find(".lab-step-ohlcv b").text();
    expect(log.text()).toContain(firstTime);
    await panel.find(".lab-step-next").trigger("click");
    const secondTime = panel.find(".lab-step-ohlcv b").text();
    expect(secondTime).not.toBe(firstTime);
    expect(panel.find(".lab-step-log").text()).toContain(secondTime);
    expect(panel.find(".lab-step-log").text()).toContain("规则判定");
  });

  it("鼠标移到K线上时显示该根的时间、涨跌幅与判断信息", async () => {
    const panel = await runDemo();
    await panel.find(".lab-step-next").trigger("click");
    expect(panel.find(".lab-step-hover").exists()).toBe(false);
    const hits = panel.findAll(".lab-step-hit");
    expect(hits).toHaveLength(2);
    await hits[0].trigger("mouseenter");
    const hover = panel.find(".lab-step-hover");
    expect(hover.exists()).toBe(true);
    expect(hover.text()).toContain(panel.findAll(".lab-step-time")[0].text());
    expect(hover.text()).toContain("涨跌幅");
    expect(hover.text()).toContain("判断");
    await hits[1].trigger("mouseenter");
    expect(panel.find(".lab-step-hover").text()).toContain(panel.findAll(".lab-step-time")[1].text());
    await panel.find(".lab-step-chart-wrap").trigger("mouseleave");
    expect(panel.find(".lab-step-hover").exists()).toBe(false);
  });

  it("每根K线显示时间与涨跌幅，并在K线上标出开仓和平仓", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const inputs = wrapper.findAll(".lab-rule-param input");
    await inputs[0].setValue("0.01");
    await inputs[1].setValue("0.1");
    fetchKlineWithSource.mockResolvedValue(
      klineFixture(
        Array.from({ length: 24 }, (_, index) => {
          const dip = index % 6 === 2;
          const rebound = index % 6 === 4;
          const price = dip ? "9.70" : rebound ? "10.30" : "10.00";
          return {
            time: `12/17 ${String(9 + Math.floor((index + 3) / 4)).padStart(2, "0")}:${String(((index + 3) % 4) * 15).padStart(2, "0")}`,
            price,
            high: rebound ? "10.40" : price,
            low: dip ? "9.60" : price,
          };
        }),
      ),
    );
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    const panel = wrapper.find(".lab-step-panel");
    await panel.findAll(".lab-step-controls button")[3].trigger("click");
    const candleCount = panel.findAll(".lab-candle-body").length;
    expect(candleCount).toBeGreaterThan(1);
    expect(panel.findAll(".lab-step-time")).toHaveLength(candleCount);
    expect(panel.findAll(".lab-step-change")).toHaveLength(candleCount);
    expect(panel.findAll(".lab-step-change").some((t) => /[+-]\d+\.\d+%/.test(t.text()))).toBe(true);
    expect(panel.findAll(".lab-trade-open").length).toBeGreaterThan(0);
    expect(panel.findAll(".lab-trade-close").length).toBeGreaterThan(0);
    expect(panel.find(".lab-trade-label.open").text()).toBe("开");
    expect(panel.find(".lab-trade-label.close").text()).toBe("平");
    expect(panel.find(".lab-step-legend").text()).toContain("开仓");
    expect(panel.find(".lab-step-legend").text()).toContain("平仓");
  });
});

describe("组合规则启用开关", () => {
  it("默认勾选启用，取消勾选后保留组合且不再开仓", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesBtn.trigger("click");
    const enable = wrapper.find(".lab-rule-group .lab-group-enable");
    expect(enable.exists()).toBe(true);
    expect((enable.find("input").element as HTMLInputElement).checked).toBe(true);

    const exitBtn = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("平仓规则与平仓时间"))!;
    await exitBtn.trigger("click");
    expect(
      (wrapper.find(".lab-exit-group .lab-group-enable input").element as HTMLInputElement).checked,
    ).toBe(true);

    await enable.trigger("click");
    await flushPromises();
    expect((enable.find("input").element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.find(".lab-rule-group").classes()).toContain("off");
    expect(rulesBtn.text()).toContain("未启用");
    expect(wrapper.findAll(".lab-rule-row")).toHaveLength(2);
    const saved = JSON.parse(localStorage.getItem("t-calculator.autotrade.v1") ?? "{}");
    expect(saved.ruleGroups).toContain('"enabled":false');

    wrapper.unmount();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const rulesAgain = wrapper
      .findAll(".lab-collapse-toggle")
      .find((t) => t.text().includes("做T触发规则"))!;
    await rulesAgain.trigger("click");
    expect(
      (wrapper.find(".lab-rule-group .lab-group-enable input").element as HTMLInputElement).checked,
    ).toBe(false);

    const inputs = wrapper.findAll(".lab-rule-param input");
    await inputs[0].setValue("0.01");
    await inputs[1].setValue("0.1");
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-error").exists()).toBe(false);
    expect(wrapper.find(".lab-trades tbody tr").exists()).toBe(false);
  });
});

describe("实时模拟会话保留", () => {
  it("启动后重新挂载会恢复报价点和运行状态，重置后不再恢复", async () => {
    vi.useFakeTimers();
    try {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await wrapper.get(".lab-actions .primary").trigger("click");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(2500);
    await nextTick();
    const status = wrapper.get(".lab-status").text();
    expect(status).toContain("已接收");
    const points = Number(/已接收 (\d+)/.exec(status)?.[1] ?? "0");
    expect(points).toBeGreaterThanOrEqual(1);
    expect(wrapper.get(".lab-actions").text()).toContain("暂停");
    wrapper.unmount();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await nextTick();
    await flushPromises();
    expect(wrapper.get(".segmented button:nth-child(2)").classes()).toContain("active");
    expect(wrapper.get(".lab-status").text()).toContain(`已接收 ${points}`);
    expect(wrapper.get(".lab-actions").text()).toContain("暂停");

    const reset = wrapper.findAll(".lab-actions button").find((btn) => btn.text() === "重置")!;
    await reset.trigger("click");
    wrapper.unmount();
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await nextTick();
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    expect(wrapper.get(".lab-actions").text()).toContain("启动");
    expect(wrapper.get(".lab-status").text()).not.toContain("已接收");
    } finally {
      vi.useRealTimers();
    }
  });
});

function klineFixture(periodBars: Array<{ time: string; price: string; high: string; low: string }>) {
  const points = periodBars.map((bar, index) => ({
    time: bar.time,
    price: bar.price,
    open: index === 0 ? bar.price : periodBars[index - 1].price,
    high: bar.high,
    low: bar.low,
    volume: String((index + 1) * 1000),
    barVolume: "800",
    amount: String((index + 1) * 20000),
    barAmount: "16000",
  }));
  return {
    points,
    source: "eastmoney" as const,
    seed: { price: "10.00", volume: "500" },
    window: {
      totalBars: points.length,
      sessions: 1,
      from: points[0].time,
      to: points[points.length - 1].time,
      usedBars: points.length,
      usedFrom: points[0].time,
      usedTo: points[points.length - 1].time,
      usedSessions: 1,
      sessionEnds: [],
      lastSessionComplete: false,
    },
  };
}

describe("实时模式最新K线与规则比较", () => {
  it("回测显示历史数据范围，切到实时模式后改为最新K线和规则比较结果", async () => {
    const fixture = klineFixture([
      { time: "12/16 09:45", price: "10.10", high: "10.20", low: "10.00" },
      { time: "12/16 10:00", price: "10.40", high: "10.55", low: "10.08" },
    ]);
    fetchKlineWithSource.mockResolvedValue(fixture);
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await flushPromises();
    await wrapper.find("button.primary.wide").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-window").text()).toContain("历史数据范围");
    expect(wrapper.find(".lab-live-kline").exists()).toBe(false);

    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-window").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("历史数据范围");
    const panel = wrapper.get(".lab-live-kline").text();
    expect(wrapper.get(".lab-live-kline h3").text()).toBe("贵州茅台 600519");
    expect(panel).not.toContain("最新K线与规则比较");
    expect(panel).toContain("贵州茅台");
    expect(panel).toContain("600519");
    expect(panel).toContain("12/16 10:00");
    expect(panel).toContain("10.55");
    expect(panel).toContain("10.08");
    expect(panel).toContain("10.40");
    expect(panel).toContain("规则比较结果");
    expect(wrapper.get(".lab-live-refresh").text()).toMatch(/^刷新/);
    expect(panel).toContain("规则判定");
    expect(panel).toMatch(/规则判定\s*\S/);
    expect(fetchKlineWithSource).toHaveBeenCalledWith("sh", "600519", "5", {
      allSessions: true,
      limit: 1000,
      sources: ["eastmoney", "sina", "tencent"],
    });

    await wrapper.get(".segmented button:nth-child(1)").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-window").text()).toContain("历史数据范围");
    expect(wrapper.find(".lab-live-kline").exists()).toBe(false);
  });

  it("实时行情未启动时不显示倒计时，启动后在交易时段显示 0.5–2 秒随机刷新倒计时，获取出错时显示红色错误次数", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T02:00:00.000Z"));
    const rand = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const fixture = klineFixture([{ time: "12/17 10:00", price: "10.40", high: "10.55", low: "10.08" }]);
      fixture.points[0].barVolume = "1000";
      fetchKlineWithSource.mockResolvedValue(fixture);
      wrapper = mount(AutoTradeLab, {
        props: { account: makeAccount(), symbol: "", quotes: {} },
      });
      await flushPromises();
      await wrapper.get(".segmented button:nth-child(2)").trigger("click");
      await flushPromises();
      expect(wrapper.get(".lab-live-refresh").text()).toBe("刷新");
      expect(wrapper.find(".lab-live-error-count").exists()).toBe(false);

      await wrapper.get(".lab-actions .primary").trigger("click");
      await flushPromises();
      expect(wrapper.get(".lab-live-refresh").text()).toMatch(/刷新 (?:0\.[5-9]|1\.\d|2\.0)s/);

      fetchKlineWithSource.mockRejectedValueOnce(new Error("网络超时"));
      await wrapper.get(".lab-live-refresh").trigger("click");
      await flushPromises();
      expect(wrapper.get(".lab-live-error-count").text()).toBe("错误 1 次");

      fetchKlineWithSource.mockRejectedValueOnce(new Error("网络超时"));
      await wrapper.get(".lab-live-refresh").trigger("click");
      await flushPromises();
      expect(wrapper.get(".lab-live-error-count").text()).toBe("错误 2 次");

      vi.setSystemTime(new Date("2026-12-17T04:00:00.000Z"));
      await vi.advanceTimersByTimeAsync(250);
      await flushPromises();
      expect(wrapper.get(".lab-live-refresh").text()).toBe("刷新");
    } finally {
      rand.mockRestore();
      vi.useRealTimers();
    }
  });

  it("实时行情只启用成交量倍数时，最新K线倍量达标就开仓", async () => {
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.quantity = "100";
    saved.baseQuantity = "1000";
    saved.tradableQuantity = "1000";
    saved.ruleGroups = encodeRuleGroups([
      { logic: "and", rules: [{ kind: "volume", threshold: "0.2" }] },
    ]);
    saveScopeParams("sh600519", "5", saved);
    const fixture = klineFixture([
      { time: "12/17 10:00", price: "10.00", high: "10.05", low: "9.98" },
      { time: "12/17 10:05", price: "10.18", high: "10.20", low: "10.15" },
    ]);
    fixture.points[0].barVolume = "1000";
    fixture.points[1].barVolume = "400";
    fetchKlineWithSource.mockResolvedValue(fixture);
    wrapper = mount(AutoTradeLab, {
      props: {
        account: makeAccount(),
        symbol: "",
        quotes: {
          sh600519: {
            market: "sh",
            code: "600519",
            name: "贵州茅台",
            latest: "10.20",
            bid: null,
            ask: null,
            quoteTime: "20261217100500",
            fetchedAt: "2026-12-17T02:05:00.000Z",
            kind: "stock",
          },
        },
      },
    });
    await flushPromises();
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await wrapper.get(".lab-actions .primary").trigger("click");
    await flushPromises();
    const panel = wrapper.get(".lab-live-kline").text();
    expect(panel).toContain("0.40");
    expect(panel).not.toContain("量无");
    expect(wrapper.find(".lab-open-position").exists()).toBe(true);
    expect(wrapper.get(".lab-open-position").text()).toContain("反T");
  });

  it("实盘持仓改过的止盈价，当前K线随后触及就按该价格平仓", async () => {
    const saved = periodParamsFrom(autoTradeDefaults());
    saved.quantity = "100";
    saved.baseQuantity = "1000";
    saved.tradableQuantity = "1000";
    saved.ruleGroups = encodeRuleGroups([
      { logic: "and", rules: [{ kind: "volume", threshold: "0.2" }] },
    ]);
    saved.exitRuleGroups = encodeExitGroups([
      { logic: "or", rules: [{ kind: "move", threshold: "50" }, { kind: "stop", threshold: "50" }] },
    ]);
    saveScopeParams("sh600519", "5", saved);
    const opened = klineFixture([
      { time: "12/17 10:00", price: "10.00", high: "10.05", low: "9.98" },
      { time: "12/17 10:05", price: "10.18", high: "10.20", low: "10.15" },
    ]);
    fetchKlineWithSource.mockResolvedValue(opened);
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await flushPromises();
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await wrapper.get(".lab-actions .primary").trigger("click");
    await flushPromises();
    const panel = wrapper.get(".lab-open-position");
    expect(panel.find("tbody tr").findAll("td")[6].text()).not.toBe("");
    await panel.find(".lab-position-edit").trigger("click");
    await nextTick();
    const takeInput = panel.findAll(".lab-exit-price")[1];
    await takeInput.setValue("10.10");
    await panel.findAll(".lab-position-edit").find((btn) => btn.text() === "保存")!.trigger("click");
    await nextTick();
    expect(wrapper.find(".lab-main .lab-open-position").exists()).toBe(true);
    expect(wrapper.get(".lab-open-position").find("tbody tr").findAll("td")[6].text()).toBe("10.10");

    fetchKlineWithSource.mockResolvedValue(
      klineFixture([
        { time: "12/17 10:00", price: "10.00", high: "10.05", low: "9.98" },
        { time: "12/17 10:05", price: "10.12", high: "10.20", low: "10.09" },
      ]),
    );
    await wrapper.get(".lab-live-refresh").trigger("click");
    await flushPromises();
    expect(wrapper.find(".lab-open-position").exists()).toBe(false);
    expect(wrapper.get(".lab-trades").text()).toContain("10.10");
  });

  it("实时模式切换K线周期后，按新周期重新读取最新K线", async () => {
    fetchKlineWithSource.mockImplementation(async (_market: string, _code: string, period: string) =>
      klineFixture([
        {
          time: period === "day" ? "12/16" : "12/16 10:00",
          price: period === "day" ? "11.00" : "10.40",
          high: period === "day" ? "11.20" : "10.55",
          low: period === "day" ? "10.80" : "10.08",
        },
      ]),
    );
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    await flushPromises();
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await flushPromises();
    expect(wrapper.get(".lab-live-kline").text()).toContain("10.40");

    const basics = wrapper
      .findAll(".lab-collapse-toggle")
      .find((btn) => btn.text().includes("交易基础设置"))!;
    await basics.trigger("click");
    const periodSelect = wrapper
      .findAll(".lab-basics select")
      .find((select) => select.findAll("option").some((option) => option.attributes("value") === "day"))!;
    await periodSelect.setValue("day");
    await flushPromises();
    const panel = wrapper.get(".lab-live-kline").text();
    expect(panel).toContain("日线");
    expect(panel).toContain("12/16");
    expect(panel).toContain("11.00");
    expect(fetchKlineWithSource).toHaveBeenCalledWith("sh", "600519", "day", {
      allSessions: true,
      limit: 1000,
      sources: ["eastmoney", "sina", "tencent"],
    });
  });

  it("启动实时模式后，回测按钮仍可运行，证券下拉显示已启动", async () => {
    vi.useFakeTimers();
    try {
      wrapper = mount(AutoTradeLab, {
        props: { account: makeAccount(true), symbol: "", quotes: {} },
      });
      await wrapper.get(".segmented button:nth-child(2)").trigger("click");
      await wrapper.get(".lab-actions .primary").trigger("click");
      await vi.advanceTimersByTimeAsync(1200);
      await nextTick();
      const security = securitySelect();
      expect(security.text()).toContain("已启动");
      expect(wrapper.get(".lab-live-flag").text()).toBe("已启动");
      expect(security.classes()).toContain("is-live-started");

      await wrapper.get(".segmented button:nth-child(1)").trigger("click");
      await nextTick();
      const backtest = wrapper.get("button.primary.wide");
      expect(backtest.text()).toBe("运行回测");
      expect(backtest.attributes("disabled")).toBeUndefined();

      await security.setValue("sh600975");
      await flushPromises();
      const options = securitySelect().findAll("option").map((option) => option.text());
      expect(options.some((text) => text.includes("贵州茅台") && text.includes("已启动"))).toBe(true);
      expect(options.some((text) => text.includes("新五丰") && text.includes("已启动"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("回测和实时模拟各自保存策略参数", async () => {
    wrapper = mount(AutoTradeLab, {
      props: { account: makeAccount(), symbol: "", quotes: {} },
    });
    const basics = wrapper
      .findAll(".lab-collapse-toggle")
      .find((btn) => btn.text().includes("交易基础设置"))!;
    await basics.trigger("click");
    const quantity = wrapper
      .findAll(".lab-basics .lab-field")
      .find((field) => field.text().includes("每次T数量"))!
      .get("input");
    await quantity.setValue("300");
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await flushPromises();
    expect((quantity.element as HTMLInputElement).value).toBe("300");
    await quantity.setValue("400");
    await wrapper.get(".segmented button:nth-child(1)").trigger("click");
    await flushPromises();
    expect((quantity.element as HTMLInputElement).value).toBe("300");
    expect(loadScopeParams("sh600519", "5", "backtest")?.quantity).toBe("300");
    expect(loadScopeParams("sh600519", "5", "live")?.quantity).toBe("400");
    await wrapper.get(".segmented button:nth-child(2)").trigger("click");
    await flushPromises();
    expect((quantity.element as HTMLInputElement).value).toBe("400");
  });

  it("实时配对明细在改动策略参数后仍保留已平仓记录，且按当前时间成交、不显示确认周期列", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-17T02:06:00.000Z"));
      const saved = periodParamsFrom(autoTradeDefaults());
      saved.quantity = "100";
      saved.baseQuantity = "1000";
      saved.tradableQuantity = "1000";
      saved.ruleGroups = encodeRuleGroups([
        { logic: "and", rules: [{ kind: "volume", threshold: "0.2" }] },
      ]);
      saved.exitRuleGroups = encodeExitGroups([
        { logic: "or", rules: [{ kind: "move", threshold: "1" }] },
      ]);
      saveScopeParams("sh600519", "5", saved);
      const openFixture = klineFixture([
        { time: "2026/12/17 10:05", price: "10.20", high: "10.22", low: "10.16" },
      ]);
      openFixture.points[0].barVolume = "1000";
      const closeFixture = klineFixture([
        { time: "2026/12/17 10:05", price: "10.20", high: "10.22", low: "10.16" },
        { time: "2026/12/17 10:10", price: "9.80", high: "9.90", low: "9.70" },
      ]);
      closeFixture.points[0].barVolume = "1000";
      closeFixture.points[1].barVolume = "900";
      fetchKlineWithSource.mockResolvedValue(openFixture);
      wrapper = mount(AutoTradeLab, {
        props: {
          account: makeAccount(),
          symbol: "",
          quotes: {
            sh600519: {
              market: "sh",
              code: "600519",
              name: "贵州茅台",
              latest: "10.20",
              bid: null,
              ask: null,
              quoteTime: "20261217100500",
              fetchedAt: "2026-12-17T02:05:00.000Z",
              kind: "stock",
            },
          },
        },
      });
      await flushPromises();
      await wrapper.get(".segmented button:nth-child(2)").trigger("click");
      await wrapper.get(".lab-actions .primary").trigger("click");
      await flushPromises();
      expect(wrapper.find(".lab-open-position").exists()).toBe(true);

      vi.setSystemTime(new Date("2026-12-17T02:08:00.000Z"));
      fetchKlineWithSource.mockResolvedValue(closeFixture);
      await wrapper.get(".lab-live-refresh").trigger("click");
      await flushPromises();
      const headers = wrapper.findAll(".lab-trades th").map((th) => th.text());
      expect(headers).not.toContain("确认周期");
      const pairs = wrapper.get(".lab-trades").text();
      expect(pairs).toContain("2026/12/17 10:06");
      expect(pairs).toContain("2026/12/17 10:08");
      expect(pairs).not.toContain("2026/12/17 10:05");
      expect(pairs).not.toContain("2026/12/17 10:10");
      expect(wrapper.find(".lab-open-position").exists()).toBe(false);

      const rulesBtn = wrapper
        .findAll(".lab-collapse-toggle")
        .find((btn) => btn.text().includes("做T触发规则"))!;
      await rulesBtn.trigger("click");
      await wrapper.get(".lab-rule-row input").setValue("2");
      await flushPromises();
      const kept = wrapper.get(".lab-trades").text();
      expect(kept).toContain("2026/12/17 10:06");
      expect(kept).toContain("2026/12/17 10:08");
    } finally {
      vi.useRealTimers();
    }
  });

  it("实时模式改开仓时间时，不把已经走过的K线按新规则重放成模拟开仓", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-21T01:45:00.000Z"));
      const saved = periodParamsFrom(autoTradeDefaults());
      saved.quantity = "2000";
      saved.baseQuantity = "2000";
      saved.tradableQuantity = "2000";
      saved.direction = "forward";
      saved.ruleGroups = encodeRuleGroups([
        {
          logic: "and",
          rules: [
            { kind: "change", threshold: "1.7" },
            { kind: "time", windows: "09:38~09:48" },
          ],
        },
      ]);
      saved.exitRuleGroups = encodeExitGroups([
        { logic: "or", rules: [{ kind: "move", threshold: "8" }, { kind: "stop", threshold: "8" }] },
      ]);
      saveScopeParams("sh600519", "5", saved);
      const forming = klineFixture([
        { time: "2026/12/21 09:40", price: "10.00", high: "10.02", low: "9.98" },
        { time: "2026/12/21 09:45", price: "9.95", high: "9.96", low: "9.94" },
      ]);
      const completed = klineFixture([
        { time: "2026/12/21 09:40", price: "10.00", high: "10.02", low: "9.98" },
        { time: "2026/12/21 09:45", price: "9.83", high: "9.96", low: "9.83" },
        { time: "2026/12/21 09:50", price: "9.84", high: "9.86", low: "9.82" },
      ]);
      const later = klineFixture([
        { time: "2026/12/21 09:40", price: "10.00", high: "10.02", low: "9.98" },
        { time: "2026/12/21 09:45", price: "9.83", high: "9.96", low: "9.83" },
        { time: "2026/12/21 09:50", price: "9.84", high: "9.86", low: "9.82" },
        { time: "2026/12/30 11:00", price: "9.80", high: "9.82", low: "9.78" },
      ]);
      fetchKlineWithSource.mockResolvedValue(forming);
      wrapper = mount(AutoTradeLab, {
        props: { account: makeAccount(), symbol: "", quotes: {} },
      });
      await flushPromises();
      await wrapper.get(".segmented button:nth-child(2)").trigger("click");
      await flushPromises();
      await wrapper.get(".lab-actions .primary").trigger("click");
      await flushPromises();
      expect(wrapper.find(".lab-open-position").exists()).toBe(false);

      fetchKlineWithSource.mockResolvedValue(completed);
      await wrapper.get(".lab-live-refresh").trigger("click");
      await flushPromises();
      vi.setSystemTime(new Date("2026-12-30T03:00:00.000Z"));
      fetchKlineWithSource.mockResolvedValue(later);
      await wrapper.get(".lab-live-refresh").trigger("click");
      await flushPromises();
      expect(wrapper.find(".lab-open-position").exists()).toBe(false);

      const rulesBtn = wrapper
        .findAll(".lab-collapse-toggle")
        .find((btn) => btn.text().includes("做T触发规则"))!;
      await rulesBtn.trigger("click");
      const endInput = wrapper.get(".lab-rule-row .lab-window-row input:nth-child(3)");
      await endInput.setValue("09:4");
      await flushPromises();
      await endInput.setValue("-");
      await flushPromises();
      expect(wrapper.find(".lab-open-position").exists()).toBe(false);
      expect(wrapper.text()).not.toContain("2026/12/21 09:45");
    } finally {
      vi.useRealTimers();
    }
  });
});
