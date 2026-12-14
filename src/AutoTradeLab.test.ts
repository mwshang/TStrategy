import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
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
    feeConfirmed: { stock: true, etf: true, bond: true, gold: true },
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
