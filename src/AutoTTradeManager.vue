<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import Decimal from "decimal.js";
import { calculateRoundTrip, type Asset, type FeeProfile } from "./core/calculator";
import { estimatePlan } from "./sim/planner";

const props = defineProps<{
  securityId: string;
  securityName: string;
  asset: Asset;
  fees: FeeProfile | null;
  price: string;
  defaultQuantity: string;
}>();

type Direction = "forward" | "reverse";
interface ManagedTrade {
  id: string;
  securityId: string;
  securityName: string;
  direction: Direction;
  openTime: string;
  openPrice: string;
  quantity: string;
  note: string;
  closeTime?: string;
  closePrice?: string;
  closeReason?: string;
  net?: string;
}

const TRADES_KEY = "t-calculator.autotrade.trades.v1";
const DAYS_KEY = "t-calculator.autotrade.hold-days.v1";

function loadTrades(): ManagedTrade[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TRADES_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((t) => t && typeof t === "object" && typeof t.id === "string")
      .slice(0, 50)
      .map((t) => {
        const row = t as Record<string, unknown>;
        return {
          id: String(row.id),
          securityId: String(row.securityId ?? ""),
          securityName: String(row.securityName ?? ""),
          direction: row.direction === "reverse" ? ("reverse" as const) : ("forward" as const),
          openTime: String(row.openTime ?? ""),
          openPrice: String(row.openPrice ?? "0"),
          quantity: String(row.quantity ?? "100"),
          note: String(row.note ?? ""),
          ...(row.closeTime ? { closeTime: String(row.closeTime) } : {}),
          ...(row.closePrice ? { closePrice: String(row.closePrice) } : {}),
          ...(row.closeReason ? { closeReason: String(row.closeReason) } : {}),
          ...(row.net !== undefined ? { net: String(row.net) } : {}),
        } as ManagedTrade;
      });
  } catch {
    return [];
  }
}

function loadHoldDays(): number {
  const n = Number(localStorage.getItem(DAYS_KEY));
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : 5;
}

const trades = ref<ManagedTrade[]>(loadTrades());
const holdDays = ref(loadHoldDays());
const status = ref("");
const expanded = ref<string | null>(null);
const showClosed = ref(false);
const closePrices = reactive<Record<string, string>>({});
const form = reactive({ direction: "forward" as Direction, price: "", quantity: "", note: "" });

watch(
  () => props.price,
  (price) => {
    if (price && !form.price) form.price = price;
  },
  { immediate: true },
);

function persist() {
  try {
    localStorage.setItem(TRADES_KEY, JSON.stringify(trades.value));
    localStorage.setItem(DAYS_KEY, String(holdDays.value));
  } catch {
    status.value = "本地存储不可用，本次记录仅在当前页面有效";
  }
}
watch(trades, persist, { deep: true });
watch(holdDays, persist);

const openTrades = computed(() => trades.value.filter((t) => !t.closeTime));
const closedTrades = computed(() => trades.value.filter((t) => t.closeTime));

function nowText(): string {
  const d = new Date();
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
/** Calendar-day distance between an "MM/DD HH:MM" open time and today. */
function daysHeld(trade: ManagedTrade): number {
  const m = /^(\d{1,2})\/(\d{1,2})/.exec(trade.openTime.trim());
  if (!m) return 0;
  const opened = Date.UTC(2000, Number(m[1]) - 1, Number(m[2])) / 86400000;
  const now = new Date();
  const today = Date.UTC(2000, now.getMonth(), now.getDate()) / 86400000;
  let diff = today - opened;
  if (diff < -180) diff += 365;
  else if (diff > 180) diff -= 365;
  return Math.max(0, diff);
}
const isDue = (trade: ManagedTrade) => daysHeld(trade) >= holdDays.value;

function isPositive(value: string): boolean {
  try {
    return new Decimal(value).gt(0);
  } catch {
    return false;
  }
}
function tradeNet(trade: ManagedTrade, closePrice: string): string | null {
  if (!closePrice || !props.fees) return null;
  try {
    if (!isPositive(closePrice) || !isPositive(trade.openPrice)) return null;
    if (trade.direction === "forward") {
      return calculateRoundTrip({
        asset: props.asset,
        buyPrice: trade.openPrice,
        sellPrice: closePrice,
        quantity: trade.quantity,
        fees: props.fees,
      }).net;
    }
    return estimatePlan({
      asset: props.asset,
      buyPrice: closePrice,
      sellPrice: trade.openPrice,
      buyQty: trade.quantity,
      sellQty: trade.quantity,
      fees: props.fees,
    }).exactProfit;
  } catch {
    return null;
  }
}
const floating = (trade: ManagedTrade) => tradeNet(trade, props.price);
const money = (value: string | null | undefined) =>
  value == null ? "—" : new Decimal(value).toFixed(2);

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
  trades.value.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    securityId: props.securityId,
    securityName: props.securityName,
    direction: form.direction,
    openTime: nowText(),
    openPrice: price,
    quantity: qty,
    note: form.note.trim(),
  });
  form.note = "";
  expanded.value = null;
  status.value = `已手动开仓：${form.direction === "forward" ? "正T买入" : "反T卖出"} ${qty} 股 @ ${price}`;
}

function closeTrade(trade: ManagedTrade, priceOverride?: string) {
  const price = (priceOverride ?? props.price ?? "").trim();
  if (!price || !isPositive(price)) {
    status.value = "暂无可用现价，请在明细里填写平仓价";
    expanded.value = trade.id;
    return;
  }
  const net = tradeNet(trade, price);
  trade.closeTime = nowText();
  trade.closePrice = price;
  trade.closeReason = "手动平仓";
  trade.net = net ?? "0";
  status.value = `已手动平仓 @ ${price}，模拟净利 ${money(net)} 元`;
  closePrices[trade.id] = "";
}

function toggleDetail(id: string) {
  expanded.value = expanded.value === id ? null : id;
}
</script>

<template>
  <div class="tm">
    <div class="tm-config">
      <label class="lab-field lab-field-inline tm-days">
        <span>时间平仓天数</span>
        <input v-model.number="holdDays" inputmode="numeric" min="1" max="60" />
      </label>
      <span class="tm-count">进行中 {{ openTrades.length }} 笔 · 已平 {{ closedTrades.length }} 笔</span>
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
          <input v-model="form.price" inputmode="decimal" placeholder="现价" />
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

    <div v-if="openTrades.length" class="tm-list">
      <div class="tm-list-heading">未平仓持仓（进行中 {{ openTrades.length }} 笔）</div>
      <div v-for="trade in openTrades" :key="trade.id" class="tm-item">
        <div class="tm-row">
          <span class="tm-badge" :class="trade.direction">
            {{ trade.direction === "forward" ? "正T" : "反T" }}
          </span>
          <span class="tm-main">{{ trade.quantity }} 股 @ {{ trade.openPrice }}</span>
          <span class="tm-days-held" :class="{ due: isDue(trade) }">
            持有 {{ daysHeld(trade) }} 天{{ isDue(trade) ? " · 已到期" : "" }}
          </span>
        </div>
        <div class="tm-sub">
          {{ trade.openTime }} · {{ trade.securityName || trade.securityId }} · 浮盈 {{ money(floating(trade)) }} 元
        </div>
        <div v-if="trade.note" class="tm-sub">备注：{{ trade.note }}</div>
        <div class="tm-actions">
          <button @click="toggleDetail(trade.id)">{{ expanded === trade.id ? "收起" : "查看" }}</button>
          <button class="tm-close" @click="closeTrade(trade)">按现价平仓</button>
        </div>
        <div v-if="expanded === trade.id" class="tm-detail">
          <div>开仓时间：{{ trade.openTime }} · 开仓价：{{ trade.openPrice }} · 方向：{{ trade.direction === "forward" ? "买入开仓" : "卖出开仓" }}</div>
          <div>持有 {{ daysHeld(trade) }} / {{ holdDays }} 天 · 现价 {{ price || "—" }} · 预计净利 {{ money(floating(trade)) }} 元</div>
          <div class="tm-detail-close">
            <input v-model="closePrices[trade.id]" inputmode="decimal" placeholder="自定义平仓价" />
            <button @click="closeTrade(trade, closePrices[trade.id])">按此价平仓</button>
          </div>
        </div>
      </div>
    </div>
    <p v-else class="tm-empty">暂无未平仓持仓。手动开仓后可在这里查看、按现价平仓；持有满设定天数会标记「已到期」。</p>

    <button class="tm-toggle-closed" @click="showClosed = !showClosed">
      {{ showClosed ? "收起" : "查看" }}已平仓记录（{{ closedTrades.length }}）
    </button>
    <div v-if="showClosed && closedTrades.length" class="tm-list">
      <div v-for="trade in closedTrades" :key="trade.id" class="tm-item closed">
        <div class="tm-row">
          <span class="tm-badge" :class="trade.direction">
            {{ trade.direction === "forward" ? "正T" : "反T" }}
          </span>
          <span class="tm-main">{{ trade.openPrice }} → {{ trade.closePrice }}</span>
          <span class="tm-net" :class="Number(trade.net) >= 0 ? 'gain' : 'loss'">
            {{ money(trade.net) }} 元
          </span>
        </div>
        <div class="tm-sub">
          {{ trade.openTime }} → {{ trade.closeTime }} · {{ trade.securityName }} · {{ trade.closeReason }}
        </div>
      </div>
    </div>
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
.tm :deep(.lab-field) {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.tm :deep(.lab-field > span) {
  flex: 0 0 auto;
  font-size: 11px;
  color: #5b6b7c;
  white-space: nowrap;
}
.tm :deep(.lab-field input),
.tm :deep(.lab-field select) {
  height: 30px;
  padding: 0 8px;
  border: 1px solid #d6e0ed;
  border-radius: 6px;
  background: #fff;
  color: #3c4d61;
  font-size: 12px;
  box-sizing: border-box;
}
.tm :deep(.lab-field-inline) {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}
.tm-config {
  display: grid;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 10px;
}
.tm-actions,
.tm-detail-close {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.tm-days {
  display: grid;
  grid-template-columns: auto 60px;
  align-items: center;
  gap: 6px;
}
.tm-days input {
  width: 60px;
  min-width: 60px;
}
.tm-count,
.tm-empty,
.tm-status,
.tm-sub,
.tm-detail {
  font-size: 11px;
  color: #7d8b9c;
}
.tm-empty,
.tm-status {
  margin: 0;
  line-height: 1.5;
}
.tm-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 10px;
}
.tm-form-row {
  display: contents;
}
.tm-form .lab-field-inline {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  align-items: center;
  gap: 6px;
}
.tm-form .lab-field-inline > span {
  flex: initial;
  width: auto;
  text-align: right;
}
.tm-form .lab-field-inline input,
.tm-form .lab-field-inline select {
  width: 100%;
  min-width: 0;
  flex: initial;
}
.tm-primary {
  grid-column: 1 / -1;
}
.tm button {
  height: 26px;
  padding: 0 8px;
  border: 1px solid #cbd7e6;
  border-radius: 5px;
  background: #f4f7fb;
  color: #3c5878;
  font-size: 11px;
  cursor: pointer;
}
.tm-primary {
  align-self: flex-start;
  border-color: #3268cf;
  background: #3268cf;
  color: #fff;
}
.tm-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tm-list-heading {
  font-size: 11px;
  font-weight: 600;
  color: #3c5878;
}
.tm-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border: 1px solid #e0e8f2;
  border-radius: 6px;
  background: #fff;
}
.tm-item.closed {
  background: #f5f7fa;
}
.tm-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.tm-badge {
  padding: 1px 6px;
  border-radius: 4px;
  background: #e8f1ff;
  color: #2c5fa8;
  font-size: 10px;
  white-space: nowrap;
}
.tm-badge.reverse {
  background: #fff0e6;
  color: #a4612c;
}
.tm-main {
  font-size: 12px;
  color: #223348;
}
.tm-days-held {
  margin-left: auto;
  font-size: 11px;
  color: #7d8b9c;
}
.tm-days-held.due {
  color: #c0392b;
  font-weight: 600;
}
.tm-net.gain {
  color: #c0392b;
}
.tm-net.loss {
  color: #2e8b57;
}
.tm-detail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px dashed #dbe4f0;
  line-height: 1.5;
}
.tm-detail-close input {
  flex: 1 1 90px;
  min-width: 60px;
  height: 26px;
  padding: 0 6px;
}
.tm-toggle-closed {
  align-self: flex-start;
}
</style>
