<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { Account } from "./sim/model";
import type { Quote } from "./quotes";
import { fetchKline } from "./kline";
import CmsLoginSettings from "./CmsLoginSettings.vue";
import {
  CMS_STATUS_EVENT,
  cmsCancelOrder,
  cmsPlaceOrder,
  cmsQueryCapitalAndHolding,
  cmsQueryCancelableOrders,
  cmsQueryTodayDeals,
  cmsQueryTodayEntrusts,
  getCmsConnectionStatus,
  inspectCmsCookie,
  loadCmsBrokerConfig,
  publishCmsConnectionStatus,
  saveCmsBrokerConfig,
  writeCmsFileLog,
  type CmsBrokerConfig,
} from "./sim/cmsBroker";

const props = defineProps<{
  account: Account;
  quotes: Record<string, Quote>;
  active?: boolean;
  subTab?: "trade" | "login";
}>();

const emit = defineEmits<{
  (e: "update:subTab", value: "trade" | "login"): void;
}>();

const pageTab = computed<"trade" | "login">({
  get: () => props.subTab ?? "trade",
  set: (v) => emit("update:subTab", v),
});

const config = reactive<CmsBrokerConfig>(loadCmsBrokerConfig());
const busy = ref(false);
const connected = ref(false);
const statusText = ref("点击“查询资金与持仓”检查当前招商证券实盘连接状态");

const availableCash = ref("—");
const totalAsset = ref("—");
const holdings = ref<Array<Record<string, unknown>>>([]);
const cancelableOrders = ref<Array<Record<string, unknown>>>([]);
const todayEntrusts = ref<Array<Record<string, unknown>>>([]);
const todayDeals = ref<Array<Record<string, unknown>>>([]);
const logs = ref<string[]>([]);

const activeTab = ref<"holdings" | "cancelable" | "entrusts" | "deals" | "logs">("holdings");

const securityOptions = computed(() =>
  Object.values(props.account.securities).map((s) => ({
    id: s.code,
    fullId: `${s.market}${s.code}`,
    label: `${s.name} (${s.code})`,
  })),
);

function normalizeSecurityId(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (/^(sh|sz)\d{6}$/.test(cleaned)) return cleaned;
  const digits = cleaned.replace(/\D/g, "").slice(0, 6);
  if (digits.length !== 6) return "";
  const isSz = /^(0|2|3|15|16|18)/.test(digits);
  return `${isSz ? "sz" : "sh"}${digits}`;
}

const initialCode = (
  securityOptions.value[0]?.id ||
  props.account.selectedId.replace(/^(sh|sz)/i, "") ||
  "510300"
).slice(0, 6);
const orderSecurityId = ref(initialCode);
const orderPrice = ref("");
const orderQuantity = ref("100");

const cookieInfo = computed(() => inspectCmsCookie(config.cookie));

function nowText(): string {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function appendLog(line: string) {
  logs.value = [`[${nowText()}] ${line}`, ...logs.value].slice(0, 50);
  const level = /失败|异常|错误/.test(line) ? "ERROR" : "INFO";
  writeCmsFileLog("TRADE", line, undefined, level);
}

function syncCookie(updated?: string, refreshedKeys?: string[]) {
  let changed = false;
  if (updated && updated !== config.cookie) {
    config.cookie = updated;
    changed = true;
  }
  if (changed || (refreshedKeys && refreshedKeys.length > 0)) {
    saveCmsBrokerConfig({ ...config });
    if (refreshedKeys && refreshedKeys.length > 0) {
      appendLog(`响应返回新 Cookie 并已落盘：${refreshedKeys.join(", ")}`);
    }
  }
}

function syncStatusHeader() {
  publishCmsConnectionStatus({
    enabled: config.enabled,
    connected: config.enabled && connected.value,
    brokerName: "招商证券",
    fundAccount: config.fundAccount,
  });
}

let priceLookupSeq = 0;

async function fillLatestPrice(fallbackToKline = true) {
  const fullId = normalizeSecurityId(orderSecurityId.value);
  if (!fullId) return;
  const q = props.quotes[fullId];
  if (q?.latest) {
    orderPrice.value = q.latest;
    return;
  }
  const matchedHolding = holdings.value.find(
    (h) => String(h.zqdm ?? "").trim() === fullId.slice(2),
  );
  if (matchedHolding?.xj != null && String(matchedHolding.xj) !== "") {
    orderPrice.value = String(matchedHolding.xj);
    return;
  }
  if (!fallbackToKline) return;
  const seq = ++priceLookupSeq;
  try {
    const bars = await fetchKline(fullId.slice(0, 2), fullId.slice(2), "5", { limit: 2 });
    if (seq !== priceLookupSeq) return;
    const last = bars[bars.length - 1];
    if (last?.price) orderPrice.value = String(last.price);
  } catch {
    /* 拉取最新价失败时保留用户手动输入。 */
  }
}

watch(orderSecurityId, (val) => {
  if (normalizeSecurityId(val)) {
    void fillLatestPrice(true);
  }
});

async function queryCapitalAndHoldings() {
  busy.value = true;
  statusText.value = "正在查询资金与持仓…";
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const res = await cmsQueryCapitalAndHolding({ ...config });
    syncCookie(res.updatedCookie, res.refreshedCookieKeys);
    connected.value = res.ok;
    if (res.ok) {
      availableCash.value = res.availableCash ?? "—";
      totalAsset.value = res.totalAsset ?? "—";
      const raw = (res.raw ?? {}) as Record<string, unknown>;
      holdings.value = Array.isArray(raw.holding)
        ? (raw.holding as Array<Record<string, unknown>>)
        : Array.isArray(raw.gflist)
          ? (raw.gflist as Array<Record<string, unknown>>)
          : [];
      if (res.fundAccount && !config.fundAccount.trim()) config.fundAccount = res.fundAccount;
      if (res.shGdzh && !config.shGdzh.trim()) config.shGdzh = res.shGdzh;
      if (res.szGdzh && !config.szGdzh.trim()) config.szGdzh = res.szGdzh;
      saveCmsBrokerConfig({ ...config });
    }
    syncStatusHeader();
    statusText.value = res.message;
    appendLog(`资金持仓：${res.message}`);
  } catch (e) {
    connected.value = false;
    syncStatusHeader();
    statusText.value = e instanceof Error ? e.message : "查询资金与持仓失败";
    appendLog(`资金持仓失败：${statusText.value}`);
  } finally {
    busy.value = false;
  }
}

async function queryCancelable() {
  busy.value = true;
  statusText.value = "正在查询当日可撤委托…";
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const res = await cmsQueryCancelableOrders({ ...config });
    syncCookie(res.updatedCookie, res.refreshedCookieKeys);
    cancelableOrders.value = res.rows;
    activeTab.value = "cancelable";
    statusText.value = res.message;
    appendLog(`可撤委托：${res.message}`);
  } catch (e) {
    statusText.value = e instanceof Error ? e.message : "查询可撤委托失败";
    appendLog(`可撤委托失败：${statusText.value}`);
  } finally {
    busy.value = false;
  }
}

async function queryEntrusts() {
  busy.value = true;
  statusText.value = "正在查询今日委托…";
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const res = await cmsQueryTodayEntrusts({ ...config });
    syncCookie(res.updatedCookie, res.refreshedCookieKeys);
    todayEntrusts.value = res.rows;
    activeTab.value = "entrusts";
    statusText.value = res.message;
    appendLog(`今日委托：${res.message}`);
  } catch (e) {
    statusText.value = e instanceof Error ? e.message : "查询今日委托失败";
    appendLog(`今日委托失败：${statusText.value}`);
  } finally {
    busy.value = false;
  }
}

async function queryDeals() {
  busy.value = true;
  statusText.value = "正在查询今日成交…";
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const res = await cmsQueryTodayDeals({ ...config });
    syncCookie(res.updatedCookie, res.refreshedCookieKeys);
    todayDeals.value = res.rows;
    activeTab.value = "deals";
    statusText.value = res.message;
    appendLog(`今日成交：${res.message}`);
  } catch (e) {
    statusText.value = e instanceof Error ? e.message : "查询今日成交失败";
    appendLog(`今日成交失败：${statusText.value}`);
  } finally {
    busy.value = false;
  }
}

async function refreshActiveTab() {
  if (activeTab.value === "holdings") await queryCapitalAndHoldings();
  else if (activeTab.value === "cancelable") await queryCancelable();
  else if (activeTab.value === "entrusts") await queryEntrusts();
  else if (activeTab.value === "deals") await queryDeals();
}

const confirmModal = ref<{
  title: string;
  message: string;
  confirmText: string;
  onConfirm: () => void | Promise<void>;
} | null>(null);

function openConfirmModal(
  title: string,
  message: string,
  confirmText: string,
  onConfirm: () => void | Promise<void>,
) {
  confirmModal.value = { title, message, confirmText, onConfirm };
}

function runConfirmModal() {
  const modal = confirmModal.value;
  confirmModal.value = null;
  if (modal) void modal.onConfirm();
}

async function executeSubmitOrder(side: "buy" | "sell", code: string, price: string, qty: string) {
  const sideText = side === "buy" ? "买入" : "卖出";
  busy.value = true;
  statusText.value = `正在提交${sideText}委托…`;
  try {
    const res = await cmsPlaceOrder(
      { ...config },
      { side, securityId: code, price, quantity: qty },
    );
    syncCookie(res.updatedCookie, res.refreshedCookieKeys);
    statusText.value = res.message;
    appendLog(`测试${sideText}：${res.message}`);
    // 买入/卖出后自动执行一次查询，刷新资金持仓与当前页签内容
    await queryCapitalAndHoldings();
    if (activeTab.value !== "holdings" && activeTab.value !== "logs") {
      await refreshActiveTab();
    } else if (res.ok) {
      await queryCancelable();
    }
  } catch (e) {
    statusText.value = e instanceof Error ? e.message : `${sideText}委托失败`;
    appendLog(`测试${sideText}失败：${statusText.value}`);
  } finally {
    busy.value = false;
  }
}

async function submitOrder(side: "buy" | "sell") {
  Object.assign(config, loadCmsBrokerConfig());
  const code = normalizeSecurityId(orderSecurityId.value);
  const price = orderPrice.value.trim();
  const qty = orderQuantity.value.trim();
  const sideText = side === "buy" ? "买入" : "卖出";
  if (!code) {
    statusText.value = "请输入有效的 6 位证券代码（例如 510300、600519、000001）";
    return;
  }
  if (!config.enabled) {
    statusText.value = "请先在“招商证券 → 登录设置”中勾选启用招商实盘接口";
    return;
  }
  openConfirmModal(
    `提交真实${sideText}委托`,
    `确认向招商证券提交【真实${sideText}委托】？\n证券代码：${code}\n委托价格：${price}\n委托数量：${qty} 股`,
    `确认${sideText}`,
    () => executeSubmitOrder(side, code, price, qty),
  );
}

async function executeSubmitCancel(scdm: string | number, trimmedHth: string) {
  busy.value = true;
  statusText.value = `正在撤单（合同号 ${trimmedHth}）…`;
  try {
    const res = await cmsCancelOrder({ ...config }, { scdm, hth: trimmedHth });
    syncCookie(res.updatedCookie, res.refreshedCookieKeys);
    statusText.value = res.message;
    appendLog(`撤单：${res.message}`);
    if (res.ok) {
      if (activeTab.value === "entrusts") {
        await queryEntrusts();
      } else {
        await queryCancelable();
      }
    }
  } catch (e) {
    statusText.value = e instanceof Error ? e.message : "撤单失败";
    appendLog(`撤单失败：${statusText.value}`);
  } finally {
    busy.value = false;
  }
}

async function submitCancel(scdm: string | number, hth: string) {
  Object.assign(config, loadCmsBrokerConfig());
  const trimmedHth = hth.trim();
  if (!trimmedHth) {
    statusText.value = "请先输入合同号（hth）";
    return;
  }
  openConfirmModal(
    "确认撤单",
    `确认撤销招商证券委托？\n合同号：${trimmedHth}\n市场代码：${scdm}`,
    "确认撤单",
    () => executeSubmitCancel(scdm, trimmedHth),
  );
}

function pickHoldingForOrder(row: Record<string, unknown>) {
  const zqdm = String(row.zqdm ?? "").trim();
  if (!zqdm) return;
  orderSecurityId.value = zqdm;
  if (row.xj != null && String(row.xj) !== "") orderPrice.value = String(row.xj);
  else void fillLatestPrice(true);
}

function inferScdmFromRow(row: Record<string, unknown>): string {
  const raw = String(row.scdm ?? row.exchangeType ?? "").trim();
  if (raw === "1" || raw === "2") return raw;
  const code = String(row.stockCode ?? row.zqdm ?? "").trim();
  return /^(0|2|3|15|16|18)/.test(code) ? "2" : "1";
}

function isUnreportedEntrust(row: Record<string, unknown>): boolean {
  const status = String(row.entrustStatusName ?? row.wtzt ?? "").trim();
  return status.includes("未报");
}

function selectTab(tab: "holdings" | "cancelable" | "entrusts" | "deals" | "logs") {
  activeTab.value = tab;
  if (busy.value) return;
  if (tab === "holdings") void queryCapitalAndHoldings();
  else if (tab === "cancelable") void queryCancelable();
  else if (tab === "entrusts") void queryEntrusts();
  else if (tab === "deals") void queryDeals();
}

function onGlobalCmsStatus() {
  const wasConnected = connected.value;
  Object.assign(config, loadCmsBrokerConfig());
  connected.value = getCmsConnectionStatus().connected;
  if (!wasConnected && connected.value && props.active) {
    void loadInitialCmsTables();
  }
}

async function loadInitialCmsTables() {
  await queryCapitalAndHoldings();
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const cancelRes = await cmsQueryCancelableOrders({ ...config });
    syncCookie(cancelRes.updatedCookie, cancelRes.refreshedCookieKeys);
    cancelableOrders.value = cancelRes.rows;
    appendLog(`可撤委托：${cancelRes.message}`);
  } catch (e) {
    appendLog(`可撤委托查询失败：${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const entrustRes = await cmsQueryTodayEntrusts({ ...config });
    syncCookie(entrustRes.updatedCookie, entrustRes.refreshedCookieKeys);
    todayEntrusts.value = entrustRes.rows;
    appendLog(`今日委托：${entrustRes.message}`);
  } catch (e) {
    appendLog(`今日委托查询失败：${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    Object.assign(config, loadCmsBrokerConfig());
    const dealRes = await cmsQueryTodayDeals({ ...config });
    syncCookie(dealRes.updatedCookie, dealRes.refreshedCookieKeys);
    todayDeals.value = dealRes.rows;
    appendLog(`今日成交：${dealRes.message}`);
  } catch (e) {
    appendLog(`今日成交查询失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

watch(
  () => props.active,
  (isActive) => {
    if (!isActive) return;
    Object.assign(config, loadCmsBrokerConfig());
    connected.value = getCmsConnectionStatus().connected;
    if (config.enabled && (cookieInfo.value.hasCms1 || cookieInfo.value.hasSso)) {
      void loadInitialCmsTables();
    }
  },
);

onMounted(() => {
  window.addEventListener(CMS_STATUS_EVENT, onGlobalCmsStatus);
  connected.value = getCmsConnectionStatus().connected;
  void fillLatestPrice(true);
  if (props.active && config.enabled && (cookieInfo.value.hasCms1 || cookieInfo.value.hasSso)) {
    void loadInitialCmsTables();
  }
});

onBeforeUnmount(() => {
  window.removeEventListener(CMS_STATUS_EVENT, onGlobalCmsStatus);
});
</script>

<template>
  <section class="cms-test-page">
    <div class="cms-test-head">
      <div>
        <h2>招商证券</h2>
        <p class="cms-test-sub">
          状态：
          <strong :class="connected ? 'ok' : 'warn'">
            {{ connected ? "已连接招商证券" : config.enabled ? "未连接/待验证" : "未启用实盘" }}
          </strong>
          · 资金账号：{{ config.fundAccount || "—" }}
          · 沪A：{{ config.shGdzh || "—" }}
          · 深A：{{ config.szGdzh || "—" }}
          · 可用资金：<strong>{{ availableCash }}</strong>
          · 总资产：<strong>{{ totalAsset }}</strong>
        </p>
      </div>
      <div class="cms-test-actions">
        <button v-if="pageTab === 'trade'" type="button" :disabled="busy" @click="queryCapitalAndHoldings">
          刷新资金与持仓
        </button>
      </div>
    </div>

    <div class="cms-tabs" role="tablist" aria-label="招商证券分区">
      <button
        type="button"
        role="tab"
        :aria-selected="pageTab === 'trade'"
        :class="{ active: pageTab === 'trade' }"
        @click="pageTab = 'trade'"
      >
        实盘交易
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="pageTab === 'login'"
        :class="{ active: pageTab === 'login' }"
        @click="pageTab = 'login'"
      >
        登录设置
      </button>
    </div>

    <CmsLoginSettings
      v-show="pageTab === 'login'"
      :active="Boolean(active && pageTab === 'login')"
    />

    <div v-show="pageTab === 'trade'" class="cms-trade-wrap">
    <p class="cms-test-status">{{ statusText }}</p>

    <div class="cms-card cms-order-card">
      <h3>买入 / 卖出委托测试</h3>
      <div class="cms-form-row">
        <label>
          <span>快选自选证券</span>
          <select v-model="orderSecurityId" @change="() => void fillLatestPrice(true)">
            <option v-for="item in securityOptions" :key="item.fullId" :value="item.id">
              {{ item.label }}
            </option>
          </select>
        </label>
        <label>
          <span>证券代码（直接输 6 位数字）</span>
          <input v-model="orderSecurityId" placeholder="例如 510300 / 600519 / 000001" />
        </label>
      </div>
      <div class="cms-form-row">
        <label>
          <span>委托价格</span>
          <div class="cms-inline">
            <input v-model="orderPrice" inputmode="decimal" placeholder="例如 10.50" />
            <button type="button" @click="() => void fillLatestPrice(true)">填入现价</button>
          </div>
        </label>
        <label>
          <span>委托数量（100 整数倍）</span>
          <input v-model="orderQuantity" inputmode="numeric" placeholder="100" />
        </label>
      </div>
      <div class="cms-btn-row">
        <button
          type="button"
          class="btn-buy"
          :disabled="busy || !config.enabled"
          @click="submitOrder('buy')"
        >
          测试买入
        </button>
        <button
          type="button"
          class="btn-sell"
          :disabled="busy || !config.enabled"
          @click="submitOrder('sell')"
        >
          测试卖出
        </button>
      </div>
    </div>

    <div class="cms-card cms-tabs-card">
      <div class="cms-tabs">
        <button
          type="button"
          :class="{ active: activeTab === 'holdings' }"
          @click="selectTab('holdings')"
        >
          持仓明细 ({{ holdings.length }})
        </button>
        <button
          type="button"
          :class="{ active: activeTab === 'cancelable' }"
          @click="selectTab('cancelable')"
        >
          可撤委托 ({{ cancelableOrders.length }})
        </button>
        <button
          type="button"
          :class="{ active: activeTab === 'entrusts' }"
          @click="selectTab('entrusts')"
        >
          今日委托 ({{ todayEntrusts.length }})
        </button>
        <button
          type="button"
          :class="{ active: activeTab === 'deals' }"
          @click="selectTab('deals')"
        >
          今日成交 ({{ todayDeals.length }})
        </button>
        <button
          type="button"
          :class="{ active: activeTab === 'logs' }"
          @click="selectTab('logs')"
        >
          操作日志 ({{ logs.length }})
        </button>
      </div>

      <div v-if="activeTab === 'holdings'" class="cms-table-wrap">
        <table v-if="holdings.length" class="cms-table">
          <thead>
            <tr>
              <th>代码</th>
              <th>名称</th>
              <th>持仓</th>
              <th>可用</th>
              <th>成本价</th>
              <th>现价</th>
              <th>市值</th>
              <th>盈亏</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in holdings" :key="idx">
              <td>{{ row.zqdm ?? "—" }}</td>
              <td>{{ row.zqmc ?? "—" }}</td>
              <td>{{ row.zqye ?? "—" }}</td>
              <td>{{ row.kyye ?? "—" }}</td>
              <td>{{ row.cbj ?? "—" }}</td>
              <td>{{ row.xj ?? "—" }}</td>
              <td>{{ row.sz ?? "—" }}</td>
              <td>{{ row.fdyk ?? "—" }}</td>
              <td>
                <button type="button" @click="pickHoldingForOrder(row)">填入下单</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cms-empty">暂无持仓数据，请点击“查资金与持仓”</p>
      </div>

      <div v-else-if="activeTab === 'cancelable'" class="cms-table-wrap">
        <table v-if="cancelableOrders.length" class="cms-table">
          <thead>
            <tr>
              <th>合同号</th>
              <th>代码</th>
              <th>名称</th>
              <th>方向</th>
              <th>委托价</th>
              <th>委托量</th>
              <th>成交量</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in cancelableOrders" :key="idx">
              <td>{{ row.hth ?? row.entrustNo ?? "—" }}</td>
              <td>{{ row.zqdm ?? row.stockCode ?? "—" }}</td>
              <td>{{ row.zqmc ?? row.stockName ?? "—" }}</td>
              <td>{{ row.mmlb ?? row.mmbz ?? row.bsFlag ?? "—" }}</td>
              <td>{{ row.wtjg ?? row.entrustPrice ?? "—" }}</td>
              <td>{{ row.wtsl ?? row.entrustAmount ?? "—" }}</td>
              <td>{{ row.cjsl ?? row.dealAmount ?? "—" }}</td>
              <td>{{ row.wtzt ?? row.status ?? "—" }}</td>
              <td>
                <button
                  type="button"
                  class="btn-cancel-sm"
                  :disabled="busy"
                  @click="
                    submitCancel(
                      String(row.scdm ?? '1'),
                      String(row.hth ?? row.entrustNo ?? ''),
                    )
                  "
                >
                  撤单
                </button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cms-empty">当前无可撤委托</p>
      </div>

      <div v-else-if="activeTab === 'entrusts'" class="cms-table-wrap">
        <table v-if="todayEntrusts.length" class="cms-table">
          <thead>
            <tr>
              <th>合同号</th>
              <th>时间</th>
              <th>代码</th>
              <th>名称</th>
              <th>方向</th>
              <th>委托价</th>
              <th>委托量</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in todayEntrusts" :key="idx">
              <td>{{ row.entrustNo ?? row.hth ?? "—" }}</td>
              <td>{{ row.entrustTime ?? row.wtsj ?? "—" }}</td>
              <td>{{ row.stockCode ?? row.zqdm ?? "—" }}</td>
              <td>{{ row.stockName ?? row.zqmc ?? "—" }}</td>
              <td>{{ row.entrustBsName ?? row.bsName ?? row.mmlb ?? "—" }}</td>
              <td>{{ row.entrustPrice ?? row.wtjg ?? "—" }}</td>
              <td>{{ row.entrustNum ?? row.wtsl ?? "—" }}</td>
              <td>{{ row.entrustStatusName ?? row.wtzt ?? "—" }}</td>
              <td>
                <button
                  v-if="isUnreportedEntrust(row)"
                  type="button"
                  class="btn-cancel-sm"
                  :disabled="busy || !(row.entrustNo ?? row.hth)"
                  @click="
                    submitCancel(
                      inferScdmFromRow(row),
                      String(row.entrustNo ?? row.hth ?? ''),
                    )
                  "
                >
                  撤单
                </button>
                <span v-else>—</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cms-empty">暂无今日委托记录</p>
      </div>

      <div v-else-if="activeTab === 'deals'" class="cms-table-wrap">
        <table v-if="todayDeals.length" class="cms-table">
          <thead>
            <tr>
              <th>合同号</th>
              <th>成交时间</th>
              <th>代码</th>
              <th>名称</th>
              <th>方向</th>
              <th>成交价</th>
              <th>成交量</th>
              <th>成交金额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in todayDeals" :key="idx">
              <td>{{ row.entrustNo ?? row.hth ?? "—" }}</td>
              <td>{{ row.dealTime ?? row.cjsj ?? "—" }}</td>
              <td>{{ row.stockCode ?? row.zqdm ?? "—" }}</td>
              <td>{{ row.stockName ?? row.zqmc ?? "—" }}</td>
              <td>{{ row.entrustBsName ?? row.bsName ?? "—" }}</td>
              <td>{{ row.dealPrice ?? row.cjjg ?? "—" }}</td>
              <td>{{ row.dealNum ?? row.cjsl ?? "—" }}</td>
              <td>{{ row.dealBalance ?? row.cjje ?? "—" }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cms-empty">暂无今日成交记录</p>
      </div>

      <div v-else class="cms-logs-wrap">
        <ul v-if="logs.length" class="cms-logs">
          <li v-for="(line, idx) in logs" :key="idx">{{ line }}</li>
        </ul>
        <p v-else class="cms-empty">暂无操作日志</p>
      </div>
    </div>
    </div>
    <div
      v-if="confirmModal"
      class="cms-confirm-mask"
      @click.self="confirmModal = null"
    >
      <div class="cms-confirm-box" role="dialog" aria-modal="true">
        <h4>{{ confirmModal.title }}</h4>
        <p class="cms-confirm-msg">{{ confirmModal.message }}</p>
        <div class="cms-confirm-actions">
          <button type="button" @click="confirmModal = null">取消</button>
          <button type="button" class="btn-buy" @click="runConfirmModal">
            {{ confirmModal.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.cms-confirm-mask {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
}
.cms-confirm-box {
  background: #fff;
  border-radius: 10px;
  padding: 18px 20px;
  width: min(380px, 90vw);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.22);
}
.cms-confirm-box h4 {
  margin: 0 0 10px;
  font-size: 16px;
}
.cms-confirm-msg {
  margin: 0 0 16px;
  white-space: pre-line;
  font-size: 13px;
  line-height: 1.6;
  color: #334155;
}
.cms-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.cms-test-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  max-width: 1080px;
  padding: 12px 0 28px;
}
.cms-trade-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
  align-items: flex-start;
}
.cms-order-card {
  width: 100%;
  max-width: 700px;
  box-sizing: border-box;
}
.cms-tabs-card {
  width: fit-content;
  min-width: min(100%, 700px);
  max-width: 100%;
  box-sizing: border-box;
}
.cms-test-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--line, #e2e5ec);
  border-radius: 10px;
  background: var(--surface, #fff);
}
.cms-test-head h2 {
  margin: 0 0 4px;
  font-size: 16px;
}
.cms-test-sub {
  margin: 0;
  font-size: 13px;
  color: var(--muted, #5c6574);
}
.cms-test-sub .ok {
  color: #0d8a55;
}
.cms-test-sub .warn {
  color: #c25e00;
}
.cms-test-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.cms-test-status {
  margin: 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: #f5f7fb;
  font-size: 13px;
  color: #2f3a4c;
}
.cms-card {
  padding: 14px 16px;
  border: 1px solid var(--line, #e2e5ec);
  border-radius: 10px;
  background: var(--surface, #fff);
}
.cms-card h3 {
  margin: 0 0 12px;
  font-size: 14px;
}
.cms-form-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 320px));
  gap: 10px 16px;
  margin-bottom: 10px;
}
@media (max-width: 720px) {
  .cms-form-row {
    grid-template-columns: 1fr;
  }
}
.cms-form-row label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted, #5c6574);
}
.cms-form-row input,
.cms-form-row select {
  padding: 6px 8px;
  border: 1px solid var(--line, #d5dbe5);
  border-radius: 6px;
  font-size: 13px;
}
.cms-inline {
  display: flex;
  gap: 6px;
}
.cms-inline input {
  flex: 1;
  min-width: 0;
}
.cms-btn-row {
  display: flex;
  gap: 10px;
  margin-top: 10px;
}
.btn-buy {
  flex: 0 1 160px;
  min-width: 130px;
  padding: 8px 16px;
  border: none;
  border-radius: 6px;
  background: #d9383a;
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
.btn-sell {
  flex: 0 1 160px;
  min-width: 130px;
  padding: 8px 16px;
  border: none;
  border-radius: 6px;
  background: #1f6feb;
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
.btn-cancel-sm {
  padding: 3px 8px;
  border: 1px solid #d97706;
  border-radius: 4px;
  background: #fff7ed;
  color: #b45309;
  cursor: pointer;
}
.btn-buy:disabled,
.btn-sell:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.cms-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}
.cms-tabs button {
  padding: 6px 12px;
  border: 1px solid var(--line, #d5dbe5);
  border-radius: 6px;
  background: #f8fafc;
  cursor: pointer;
  font-size: 13px;
}
.cms-tabs button.active {
  background: #1f6feb;
  border-color: #1f6feb;
  color: #fff;
}
.cms-table-wrap {
  overflow-x: auto;
}
.cms-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.cms-table th,
.cms-table td {
  padding: 7px 10px;
  border-bottom: 1px solid #edf0f5;
  text-align: left;
  white-space: nowrap;
}
.cms-table th {
  color: var(--muted, #5c6574);
  font-weight: 600;
}
.cms-empty {
  margin: 12px 0;
  font-size: 13px;
  color: var(--muted, #6b7280);
}
.cms-logs {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.7;
}
</style>
