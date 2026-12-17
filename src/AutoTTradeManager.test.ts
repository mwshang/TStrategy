import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineComponent, ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import AutoTTradeManager from "./AutoTTradeManager.vue";
import { defaults } from "./core/calculator";
import { MANUAL_HOLD_DAYS_KEY, type ManualTrade } from "./sim/autoTradeManual";

let wrapper: ReturnType<typeof mount>;

function mountManager() {
  const trades = ref<ManualTrade[]>([]);
  const Host = defineComponent({
    components: { AutoTTradeManager },
    setup() {
      return { trades };
    },
    template: `
      <AutoTTradeManager
        v-model:trades="trades"
        security-id="sh600519"
        security-name="贵州茅台"
        asset="stock"
        :fees="fees"
        price="10"
        default-quantity="100"
        origin-mode="live"
      />`,
    data: () => ({ fees: defaults.stock }),
  });
  wrapper = mount(Host);
  return { trades };
}

beforeEach(() => localStorage.clear());
afterEach(() => wrapper?.unmount());

describe("做T交易管理", () => {
  it("手动开仓后写入 v-model，并提示在右侧未平仓持仓查看", async () => {
    const { trades } = mountManager();
    await flushPromises();
    expect((wrapper.find(".tm-form input[inputmode='decimal']").element as HTMLInputElement).value).toBe("10");
    await wrapper.findAll(".tm-form input[inputmode='numeric']")[0].setValue("300");
    await wrapper.find(".tm-primary").trigger("click");
    await flushPromises();
    expect(trades.value).toHaveLength(1);
    expect(trades.value[0].quantity).toBe("300");
    expect(trades.value[0].openPrice).toBe("10");
    expect(trades.value[0].originMode).toBe("live");
    expect(wrapper.text()).toContain("未平仓持仓");
    expect(wrapper.find(".tm-toggle-closed").exists()).toBe(false);
  });

  it("时间平仓天数可配置并持久化", async () => {
    mountManager();
    await flushPromises();
    await wrapper.find(".tm-days input").setValue("3");
    await flushPromises();
    expect(localStorage.getItem(MANUAL_HOLD_DAYS_KEY)).toBe("3");
  });
});