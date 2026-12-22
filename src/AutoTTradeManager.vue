<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import type { Asset, FeeProfile } from "./core/calculator";
import {
  loadManualHoldDays,
  manualDaysHeld,
  manualNowText,
  manualTradeMatchesMode,
  saveManualHoldDays,
  type ManualDirection,
  type ManualTrade,
  type ManualTradeOrigin,
} from "./sim/autoTradeManual";

const trades = defineModel<ManualTrade[]>("trades", { required: true });

const props = defineProps<{
  securityId: string;
  securityName: string;
  asset: Asset;
  fees: FeeProfile | null;
  price: string;
  defaultQuantity: string;
  /** 与 T策略页「历史回测 / 实时模式」一致，用于区分手动单归属。 */
  originMode: ManualTradeOrigin;
  /** 面板是否展开：每次点开展开时自动将开仓价填入当前最新价。 */
  visible?: boolean;
}>();

const holdDays = ref(loadManualHoldDays());
const status = ref("");
const form = reactive({ direction: "forward" as ManualDirection, price: "", quantity: "", note: "" });
const priceEditedManually = ref(false);

watch(
  () => props.visible,
  (open) => {
    if (open) {
      priceEditedManually.value = false;
      if (props.price) form.price = props.price;
    }
  },
);

watch(
  () => props.securityId,
  () => {
    priceEditedManually.value = false;
    form.price = props.price || "";
  },
);

watch(
  () => props.price,
  (price) => {
    if (price && !priceEditedManually.value) {
      form.price = price;
    }
  },
  { immediate: true },
);

watch(holdDays, () => saveManualHoldDays(holdDays.value));

const openTrades = computed(() => trades.value.filter((t) => !t.closeTime));
const openForSecurity = computed(() =>
  openTrades.value.filter(
    (t) =>
      t.securityId === props.securityId &&
      manualTradeMatchesMode(t, props.originMode),
  ),
);

function isPositive(value: string): boolean {
  return /^\d+(\.\d+)?$/.test(value) && Number(value) > 0;
}

function openTrade() {
  const price = form.price.trim() || props.price.trim();
  const qty = form.quantity.trim() || props.defaultQuantity.trim();
  if (!price || !isPositive(price)) {
    status.value = "请输入有效的开仓价";
    return;
  }
  if (!/^\d+$/.test(qty) || Number(qty) <= 0) {
    status.value = "做T数量须为正整数";
    return;
  }
  trades.value = [
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      securityId: props.securityId,
      securityName: props.securityName,
      originMode: props.originMode,
      direction: form.direction,
      openTime: manualNowText(),
      openPrice: price,
      quantity: qty,
      note: form.note.trim(),
    },
    ...trades.value,
  ];
  form.note = "";
  status.value = `已手动开仓：${form.direction === "forward" ? "正T买入" : "反T卖出"} ${qty} 股 @ ${price}，请在右侧「持仓」查看`;
}

const isDue = (trade: ManualTrade) => manualDaysHeld(trade) >= holdDays.value;
</script>

<template>
  <div class="tm">
    <div class="tm-config">
      <label class="lab-field lab-field-inline tm-days">
        <span>时间平仓天数</span>
        <input v-model.number="holdDays" inputmode="numeric" min="1" max="60" />
      </label>
      <span class="tm-count">当前证券未平 {{ openForSecurity.length }} 笔</span>
    </div>

    <div class="tm-form">
      <div class="tm-form-row">
        <label class="lab-field lab-field-inline">
          <span>方向</span>
          <select v-model="form.direction">
            <option value="forward">正T（先买后卖）</option>
            <option value="reverse">反T（先卖后买）</option>
          </select>
        </label>
        <label class="lab-field lab-field-inline">
          <span>开仓价</span>
          <input
            v-model="form.price"
            inputmode="decimal"
            placeholder="现价"
            @input="priceEditedManually = Boolean(form.price.trim())"
          />
        </label>
      </div>
      <div class="tm-form-row">
        <label class="lab-field lab-field-inline">
          <span>数量</span>
          <input v-model="form.quantity" inputmode="numeric" :placeholder="defaultQuantity" />
        </label>
        <label class="lab-field lab-field-inline">
          <span>备注</span>
          <input v-model="form.note" inputmode="text" placeholder="选填" />
        </label>
      </div>
      <button class="tm-primary" @click="openTrade">+ 手动开仓做T</button>
    </div>
    <p v-if="status" class="tm-status">{{ status }}</p>
    <p v-if="openForSecurity.length" class="tm-hint">
      已开仓记录显示在右侧「持仓」；持有满 {{ holdDays }} 天会标记为到期参考（
      <span v-for="trade in openForSecurity" :key="trade.id" class="tm-tag" :class="{ due: isDue(trade) }">
        {{ trade.openTime }} {{ isDue(trade) ? "已到期" : `第${manualDaysHeld(trade)}天` }}
      </span>
      ）。
    </p>
    <p v-else class="tm-empty">手动开仓后会在右侧「持仓」显示，开仓原因为「手动开仓」。</p>
  </div>
</template>

<style scoped>
.tm {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid #dce5f0;
  border-radius: 8px;
  background: #f8fafc;
}
.tm-config {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.tm-count {
  font-size: 11px;
  color: #6b7c90;
}
.tm-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tm-form-row {
  display: flex;
  gap: 8px;
}
.tm-primary {
  height: 34px;
  border: none;
  border-radius: 6px;
  background: #3268cf;
  color: #fff;
  font-size: 13px;
  cursor: pointer;
}
.tm-status,
.tm-empty,
.tm-hint {
  font-size: 11px;
  line-height: 1.5;
  color: #6b7c90;
}
.tm-tag {
  margin-right: 6px;
}
.tm-tag.due {
  color: #c6414b;
  font-weight: 600;
}
</style>