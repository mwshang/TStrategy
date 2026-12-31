<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import Decimal from "decimal.js";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Account, Security } from "./sim/model";
import { isDomesticTradingSession, shanghaiDate } from "./sim/model";
import { replay } from "./sim/ledger";
import {
  loadAutoTradeSettings,
  saveAutoTradeSettings,
  loadActivePeriod,
  saveActivePeriod,
  loadScopeParams,
  saveScopeParams,
  buildStrategyParamBackup,
  parseStrategyParamBackup,
  mergeStrategyParamBackup,
  resolveImportedPeriod,
  resolveImportedScopeParams,
  applyPeriodParams,
  periodParamsFrom,
  normalizeKlineLength,
  autoTradeDefaults,
  encodeRuleGroups,
  parseRuleGroups,
  parseGlobalRules,
  encodeGlobalRules,
  GLOBAL_RULE_KINDS,
  encodeExitGroups,
  parseExitGroups,
  ruleKindScope,
  type AutoTradeSettings,
  type RuleGroupConfig,
  type RuleDefConfig,
  type RuleKindConfig,
  type GlobalRuleKindConfig,
  type GlobalRuleDef,
  type GlobalSubRuleDef,
  type GlobalSubRuleKindConfig,
  isOpenCancelRule,
  type RuleScopeConfig,
  type ExitGroupConfig,
  type ExitRuleKindConfig,
} from "./sim/autoTradeSettings";
import {
  klinePeriodLabel,
  klineSourceLabel,
  klineSourceOrder,
  KLINE_PERIODS,
  KLINE_SOURCES,
  fetchKlineWithSource,
  type KlinePeriod,
  type KlineWindow,
} from "./kline";
import {
  runAutoT,
  barDayKey,
  formatTradeTime,
  stampResultTimes,
  cyclePairKey,
  removePairedCycles,
  positionExitPrice,
  positionProfitPrice,
  closeOpenLegAtPrice,
  setOpenExitPrices,
  customExitTouched,
  dropLastOpenBatch,
  parseTimeWindows,
  encodeTimeWindows,
  timeWindowLabel,
  type AutoTCheckpoint,
  type AutoTConfig,
  type AutoTResult,
  type BarDiagnostic,
  type PathSeriesItem,
  type PricePoint,
  type SimCycle,
  type TimeWindowText,
} from "./sim/autoT";
import { tuneAutoStrategy, tuneCurrentParams, type TuneResult } from "./sim/autoTune";
import {
  formatOpenTradeEmail,
  loadTradeEmailConfig,
  openTradeEmailKey,
  saveTradeEmailConfig,
  sendTradeEmail,
  type TradeEmailConfig,
} from "./sim/tradeEmail";
import {
  CMS_STATUS_EVENT,
  autoSolveCmsLoginCaptcha,
  cmsCancelOrder,
  cmsPlaceOrder,
  cmsQueryCapitalAndHolding,
  cmsQueryTodayDeals,
  cmsQueryTodayEntrusts,
  extractCmsWindowCookie,
  fetchCmsSmsWebhookStatus,
  fillCmsLoginCaptcha,
  clickCmsGetSmsWhenReady,
  fillCmsLoginForm,
  fillCmsLoginFormWhenReady,
  fillCmsSmsCode,
  getCmsConnectionStatus,
  inspectCmsCookie,
  keepAliveCmsLoginWindow,
  loadCmsBrokerConfig,
  openCmsLoginWindow,
  publishCmsConnectionStatus,
  recognizeCmsCaptcha,
  saveCmsBrokerConfig,
  type CmsBrokerConfig,
} from "./sim/cmsBroker";
import {
  closeManualTrade,
  deletedPairScope,
  loadDeletedPairKeys,
  loadManualTrades,
  manualDaysHeld,
  manualFloating,
  manualNowText,
  manualTradeMatchesMode,
  manualTradeToCycle,
  saveDeletedPairKeys,
  saveManualTrades,
  type ManualTrade,
} from "./sim/autoTradeManual";
import type { ChartData } from "./sim/chart";
import type { Quote } from "./quotes";
import AutoTTradeManager from "./AutoTTradeManager.vue";

const props = defineProps<{
  account: Account;
  symbol: string;
  quotes: Record<string, Quote>;
}>();

const emit = defineEmits<{
  (e: "open-broker-login"): void;
}>();

const settings = reactive<AutoTradeSettings>(loadAutoTradeSettings());
/** Unified composite rules; persisted split by 开仓 / 平仓 / 两者都适用. */
/** Unified composite rules; persisted split by 开仓 / 平仓 / 两者都适用. */
const ruleGroups = ref<RuleGroupConfig[]>([]);
const globalRuleRows = ref<GlobalRuleDef[]>([]);
/** Views: type=both appears in both panels and shares the same object. */
const groupRows = computed(() => ruleGroups.value.filter((g) => groupType(g) !== "exit"));
const exitGroupRows = computed(() => ruleGroups.value.filter((g) => groupType(g) !== "entry"));
const period = ref<KlinePeriod>(loadActivePeriod() as KlinePeriod);
const mode = ref<"backtest" | "live">("backtest");
const source = computed(() => (settings.klineProvider === "chart" ? "chart" : "kline"));
const running = ref(false);
const backtesting = ref(false);
const tuningMode = ref<"strategy" | "params" | null>(null);
const lastTuneKind = ref<"strategy" | "params">("strategy");
const tuning = computed(() => tuningMode.value !== null);
const tuneResult = ref<TuneResult | null>(null);
const liveStartedIds = ref<string[]>([]);
const status = ref("选择证券与参数后运行回测");
const error = ref("");
const exitPriceError = ref("");
const editingExitKey = ref("");
const exitStopDraft = ref("");
const exitTakeDraft = ref("");
const result = ref<AutoTResult | null>(null);
/** K-lines kept after a backtest for the forward/backward bar-stepping view. */
const backtestPoints = ref<PricePoint[]>([]);
const stepIndex = ref(0);
const chartLoading = ref(false);
const LEFT_WIDTH_KEY = "t-calculator.autotrade.left-width.v1";
function loadLeftWidth(): number {
  try {
    const n = Number(localStorage.getItem(LEFT_WIDTH_KEY));
    return Number.isFinite(n) && n >= 260 && n <= 900 ? n : 320;
  } catch {
    return 320;
  }
}
const gridEl = ref<HTMLElement | null>(null);
const leftWidth = ref(loadLeftWidth());
const showBasics = ref(false);
const showRules = ref(false);
const showGlobalRules = ref(false);
const showExitRules = ref(false);
const showDemoParams = ref(false);
const showEmailSettings = ref(false);
const emailConfig = reactive<TradeEmailConfig>(loadTradeEmailConfig());
const emailSending = ref(false);
const emailStatus = ref("");
const sentOpenEmailKeys = new Set<string>();
watch(emailConfig, () => saveTradeEmailConfig({ ...emailConfig }), { deep: true });

const leftPanelTab = ref<"strategy" | "broker">("strategy");
const showCmsBroker = ref(true);
const cmsConfig = reactive<CmsBrokerConfig>(loadCmsBrokerConfig());
const cmsBusy = ref(false);
const cmsConnected = ref(false);
const cmsStatus = ref("");
const cmsLogs = ref<string[]>([]);
const cmsCaptchaAnswer = ref("");
const cmsLoginPassword = ref("");
const cmsSmsInput = ref("");
const cmsSmsWebhookUrl = ref("");
const cmsLastKeepAliveAt = ref("");
let cmsKeepAliveTimer: ReturnType<typeof setTimeout> | undefined;
let cmsSmsPollTimer: ReturnType<typeof setInterval> | undefined;
let lastSeenSmsStamp = "";
const sentCmsOrderKeys = new Set<string>();
const cmsCookieInfo = computed(() => inspectCmsCookie(cmsConfig.cookie));
const cmsLoggedInReady = computed(
  () => cmsConfig.enabled && (cmsCookieInfo.value.hasCms1 || cmsCookieInfo.value.hasSso),
);
watch(cmsConfig, () => saveCmsBrokerConfig({ ...cmsConfig }), { deep: true });
function syncCmsFromGlobalEvent() {
  Object.assign(cmsConfig, loadCmsBrokerConfig());
  cmsConnected.value = getCmsConnectionStatus().connected;
}

async function autoConnectCmsWithSavedCookie(triggerLabel: string) {
  if (!cmsConfig.enabled) {
    cmsConnected.value = false;
    return;
  }
  const snap = inspectCmsCookie(cmsConfig.cookie);
  if (!snap.hasCms1 && !snap.hasSso && !snap.hasCmsToken) {
    cmsConnected.value = false;
    return;
  }
  if (cmsBusy.value) return;
  cmsBusy.value = true;
  cmsStatus.value = `${triggerLabel}：正在使用上次保存的 Cookie 自动连接招商证券…`;
  try {
    const res = await cmsQueryCapitalAndHolding({ ...cmsConfig });
    applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
    if (res.ok) {
      cmsConnected.value = true;
      if (res.fundAccount && !cmsConfig.fundAccount.trim()) cmsConfig.fundAccount = res.fundAccount;
      if (res.shGdzh && !cmsConfig.shGdzh.trim()) cmsConfig.shGdzh = res.shGdzh;
      if (res.szGdzh && !cmsConfig.szGdzh.trim()) cmsConfig.szGdzh = res.szGdzh;
      saveCmsBrokerConfig({ ...cmsConfig });
      cmsLastKeepAliveAt.value = manualNowText();
      cmsStatus.value = `已自动连接招商证券 · ${res.message}`;
      appendCmsLog(cmsStatus.value);
    } else {
      cmsConnected.value = false;
      cmsStatus.value = `上次 Cookie 已失效（${res.message}），请重新打开招商登录页登录`;
      appendCmsLog(cmsStatus.value);
    }
  } catch (e) {
    cmsConnected.value = false;
    cmsStatus.value = `自动连接失败：${e instanceof Error ? e.message : String(e)}`;
    appendCmsLog(cmsStatus.value);
  } finally {
    cmsBusy.value = false;
  }
}

watch(
  () => cmsConfig.enabled,
  (enabled) => {
    if (enabled) {
      void autoConnectCmsWithSavedCookie("勾选启用");
    } else {
      cmsConnected.value = false;
    }
  },
);

function appendCmsLog(line: string) {
  cmsLogs.value = [`[${manualNowText()}] ${line}`, ...cmsLogs.value].slice(0, 100);
}

function applyCmsUpdatedCookie(updated?: string, refreshedKeys?: string[]) {
  let changed = false;
  if (updated && updated !== cmsConfig.cookie) {
    cmsConfig.cookie = updated;
    changed = true;
  }
  if (changed || (refreshedKeys && refreshedKeys.length > 0)) {
    saveCmsBrokerConfig({ ...cmsConfig });
    if (refreshedKeys && refreshedKeys.length > 0) {
      appendCmsLog(`响应返回新 Cookie 并已落盘：${refreshedKeys.join(", ")}`);
    }
  }
}

function stopCmsKeepAliveTimer() {
  if (cmsKeepAliveTimer) {
    clearTimeout(cmsKeepAliveTimer);
    cmsKeepAliveTimer = undefined;
  }
}

function stopCmsSmsPollTimer() {
  if (cmsSmsPollTimer) {
    clearInterval(cmsSmsPollTimer);
    cmsSmsPollTimer = undefined;
  }
}

async function runCmsAutoKeepAliveTick() {
  if (!cmsLoggedInReady.value || !cmsConfig.autoKeepAlive || cmsBusy.value) return;
  try {
    const snap = await keepAliveCmsLoginWindow();
    cmsConfig.cookie = snap.cookie;
    if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
    saveCmsBrokerConfig({ ...cmsConfig });
    cmsLastKeepAliveAt.value = manualNowText();
    appendCmsLog(`自动保活刷新成功（浏览器全量 Cookie ${snap.cookieNames.length}项）`);
  } catch {
    try {
      const res = await cmsQueryCapitalAndHolding({ ...cmsConfig });
      applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
      if (res.ok) {
        cmsLastKeepAliveAt.value = manualNowText();
        appendCmsLog("自动保活心跳成功（接口会话已刷新）");
      } else {
        appendCmsLog(`自动保活警告：${res.message}`);
      }
    } catch (e) {
      appendCmsLog(`自动保活失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** 计算下一次保活刷新的随机等待毫秒数（基准分钟数的 70% ~ 130%，防固定频率被风控）。 */
function nextRandomKeepAliveDelayMs(): number {
  const mins = Math.max(1, Math.min(30, Math.round(Number(cmsConfig.keepAliveMinutes) || 5)));
  const factor = 0.7 + Math.random() * 0.6;
  return Math.max(45_000, Math.round(mins * 60 * 1000 * factor));
}

function scheduleNextCmsKeepAlive() {
  stopCmsKeepAliveTimer();
  if (!cmsLoggedInReady.value || !cmsConfig.autoKeepAlive) return;
  cmsKeepAliveTimer = setTimeout(async () => {
    await runCmsAutoKeepAliveTick();
    scheduleNextCmsKeepAlive();
  }, nextRandomKeepAliveDelayMs());
}

const CMS_DAILY_LOGIN_DATE_KEY = "t-calculator:cms-daily-login-date";
let cmsDailyLoginTimer: ReturnType<typeof setInterval> | null = null;
let cmsDailyLoginInFlight = false;

function stopCmsDailyLoginTimer() {
  if (cmsDailyLoginTimer) {
    clearInterval(cmsDailyLoginTimer);
    cmsDailyLoginTimer = null;
  }
}

function beijingDateParts(now = new Date()) {
  const bj = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60_000);
  const y = bj.getFullYear();
  const m = String(bj.getMonth() + 1).padStart(2, "0");
  const d = String(bj.getDate()).padStart(2, "0");
  return {
    dateKey: `${y}-${m}-${d}`,
    weekday: bj.getDay(), // 1..5 为周一至周五
    hour: bj.getHours(),
    minute: bj.getMinutes(),
  };
}

/** 交易日 09:00 自动执行：打开登录页自动填账号/手机号 -> 免Key识别图形验证码 -> 点击发送手机短信验证码 -> 轮询自动连接。 */
async function runCmsDailyAutoLoginIfDue() {
  if (!cmsConfig.autoDailyLogin || cmsDailyLoginInFlight || cmsConnected.value || cmsBusy.value) {
    return;
  }
  const { dateKey, weekday, hour, minute } = beijingDateParts();
  if (weekday < 1 || weekday > 5) return;
  // 09:00 ~ 09:30（开盘前窗口）内未触发过均自动弹出，避免晚几分钟开机/唤醒错过 5 分钟窗口
  if (hour !== 9 || minute > 30) return;
  try {
    if (localStorage.getItem(CMS_DAILY_LOGIN_DATE_KEY) === dateKey) return;
  } catch {
    /* ignore */
  }
  cmsDailyLoginInFlight = true;
  cmsBusy.value = true;
  cmsStatus.value = "已到交易日 09:00，正在自动打开招商登录页并发送手机验证码…";
  appendCmsLog(cmsStatus.value);
  try {
    const res = await openCmsLoginWindow({
      account: cmsConfig.fundAccount,
      password: cmsLoginPassword.value,
      phone: cmsConfig.loginPhone,
    });
    // 窗口成功弹出后再记录当日已触发，避免失败时当天不再重试
    try {
      localStorage.setItem(CMS_DAILY_LOGIN_DATE_KEY, dateKey);
    } catch {
      /* ignore */
    }
    await fillCmsLoginFormWhenReady({
      account: cmsConfig.fundAccount,
      password: cmsLoginPassword.value,
      phone: cmsConfig.loginPhone,
    });
    let captchaNote = "";
    try {
      const cap = await autoSolveCmsLoginCaptcha(cmsConfig);
      cmsCaptchaAnswer.value = cap.answer;
      captchaNote = cap.filled ? `，图形验证码已填(${cap.answer})` : "";
    } catch (e) {
      appendCmsLog(`09:00 图形验证码自动识别跳过：${e instanceof Error ? e.message : String(e)}`);
    }
    const smsRes = await clickCmsGetSmsWhenReady({
      account: cmsConfig.fundAccount,
      password: cmsLoginPassword.value,
      phone: cmsConfig.loginPhone,
    });
    cmsStatus.value = `09:00 自动登录：${res.message}${captchaNote}${smsRes.clickedSms ? "，已触发发送手机短信验证码" : "，请检查登录页获取短信按钮"}`;
    appendCmsLog(cmsStatus.value);
    startCmsLoginPollTimer();
  } catch (e) {
    cmsStatus.value = `09:00 自动登录失败：${e instanceof Error ? e.message : String(e)}`;
    appendCmsLog(cmsStatus.value);
  } finally {
    cmsBusy.value = false;
    cmsDailyLoginInFlight = false;
  }
}

// 定时登录与保活已迁至 CmsLoginSettings.vue（招商证券 → 登录设置），此处仅保留实盘下单/撤单/持仓追踪所需的同步状态。

async function refreshCmsSmsWebhookInfo() {
  const info = await fetchCmsSmsWebhookStatus();
  if (!info) return;
  cmsSmsWebhookUrl.value = info.webhookUrl;
  if (info.latest) {
    const stamp = `${info.latest.receivedAt}|${info.latest.code}`;
    if (stamp !== lastSeenSmsStamp) {
      lastSeenSmsStamp = stamp;
      cmsSmsInput.value = info.latest.code;
      const tip = `收到手机转发短信验证码 ${info.latest.code}（${info.latest.filled ? "已自动填入登录页" : "未检测到登录页输入框"}）`;
      cmsStatus.value = tip;
      appendCmsLog(tip);
    }
  }
}

watch([showCmsBroker, leftPanelTab], ([open, tab]) => {
  if (open && tab === "broker") {
    void refreshCmsSmsWebhookInfo();
    stopCmsSmsPollTimer();
    cmsSmsPollTimer = setInterval(() => void refreshCmsSmsWebhookInfo(), 2500);
  } else {
    stopCmsSmsPollTimer();
  }
});

async function handleFillCmsLoginForm(clickGetSms: boolean) {
  cmsBusy.value = true;
  try {
    const res = await fillCmsLoginForm({
      account: cmsConfig.fundAccount,
      password: cmsLoginPassword.value,
      phone: cmsConfig.loginPhone,
      clickGetSms,
    });
    const parts: string[] = [];
    if (res.filled.length) parts.push(`已自动填充：${res.filled.join(" / ")}`);
    if (clickGetSms) parts.push(res.clickedSms ? "已点击“获取验证码”" : "未点击获取验证码（请确认按钮可用）");
    cmsStatus.value = parts.length ? parts.join("；") : "未匹配到可见登录输入框，请先打开招商登录页";
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "自动填充登录表单失败";
  } finally {
    cmsBusy.value = false;
  }
}

async function handleFillCmsSmsCode() {
  cmsBusy.value = true;
  try {
    const res = await fillCmsSmsCode(cmsSmsInput.value);
    cmsSmsInput.value = res.code;
    cmsStatus.value = res.filled
      ? `已提取并自动填入短信验证码：${res.code}`
      : `已提取短信验证码 ${res.code}，但未找到可见短信输入框`;
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "填入短信验证码失败";
  } finally {
    cmsBusy.value = false;
  }
}

let cmsLoginPollTimer: ReturnType<typeof setInterval> | null = null;
let cmsLoginPollInFlight = false;

function stopCmsLoginPollTimer() {
  if (cmsLoginPollTimer) {
    clearInterval(cmsLoginPollTimer);
    cmsLoginPollTimer = null;
  }
}

/** 打开招商登录页后，后台每 3 秒静默检测浏览器是否已写入有效票据；直到真正连接成功才停止轮询，避免被 WebView2 残留的旧 Cookie 提前中断。 */
function startCmsLoginPollTimer() {
  stopCmsLoginPollTimer();
  const startedAt = Date.now();
  let lastTriedCookie = "";
  cmsLoginPollTimer = setInterval(async () => {
    if (cmsConnected.value || Date.now() - startedAt > 10 * 60 * 1000) {
      stopCmsLoginPollTimer();
      return;
    }
    if (cmsLoginPollInFlight || cmsBusy.value) return;
    cmsLoginPollInFlight = true;
    try {
      const snap = await extractCmsWindowCookie();
      if ((snap.hasCms1 || snap.hasSso) && snap.cookie && snap.cookie !== lastTriedCookie) {
        lastTriedCookie = snap.cookie;
        cmsConfig.cookie = snap.cookie;
        if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
        if (!cmsConfig.enabled) cmsConfig.enabled = true;
        await autoConnectCmsWithSavedCookie("检测到浏览器已登录");
        if (cmsConnected.value) {
          stopCmsLoginPollTimer();
        }
      }
    } catch {
      /* 浏览器尚未登录完成或暂未就绪，继续轮询。 */
    } finally {
      cmsLoginPollInFlight = false;
    }
  }, 3000);
}

async function handleOpenCmsLogin() {
  cmsBusy.value = true;
  cmsStatus.value = "正在打开招商登录页并自动填充账号与手机号…";
  try {
    const res = await openCmsLoginWindow({
      account: cmsConfig.fundAccount,
      password: cmsLoginPassword.value,
      phone: cmsConfig.loginPhone,
    });
    let fillNote = "";
    if (isTauri()) {
      // 桌面端登录窗口无法由外部直接读写，改为重试注入脚本，等待页面渲染后自动填入账号/手机号/密码
      void fillCmsLoginFormWhenReady({
        account: cmsConfig.fundAccount,
        password: cmsLoginPassword.value,
        phone: cmsConfig.loginPhone,
      }).then(() => appendCmsLog("桌面端登录窗口已尝试自动填充账号/手机号/密码"));
      fillNote = "；桌面端正在自动填充账号/手机号";
    }
    let captchaNote = "";
    try {
      const cap = await autoSolveCmsLoginCaptcha(cmsConfig);
      cmsCaptchaAnswer.value = cap.answer;
      captchaNote = cap.filled
        ? `；已自动识别并填入图形验证码：${cap.answer}`
        : `；图形验证码识别结果：${cap.answer}`;
    } catch (e) {
      /* 若当前已在交易页或验证码未加载完，跳过自动识别，但记录原因便于桌面端排查。 */
      appendCmsLog(`图形验证码自动识别跳过：${e instanceof Error ? e.message : String(e)}`);
    }
    cmsStatus.value = `${res.message}${fillNote}${captchaNote}（登录成功后将自动检测并连接）`;
    appendCmsLog(cmsStatus.value);
    startCmsLoginPollTimer();
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "打开登录页失败";
  } finally {
    cmsBusy.value = false;
  }
}

async function handleReadCmsCookie() {
  cmsBusy.value = true;
  try {
    const snap = await extractCmsWindowCookie();
    cmsConfig.cookie = snap.cookie;
    if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
    if (snap.hasCms1) {
      if (!cmsConfig.enabled) cmsConfig.enabled = true;
      stopCmsLoginPollTimer();
      cmsBusy.value = false;
      await autoConnectCmsWithSavedCookie("读取登录 Cookie");
      return;
    }
    cmsStatus.value = `已读取 Cookie（${snap.cookieNames.length}项），未检测到完整 cms1/sso 票据，请先在独立浏览器登录提交后再读取`;
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "读取 Cookie 失败";
  } finally {
    cmsBusy.value = false;
  }
}

async function handleKeepAliveCmsCookie() {
  cmsBusy.value = true;
  cmsStatus.value = "正在刷新登录窗口并保活 Cookie…";
  try {
    const snap = await keepAliveCmsLoginWindow();
    cmsConfig.cookie = snap.cookie;
    if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
    cmsStatus.value = `已模拟切换交易页标签并刷新全量 Cookie（${snap.cookieNames.length}项）`;
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "刷新保活失败";
  } finally {
    cmsBusy.value = false;
  }
}

async function handleAutoSolveCmsCaptcha() {
  cmsBusy.value = true;
  cmsStatus.value = "正在自动截取登录页图形验证码并 OCR 识别…";
  try {
    const res = await autoSolveCmsLoginCaptcha(cmsConfig);
    cmsCaptchaAnswer.value = res.answer;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(res.answer).catch(() => {});
    }
    cmsStatus.value = `验证码识别结果：${res.answer}（原始：${res.rawText}，${res.filled ? "已自动填入登录页" : "已复制到剪贴板"}）`;
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "自动识别验证码失败";
  } finally {
    cmsBusy.value = false;
  }
}

async function runCmsCaptchaOcrFromBase64(imageBase64: string) {
  cmsBusy.value = true;
  cmsStatus.value = "正在通过百度 OCR 识别图形验证码…";
  try {
    const res = await recognizeCmsCaptcha(cmsConfig, imageBase64);
    cmsCaptchaAnswer.value = res.answer;
    await fillCmsLoginCaptcha(res.answer).catch(() => {});
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(res.answer).catch(() => {});
    }
    cmsStatus.value = `验证码识别结果：${res.answer}（原始：${res.rawText}，已复制并尝试填入登录窗口）`;
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "图形验证码识别失败";
  } finally {
    cmsBusy.value = false;
  }
}

function handlePasteCmsCaptcha(event: ClipboardEvent) {
  const items = event.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (!file) continue;
      event.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          void runCmsCaptchaOcrFromBase64(reader.result);
        }
      };
      reader.readAsDataURL(file);
      return;
    }
  }
}

async function handleTestCmsConnection() {
  cmsBusy.value = true;
  cmsStatus.value = "正在同步登录 Cookie 并查询招商证券资金与持仓…";
  try {
    // 若登录窗口处于打开状态，测试连接前先自动同步一次最新 Cookie，避免误用旧票据
    try {
      const snap = await extractCmsWindowCookie();
      appendCmsLog(
        `同步登录窗口 Cookie：共 ${snap.cookieNames.length} 项（cms1=${snap.hasCms1 ? "有" : "无"}，sso=${snap.hasSso ? "有" : "无"}）`,
      );
      if ((snap.hasCms1 || snap.hasSso || snap.hasCmsToken) && snap.cookie) {
        cmsConfig.cookie = snap.cookie;
        if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
      }
    } catch (syncErr) {
      appendCmsLog(`未同步登录窗口 Cookie：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`);
    }
    const res = await cmsQueryCapitalAndHolding({ ...cmsConfig });
    applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
    if (res.ok) {
      cmsConnected.value = true;
      if (!cmsConfig.enabled) cmsConfig.enabled = true;
      if (res.fundAccount && !cmsConfig.fundAccount.trim()) cmsConfig.fundAccount = res.fundAccount;
      if (res.shGdzh && !cmsConfig.shGdzh.trim()) cmsConfig.shGdzh = res.shGdzh;
      if (res.szGdzh && !cmsConfig.szGdzh.trim()) cmsConfig.szGdzh = res.szGdzh;
      saveCmsBrokerConfig({ ...cmsConfig });
      cmsLastKeepAliveAt.value = manualNowText();
    } else {
      cmsConnected.value = false;
    }
    cmsStatus.value = res.message;
    appendCmsLog(res.message);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "查询资金与持仓失败";
    appendCmsLog(cmsStatus.value);
  } finally {
    cmsBusy.value = false;
  }
}

async function handleQueryCmsDeals() {
  cmsBusy.value = true;
  cmsStatus.value = "正在查询今日成交…";
  try {
    const res = await cmsQueryTodayDeals({ ...cmsConfig });
    applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
    cmsStatus.value = res.message;
    appendCmsLog(res.message);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "查询今日成交失败";
    appendCmsLog(cmsStatus.value);
  } finally {
    cmsBusy.value = false;
  }
}

const cmsConfirmDialog = ref<{
  title: string;
  message: string;
  confirmText: string;
  onConfirm: () => void;
} | null>(null);

function openCmsConfirm(title: string, message: string, confirmText: string, onConfirm: () => void) {
  cmsConfirmDialog.value = { title, message, confirmText, onConfirm };
}

function closeCmsConfirm() {
  cmsConfirmDialog.value = null;
}

function confirmCmsDialog() {
  const dlg = cmsConfirmDialog.value;
  cmsConfirmDialog.value = null;
  dlg?.onConfirm();
}

function toggleCmsAutoTrade(event: Event) {
  const input = event.target as HTMLInputElement;
  const checked = input.checked;
  if (checked) {
    // macOS WKWebView 中 window.confirm() 默认直接返回 false，改用应用内确认弹窗
    input.checked = false;
    cmsConfig.autoTrade = false;
    openCmsConfirm(
      "开启实时信号自动实盘下单",
      "开启“自动实盘下单”后，实时模式触发新开仓/平仓信号时将直接向招商证券提交真实委托！\n请确认已测试连接、核对股东账号及交易股数，是否开启？",
      "确认开启",
      () => {
        cmsConfig.autoTrade = true;
        saveCmsBrokerConfig({ ...cmsConfig });
        appendCmsLog("已开启实时信号自动实盘下单");
      },
    );
    return;
  }
  cmsConfig.autoTrade = false;
}

const CMS_LIVE_OPENED_POSITIONS_KEY = "t-calculator:cms-live-opened-positions";
const CMS_LIVE_ORDER_TRACKS_KEY = "t-calculator:cms-live-order-tracks";

type BrokerOrderStage = "pending" | "filled" | "cancelled";
interface BrokerOrderTrack {
  openKey: string;
  entrustNo: string;
  stage: BrokerOrderStage;
  filledPrice?: string;
  statusText?: string;
  submittedAt?: number;
}

function loadCmsLiveOpenedPositions(): Set<string> {
  try {
    const raw = localStorage.getItem(CMS_LIVE_OPENED_POSITIONS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === "string"));
    }
  } catch {
    /* ignore */
  }
  return new Set();
}

function loadCmsLiveOrderTracks(): Record<string, BrokerOrderTrack> {
  try {
    const raw = localStorage.getItem(CMS_LIVE_ORDER_TRACKS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as Record<string, BrokerOrderTrack>;
    }
  } catch {
    /* ignore */
  }
  return {};
}

const cmsLiveOpenedPositionKeys = ref<Set<string>>(loadCmsLiveOpenedPositions());
const cmsLiveOrderTracks = ref<Record<string, BrokerOrderTrack>>(loadCmsLiveOrderTracks());
let cmsEntrustPollTimer: ReturnType<typeof setInterval> | null = null;
let cmsEntrustPollInFlight = false;
let cmsOpenCancelTimer: ReturnType<typeof setInterval> | null = null;
let cmsOpenCancelInFlight = false;

function saveCmsLiveOpenedPositions() {
  try {
    localStorage.setItem(
      CMS_LIVE_OPENED_POSITIONS_KEY,
      JSON.stringify(Array.from(cmsLiveOpenedPositionKeys.value).slice(-200)),
    );
  } catch {
    /* ignore */
  }
}

function saveCmsLiveOrderTracks() {
  try {
    const entries = Object.entries(cmsLiveOrderTracks.value).slice(-200);
    localStorage.setItem(CMS_LIVE_ORDER_TRACKS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* ignore */
  }
}

function cmsPositionOpenKey(
  securityId: string,
  klinePeriod: string,
  openTime: string,
  openPrice: string,
  type: "forward" | "reverse",
  batch?: number,
): string {
  const base = `${securityId}|${klinePeriod}|${openTime}|${openPrice}|${type}`;
  return batch && batch > 1 ? `${base}|${batch}` : base;
}

function strategyBatchKeys(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
  fills?: { price: string }[];
}): string[] {
  const fills = row.fills?.length ? row.fills : [{ price: row.openPrice }];
  return fills.map((fill, index) =>
    cmsPositionOpenKey(
      settings.securityId,
      period.value,
      row.openTime,
      index === 0 ? row.openPrice : fill.price,
      row.type,
      index + 1,
    ),
  );
}

function markPositionOpenedByBroker(openKey: string, entrustNo = "") {
  const next = new Set(cmsLiveOpenedPositionKeys.value);
  next.add(openKey);
  cmsLiveOpenedPositionKeys.value = next;
  saveCmsLiveOpenedPositions();

  // 有合同号时先进入「委托中(pending)」，等券商今日委托/今日成交确认后再转为「已成交(filled)」
  const nextTracks = { ...cmsLiveOrderTracks.value };
  nextTracks[openKey] = {
    openKey,
    entrustNo,
    stage: entrustNo ? "pending" : "filled",
    statusText: entrustNo ? "委托已报，待成交" : "已提交",
    submittedAt: Date.now(),
  };
  cmsLiveOrderTracks.value = nextTracks;
  saveCmsLiveOrderTracks();
  if (entrustNo) {
    startCmsEntrustPollTimer();
    startCmsOpenCancelTimer();
  }
}

function unmarkPositionOpenedByBroker(openKey: string) {
  if (cmsLiveOpenedPositionKeys.value.has(openKey)) {
    const next = new Set(cmsLiveOpenedPositionKeys.value);
    next.delete(openKey);
    cmsLiveOpenedPositionKeys.value = next;
    saveCmsLiveOpenedPositions();
  }
}

function getBrokerOrderTrack(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
  fills?: { price: string }[];
}): BrokerOrderTrack | null {
  if (row.fills?.length) return strategyOrderTrack(row);
  const openKey = cmsPositionOpenKey(
    settings.securityId,
    period.value,
    row.openTime,
    row.openPrice,
    row.type,
  );
  return cmsLiveOrderTracks.value[openKey] ?? null;
}

function strategyOrderTrack(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
  fills?: { price: string }[];
}): BrokerOrderTrack | null {
  const tracks = strategyBatchKeys(row)
    .map((key) => cmsLiveOrderTracks.value[key])
    .filter((track): track is BrokerOrderTrack => !!track);
  return tracks.find((track) => track.stage === "pending") ?? tracks[0] ?? null;
}

function isBrokerOpenedRow(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
  fills?: { price: string }[];
}): boolean {
  return strategyBatchKeys(row).some((key) => cmsLiveOpenedPositionKeys.value.has(key));
}

function isBrokerPendingRow(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
}): boolean {
  return getBrokerOrderTrack(row)?.stage === "pending";
}

async function cancelPendingBrokerRow(row: OpenPositionRow) {
  const track = getBrokerOrderTrack(row);
  if (!track || track.stage !== "pending" || !track.entrustNo) return;
  const scdm: "1" | "2" = settings.securityId.toLowerCase().startsWith("sz") ? "2" : "1";
  cmsBusy.value = true;
  try {
    const res = await cmsCancelOrder(
      { ...cmsConfig },
      { scdm, hth: track.entrustNo },
    );
    applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
    cmsStatus.value = `撤单（合同号 ${track.entrustNo}）：${res.message}`;
    appendCmsLog(cmsStatus.value);
    if (res.ok) {
      applyCancelledOpenTrack(track, "已撤单");
      status.value = `已撤单（合同号 ${track.entrustNo}）`;
    } else {
      error.value = res.message || "撤单失败";
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : "撤单请求失败";
  } finally {
    cmsBusy.value = false;
  }
}

/** 仅当该仓位由券商实盘开仓且已确认成交（非委托中/已撤单）时，才允许提交券商实盘平仓。 */
function isBrokerFilledRow(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
  fills?: { price: string }[];
}): boolean {
  if (!isBrokerOpenedRow(row)) return false;
  return strategyBatchKeys(row).every((key) => {
    if (!cmsLiveOpenedPositionKeys.value.has(key)) return false;
    const track = cmsLiveOrderTracks.value[key];
    return !track || track.stage === "filled";
  });
}

function brokerChannelBadge(row: {
  openTime: string;
  openPrice: string;
  type: "forward" | "reverse";
}): { text: string; bg: string; color: string; title: string } {
  const track = getBrokerOrderTrack(row);
  if (track?.stage === "pending") {
    return {
      text: "委托中",
      bg: "#fff3e0",
      color: "#c25e00",
      title: `券商委托合同号 ${track.entrustNo || "—"}（${track.statusText || "等待成交"}），成交后自动转为持仓`,
    };
  }
  if (track?.stage === "cancelled") {
    return {
      text: "已撤单",
      bg: "#f1f5f9",
      color: "#64748b",
      title: `券商委托合同号 ${track.entrustNo || "—"} 已撤单/废单，不参与实盘平仓`,
    };
  }
  if (isBrokerOpenedRow(row)) {
    return {
      text: "券商已成",
      bg: "#e6f6ee",
      color: "#0d8a55",
      title: track?.entrustNo
        ? `券商已成交（合同号 ${track.entrustNo}${track.filledPrice ? `，成交价 ${track.filledPrice}` : ""}）`
        : "券商实盘开仓",
    };
  }
  return {
    text: "模拟实盘",
    bg: "#eef2f7",
    color: "#5c6b7a",
    title: "模拟盘开仓，仅在模拟盘平仓，不向券商发单",
  };
}

function stopCmsEntrustPollTimer() {
  if (cmsEntrustPollTimer) {
    clearInterval(cmsEntrustPollTimer);
    cmsEntrustPollTimer = null;
  }
}

function stopCmsOpenCancelTimer() {
  if (cmsOpenCancelTimer) {
    clearInterval(cmsOpenCancelTimer);
    cmsOpenCancelTimer = null;
  }
}

function openCancelRule(): Extract<GlobalSubRuleDef, { kind: "openCancel" }> | undefined {
  const fromRows = globalRuleRows.value
    .find((rule) => rule.kind === "entry")
    ?.rules?.find(isOpenCancelRule);
  if (fromRows) return fromRows;
  return parseGlobalRules(settings.globalRules)
    .find((rule) => rule.kind === "entry")
    ?.rules?.find(isOpenCancelRule);
}

function openCancelTimeoutMs(): number {
  const seconds = Number(openCancelRule()?.seconds ?? settings.openCancelSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return 30_000;
  return Math.round(seconds) * 1000;
}

function discardUnfilledStrategyOpen(track: BrokerOrderTrack) {
  const current = liveResult.value;
  const positions = current?.openPositions?.length
    ? current.openPositions
    : current?.openPosition
      ? [current.openPosition]
      : [];
  if (!current || !positions.length || !config.value || mode.value !== "live") return;
  const pos = positions.find((item) => strategyBatchKeys(item).includes(track.openKey));
  if (!pos) return;
  const keys = strategyBatchKeys(pos);
  const batchIndex = keys.indexOf(track.openKey);
  if (batchIndex < 0) return;
  if (batchIndex > 0) {
    const dropped = dropLastOpenBatch(current, config.value, pos.fills?.[batchIndex]?.price ?? "", batchIndex + 1);
    if (!dropped) return;
    liveResult.value = dropped;
    liveLastCommitted = true;
    persistLiveSession();
    return;
  }
  const next = closeOpenLegAtPrice(
    current,
    config.value,
    pos.openPrice,
    manualNowText(),
    "开仓超时撤单",
    pos.cycle,
  );
  if (!next) return;
  liveResult.value = next;
  liveLastCommitted = true;
  persistLiveSession();
}

function applyCancelledOpenTrack(track: BrokerOrderTrack, statusText: string) {
  const nextTracks = { ...cmsLiveOrderTracks.value };
  nextTracks[track.openKey] = {
    ...track,
    stage: "cancelled",
    statusText,
  };
  cmsLiveOrderTracks.value = nextTracks;
  saveCmsLiveOrderTracks();
  unmarkPositionOpenedByBroker(track.openKey);
  manualTrades.value = manualTrades.value.filter((trade) => {
    if (trade.closeTime) return true;
    const key = cmsPositionOpenKey(
      trade.securityId,
      period.value,
      trade.openTime,
      trade.openPrice,
      trade.direction,
    );
    return key !== track.openKey;
  });
  discardUnfilledStrategyOpen(track);
}

/** 开仓委托超过指定秒数仍未全部成交时，自动向券商撤单。 */
async function autoCancelTimedOutOpenOrders() {
  if (!openCancelRule()) return;
  if (!cmsConfig.enabled || !cmsConnected.value || cmsOpenCancelInFlight || cmsBusy.value || cmsEntrustPollInFlight)
    return;
  const timeoutMs = openCancelTimeoutMs();
  const now = Date.now();
  let stamped = false;
  const stampedTracks = { ...cmsLiveOrderTracks.value };
  for (const track of Object.values(stampedTracks)) {
    if (track.stage === "pending" && track.entrustNo && !track.submittedAt) {
      stampedTracks[track.openKey] = { ...track, submittedAt: now };
      stamped = true;
    }
  }
  if (stamped) {
    cmsLiveOrderTracks.value = stampedTracks;
    saveCmsLiveOrderTracks();
  }
  const due = Object.values(cmsLiveOrderTracks.value).filter((track) => {
    if (track.stage !== "pending" || !track.entrustNo) return false;
    const submittedAt = track.submittedAt ?? now;
    return now - submittedAt >= timeoutMs;
  });
  if (!due.length) {
    const stillPending = Object.values(cmsLiveOrderTracks.value).some(
      (t) => t.stage === "pending" && t.entrustNo,
    );
    if (!stillPending) stopCmsOpenCancelTimer();
    return;
  }
  cmsOpenCancelInFlight = true;
  try {
    await syncPendingCmsEntrusts();
    for (const track of due) {
      const latest = cmsLiveOrderTracks.value[track.openKey];
      if (!latest || latest.stage !== "pending" || !latest.entrustNo) continue;
      const submittedAt = latest.submittedAt ?? now;
      if (Date.now() - submittedAt < timeoutMs) continue;
      const scdm: "1" | "2" = settings.securityId.toLowerCase().startsWith("sz") ? "2" : "1";
      cmsBusy.value = true;
      try {
        const res = await cmsCancelOrder({ ...cmsConfig }, { scdm, hth: latest.entrustNo });
        applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
        const waited = Math.round((Date.now() - submittedAt) / 1000);
        if (res.ok) {
          applyCancelledOpenTrack(latest, "超时未成交已撤单");
          const tip = `开仓委托超过 ${Math.round(openCancelTimeoutMs() / 1000)} 秒未成交，已自动撤单（合同号 ${latest.entrustNo}，已等待 ${waited} 秒）`;
          cmsStatus.value = tip;
          status.value = tip;
          appendCmsLog(tip);
        } else {
          appendCmsLog(`开仓委托超时撤单失败（合同号 ${latest.entrustNo}）：${res.message || "撤单失败"}`);
        }
      } catch (e) {
        appendCmsLog(
          `开仓委托超时撤单失败（合同号 ${latest.entrustNo}）：${e instanceof Error ? e.message : String(e)}`,
        );
      } finally {
        cmsBusy.value = false;
      }
    }
  } finally {
    cmsOpenCancelInFlight = false;
  }
}

function startCmsOpenCancelTimer() {
  if (cmsOpenCancelTimer) return;
  cmsOpenCancelTimer = setInterval(() => void autoCancelTimedOutOpenOrders(), 1000);
}

/** 轮询券商今日委托与今日成交，将「委托中(pending)」的实盘单同步更新为「券商已成(filled)」或「已撤单(cancelled)」。 */
async function syncPendingCmsEntrusts() {
  if (!cmsConfig.enabled || !cmsConnected.value || cmsEntrustPollInFlight) return;
  const pending = Object.values(cmsLiveOrderTracks.value).filter(
    (t) => t.stage === "pending" && t.entrustNo,
  );
  if (!pending.length) {
    stopCmsEntrustPollTimer();
    stopCmsOpenCancelTimer();
    return;
  }
  cmsEntrustPollInFlight = true;
  try {
    const [entrustRes, dealRes] = await Promise.all([
      cmsQueryTodayEntrusts({ ...cmsConfig }).catch(() => null),
      cmsQueryTodayDeals({ ...cmsConfig }).catch(() => null),
    ]);
    if (entrustRes?.updatedCookie) {
      applyCmsUpdatedCookie(entrustRes.updatedCookie, entrustRes.refreshedCookieKeys);
    }
    const dealByHth = new Map<string, Record<string, unknown>>();
    for (const row of dealRes?.rows ?? []) {
      const hth = String(row.entrustNo ?? row.hth ?? "").trim();
      if (hth) dealByHth.set(hth, row);
    }
    const entrustByHth = new Map<string, Record<string, unknown>>();
    for (const row of entrustRes?.rows ?? []) {
      const hth = String(row.entrustNo ?? row.hth ?? "").trim();
      if (hth) entrustByHth.set(hth, row);
    }

    let changed = false;
    const nextTracks = { ...cmsLiveOrderTracks.value };
    for (const track of pending) {
      const dealRow = dealByHth.get(track.entrustNo);
      const entrustRow = entrustByHth.get(track.entrustNo);
      const stText = String(
        entrustRow?.entrustStatusName ?? entrustRow?.wtzt ?? entrustRow?.statusName ?? "",
      );
      if (dealRow || /已成|全部成交/.test(stText)) {
        const filledPrice = String(dealRow?.dealPrice ?? dealRow?.cjjg ?? "").trim() || undefined;
        nextTracks[track.openKey] = {
          ...track,
          stage: "filled",
          filledPrice,
          statusText: stText || "已成交",
        };
        changed = true;
        appendCmsLog(
          `券商委托已成交（合同号 ${track.entrustNo}${filledPrice ? ` @ ${filledPrice}` : ""}），已正式进入实盘持仓`,
        );
      } else if (/已撤|撤单|废单|无效/.test(stText)) {
        nextTracks[track.openKey] = {
          ...track,
          stage: "cancelled",
          statusText: stText,
        };
        applyCancelledOpenTrack(track, stText);
        const beforeCount = manualTrades.value.length;
        changed = true;
        appendCmsLog(
          `券商委托已撤单/未成（合同号 ${track.entrustNo}，状态：${stText}），${manualTrades.value.length < beforeCount ? "已从持仓中移除" : "已取消实盘持仓标记"}`,
        );
      } else if (stText && stText !== track.statusText) {
        nextTracks[track.openKey] = { ...track, statusText: stText };
        changed = true;
      }
    }
    if (changed) {
      cmsLiveOrderTracks.value = nextTracks;
      saveCmsLiveOrderTracks();
    }
    const stillPending = Object.values(cmsLiveOrderTracks.value).some(
      (t) => t.stage === "pending" && t.entrustNo,
    );
    if (!stillPending) {
      stopCmsEntrustPollTimer();
      stopCmsOpenCancelTimer();
    }
  } finally {
    cmsEntrustPollInFlight = false;
  }
}

function startCmsEntrustPollTimer() {
  if (cmsEntrustPollTimer) return;
  cmsEntrustPollTimer = setInterval(() => void syncPendingCmsEntrusts(), 5000);
}

watch(
  cmsConnected,
  (ok) => {
    if (ok && Object.values(cmsLiveOrderTracks.value).some((t) => t.stage === "pending")) {
      void syncPendingCmsEntrusts();
      startCmsEntrustPollTimer();
      startCmsOpenCancelTimer();
    }
  },
  { immediate: true },
);

async function executeCmsOrder(
  side: "buy" | "sell",
  price: string,
  quantity: string,
  sourceLabel: string,
  dedupKey?: string,
): Promise<{ ok: boolean; entrustNo?: string; message?: string }> {
  if (dedupKey) {
    if (sentCmsOrderKeys.has(dedupKey)) return { ok: false, message: "重复委托已拦截" };
    sentCmsOrderKeys.add(dedupKey);
  }
  cmsBusy.value = true;
  try {
    const res = await cmsPlaceOrder(
      { ...cmsConfig },
      { side, securityId: settings.securityId, price, quantity },
    );
    applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
    cmsStatus.value = `${sourceLabel}：${res.message}`;
    appendCmsLog(cmsStatus.value);
    if (!res.ok && cmsConfig.autoTrade && dedupKey) {
      cmsConfig.autoTrade = false;
      appendCmsLog("实盘自动下单异常，已自动关闭“自动实盘下单”开关（安全熔断）");
    }
    return { ok: res.ok, entrustNo: res.entrustNo, message: res.message };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    cmsStatus.value = `${sourceLabel}失败：${msg}`;
    appendCmsLog(cmsStatus.value);
    if (cmsConfig.autoTrade && dedupKey) {
      cmsConfig.autoTrade = false;
      appendCmsLog("实盘自动下单异常，已自动关闭“自动实盘下单”开关（安全熔断）");
    }
    return { ok: false, message: msg };
  } finally {
    cmsBusy.value = false;
  }
}

async function handleManualCmsOrder(side: "buy" | "sell") {
  const quote = props.quotes[settings.securityId];
  const price = quote?.latest || liveLatestBar.value?.close || "";
  const qty = settings.quantity;
  if (!price) {
    cmsStatus.value = "当前暂无最新行情价，无法发起手动实盘委托";
    return;
  }
  const sideText = side === "buy" ? "买入" : "卖出";
  openCmsConfirm(
    `提交真实${sideText}委托`,
    `确认向招商证券提交【真实${sideText}委托】？\n标的：${selected.value?.name || settings.securityId}（${settings.securityId}）\n价格：${price}\n数量：${qty} 股`,
    `确认${sideText}`,
    () => {
      void executeCmsOrder(side, price, qty, `手动${sideText}`);
    },
  );
}

async function triggerCmsAutoOpen(
  pos: NonNullable<AutoTResult["openPosition"]>,
  batch?: { price: string; quantity: string; index: number },
) {
  const batchIndex = batch?.index ?? 1;
  const openKey = cmsPositionOpenKey(
    settings.securityId,
    period.value,
    pos.openTime,
    batchIndex === 1 ? pos.openPrice : (batch?.price ?? pos.openPrice),
    pos.type,
    batchIndex,
  );
  const key = `cms-open|${openKey}`;
  if (restoringLive) {
    sentCmsOrderKeys.add(key);
    return;
  }
  if (mode.value !== "live" || !running.value || !cmsConfig.enabled || !cmsConfig.autoTrade) return;
  const side: "buy" | "sell" = pos.type === "forward" ? "buy" : "sell";
  const price = batchIndex === 1 ? pos.openPrice : (batch?.price ?? pos.openPrice);
  const quantity = batch?.quantity ?? pos.quantity;
  const res = await executeCmsOrder(side, price, quantity, batchIndex > 1 ? `券商实盘自动开仓第${batchIndex}批` : "券商实盘自动开仓", key);
  if (res.ok) {
    markPositionOpenedByBroker(openKey, res.entrustNo);
  }
}

async function triggerCmsAutoClose(cycle: AutoTResult["cycles"][number]) {
  const openKey = cmsPositionOpenKey(
    settings.securityId,
    period.value,
    cycle.openTime,
    cycle.openPrice,
    cycle.type,
  );
  const key = `cms-close|${settings.securityId}|${period.value}|${cycle.closeTime}|${cycle.closePrice}|${cycle.type}`;
  if (restoringLive) {
    sentCmsOrderKeys.add(key);
    return;
  }
  if (mode.value !== "live" || !running.value || !cmsConfig.enabled || !cmsConfig.autoTrade) return;
  // 严格执行「谁开仓、谁平仓」：且仅当券商已确认成交（非委托中/已撤单）时才发实盘平仓单
  if (!isBrokerFilledRow(cycle)) {
    const track = getBrokerOrderTrack(cycle);
    appendCmsLog(
      track?.stage === "pending"
        ? `跳过券商实盘平仓：开仓委托（合同号 ${track.entrustNo}）尚未成交，禁止反向平仓`
        : `跳过券商实盘平仓：仓位（${cycle.openTime} @ ${cycle.openPrice}）为模拟实盘开仓，仅执行模拟平仓`,
    );
    return;
  }
  const side: "buy" | "sell" = cycle.type === "forward" ? "sell" : "buy";
  const res = await executeCmsOrder(side, cycle.closePrice, cycle.quantity, "券商实盘自动平仓", key);
  if (res.ok) {
    for (const key of strategyBatchKeys(cycle)) unmarkPositionOpenedByBroker(key);
  }
}

async function notifyLiveOpenByEmail(pos: NonNullable<AutoTResult["openPosition"]>) {
  const key = openTradeEmailKey(
    settings.securityId,
    period.value,
    pos.openTime,
    pos.openPrice,
    pos.type,
  );
  if (restoringLive) {
    sentOpenEmailKeys.add(key);
    return;
  }
  if (mode.value !== "live" || !running.value || !emailConfig.enabled) return;
  if (sentOpenEmailKeys.has(key)) return;
  sentOpenEmailKeys.add(key);
  const take = pos.customTakeProfitPrice || nearestExitPrice(pos.openPrice, pos.type, "move");
  const stop = pos.customStopPrice || nearestExitPrice(pos.openPrice, pos.type, "stop");
  const { subject, body } = formatOpenTradeEmail({
    securityId: settings.securityId,
    securityName: selected.value?.name || settings.securityId,
    periodLabel: klinePeriodLabel(period.value),
    type: pos.type,
    quantity: pos.quantity,
    openTime: pos.openTime,
    openPrice: pos.openPrice,
    takeProfitPrice: take === "—" ? null : take,
    stopLossPrice: stop === "—" ? null : stop,
    reason: pos.openReason,
  });
  try {
    await sendTradeEmail({ ...emailConfig }, subject, body);
    emailStatus.value = `已发送开仓邮件（${pos.openTime} · ${pos.openPrice}）`;
  } catch (e) {
    emailStatus.value = `开仓邮件发送失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function sendTestTradeEmail() {
  emailSending.value = true;
  emailStatus.value = "正在发送测试邮件…";
  try {
    await sendTradeEmail(
      { ...emailConfig },
      "[T刻] 邮件通知测试",
      `这是一封来自 T刻 实时开仓通知的测试邮件。\n发送时间：${manualNowText()}\nSMTP：${emailConfig.smtpHost}:${emailConfig.smtpPort}`,
    );
    emailStatus.value = "测试邮件已发送，请检查收件箱";
  } catch (e) {
    emailStatus.value = e instanceof Error ? e.message : "测试邮件发送失败";
  } finally {
    emailSending.value = false;
  }
}
const strategyFileInput = ref<HTMLInputElement | null>(null);
const importSourceMode = ref<"auto" | "backtest" | "live">("auto");
const showTradeManager = ref(false);
/** Key of the sub-rule whose ? explanation is open; only one at a time. */
const explainedRuleKey = ref<string | null>(null);
const ruleHelpKey = (context: "entry" | "exit", gi: number, ri: number) =>
  `${context}:${gi}:${ri}`;
function toggleRuleHelp(key: string) {
  explainedRuleKey.value = explainedRuleKey.value === key ? null : key;
}
const seed = ref<{ price: string; volume?: string } | undefined>(undefined);
const dataWindow = ref<KlineWindow | null>(null);
const sessionEnds = ref<number[]>([]);

const securities = computed(() => props.account.securities);
const selected = computed(
  () =>
    securities.value.find((s) => s.id === settings.securityId) ??
    securities.value[0],
);
const quote = computed(() =>
  selected.value ? props.quotes[selected.value.id] : undefined,
);
const ledger = computed(() => replay(props.account));
const position = computed(() =>
  selected.value ? ledger.value.positions[selected.value.id] : undefined,
);
const fees = computed(() =>
  selected.value ? props.account.profiles[selected.value.asset] : null,
);

/**
 * 平仓浮度现在完全由「平仓规则」中的「达到涨跌幅度」规则决定。
 * 引擎仍需要一个全局 movePercent（用于盈利回落判定与旧路径），
 * 这里取平仓规则组里第一条浮度规则的阈值，避免出现隐藏参数。
 */
const effectiveMovePercent = computed(() => {
  for (const group of exitGroupRows.value)
    for (const rule of group.rules)
      if (rule.kind === "move" && rule.threshold && Number.isFinite(Number(rule.threshold)))
        return rule.threshold;
  return "1.5";
});

const config = computed<AutoTConfig | null>(() => {
  const s = selected.value;
  if (!s || !fees.value) return null;
  return {
    asset: s.asset,
    fees: fees.value,
    quantity: settings.quantity,
    baseQuantity: settings.baseQuantity,
    tradableQuantity: settings.tradableQuantity,
    cash: settings.cash,
    direction: settings.direction,
    rules: {
      change: false,
      changeThreshold: settings.changeThreshold,
      volume: false,
      volumeMultiple: settings.volumeMultiple,
      deviation: false,
      logic: "and",
      groups: ruleGroups.value,
      stop: settings.ruleStop === "1",
      stopPercent: settings.stopPercent,
      lateBars: settings.ruleLate === "1" ? Number(settings.lateBars) || 0 : 0,
      time: false,
    },
    deviation: settings.deviation,
    movePercent: effectiveMovePercent.value,
    maxCycles: Number(settings.maxCycles) || 0,
    openCooldownBars: (() => {
      const cooldown = Number(settings.openCooldownBars);
      return Number.isInteger(cooldown) && cooldown >= 0 ? cooldown : 1;
    })(),
    maxHoldBars: 0,
    forceCloseAtEnd: mode.value === "backtest",
    seed: seed.value,
    sessionEnds: sessionEnds.value,
    lastSessionOpen: dataWindow.value?.lastSessionComplete === false,
    entryWindows: settings.entryWindows,
    exitWindows: settings.exitWindows,
    globalEntry: globalComposite("entry"),
    globalExit: globalComposite("exit"),
    exitGroups: [],
    exitComposite: true,
    stagnation: {
      enabled: settings.ruleStagnation === "1",
      startBar: Number(settings.stagnationStartBar) || 1,
      bars: Number(settings.stagnationBars) || 3,
    },
  };
});

function fmt(value: string | number | null | undefined, digits = 2) {
  if (value == null) return "—";
  try {
    return new Decimal(value).toNumber().toLocaleString("zh-CN", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  } catch {
    return String(value);
  }
}
const tone = (value: string | null | undefined) =>
  value && new Decimal(value).gt(0)
    ? "gain"
    : value && new Decimal(value).lt(0)
      ? "loss"
      : "";

const ruleShortLabels: Record<RuleKindConfig, string> = {
  change: "涨跌", volume: "量倍数", deviation: "均价线偏离", time: "开仓时间",
  streak: "连续涨跌", deadline: "截止时间平仓", batchOpen: "分批开仓",
  move: "达到涨跌幅度", profit: "盈利", stop: "达到逆向止损", exitTime: "到达平仓时间",
  stagnation: "盈利回落平仓", hold: "时间止损（根）", holdDays: "时间平仓（天）",
};
const ruleOptionLabels: Record<GlobalSubRuleKindConfig, string> = {
  change: "单K线涨跌幅", volume: "成交量放大倍数", deviation: "均价线偏离",
  time: "时间窗口", streak: "连续涨跌（连X根 + 幅度）", deadline: "截止时间平仓（开仓用）",
  batchOpen: "分批开仓",
  move: "达到涨跌幅度（单股浮度）", profit: "盈利（开仓价起算）", stop: "逆向止损", exitTime: "到达平仓时间",
  stagnation: "盈利回落平仓", hold: "时间止损（根）", holdDays: "时间平仓（天，可过夜）",
  openCancel: "开仓委托超时未成交自动撤单",
};
const globalRuleLabels: Record<GlobalRuleKindConfig, string> = {
  entry: "全局开仓规则",
  exit: "平仓全局规则",
};
const ENTRY_KIND_OPTIONS: RuleKindConfig[] = ["change", "volume", "deviation", "time", "streak", "deadline", "batchOpen"];
const EXIT_KIND_OPTIONS: RuleKindConfig[] = ["move", "profit", "stop", "exitTime", "stagnation", "hold", "holdDays"];

function groupType(group: RuleGroupConfig): RuleScopeConfig {
  return group.type === "exit" || group.type === "both" ? group.type : "entry";
}
/** 子规则固有适用类型：仅平仓规则固定 exit，其余通用规则为 both。 */
function kindAllowedForGroup(kind: RuleKindConfig, type: RuleScopeConfig): boolean {
  // 截止时间平仓专用于开仓侧，只出现在开仓组合中。
  if (kind === "deadline" || kind === "batchOpen") return type === "entry";
  const scope = ruleKindScope(kind);
  if (type === "both") return scope === "both";
  return scope === "both" || scope === type;
}
/** 组合规则可选子规则：开仓只显示通用规则；平仓显示通用 + 仅平仓；两者都适用只显示通用规则。 */
function kindsForGroup(group: RuleGroupConfig): RuleKindConfig[] {
  const type = groupType(group);
  const batchTaken = ruleGroups.value.some(
    (item) => item !== group && item.rules.some((rule) => rule.kind === "batchOpen"),
  );
  return [...ENTRY_KIND_OPTIONS, ...EXIT_KIND_OPTIONS].filter((kind) =>
    kindAllowedForGroup(kind, type) && (kind !== "batchOpen" || !batchTaken || group.rules.some((rule) => rule.kind === "batchOpen")),
  );
}
/** 子规则不再单独设置类型：清理不适用于当前组合类型的子规则并去掉遗留 type。 */
function sanitizeGroupRules(group: RuleGroupConfig) {
  const allowed = new Set(kindsForGroup(group));
  const kept = group.rules.filter((rule) => allowed.has(rule.kind));
  for (const rule of kept) delete rule.type;
  if (!kept.length) kept.push(newRule(groupType(group) === "exit" ? "move" : "change"));
  group.rules = kept;
}
function ruleIsTime(rule: { kind: string }): boolean {
  return rule.kind === "time" || rule.kind === "exitTime";
}
function ruleThresholdHint(rule: GlobalSubRuleDef): string {
  if (isOpenCancelRule(rule))
    return "从提交开仓委托开始计时。超时仍未全部成交则自动撤单。";
  if (rule.kind === "change")
    return "单根涨跌幅阈值，单位%。正T看盘中最低价相对上一收盘的跌幅，反T看最高价涨幅；触及后按触发价开仓。";
  if (rule.kind === "volume")
    return "当根成交量相对上一根的倍数。单独使用时还要求当根K线方向正确。";
  if (rule.kind === "deviation")
    return "价格偏离均价线的幅度，单位%。正T要求低于均价线，反T要求高于均价线。";
  if (rule.kind === "move")
    return "持仓浮盈达到该百分比即止盈。盘中触及目标价按目标价成交；开仓当根也可以止盈。";
  if (rule.kind === "profit")
    return "从开仓价起算，扣费后的净盈亏达到该百分比即平仓。正T看卖出价，反T看回补价。只用于平仓。";
  if (rule.kind === "stop")
    return "逆向止损浮度，单位%。正T跌破开仓价该比例、反T涨破开仓价该比例时止损。默认 1%。";
  return "该子规则的判断阈值。";
}

function ruleParamLabel(rule: GlobalSubRuleDef): string {
  if (isOpenCancelRule(rule)) return "未成交秒数";
  if (rule.kind === "volume") return "倍数";
  if (rule.kind === "streak") return "幅度 %";
  if (rule.kind === "holdDays") return "天数";
  if (rule.kind === "move" || rule.kind === "stop") return "浮度 %";
  if (rule.kind === "profit") return "盈利 %";
  return "阈值 %";
}
/** 子规则参数输入框按内容长度自适应，最短 60px。 */
function paramInputWidth(value: unknown): string {
  const text = String(value ?? "");
  const units = [...text].reduce((n, ch) => n + (/[^\x00-\xff]/.test(ch) ? 13 : 8), 0);
  return `${Math.max(60, 22 + units)}px`;
}
/** 组名/子规则名可重命名；未命名时默认取子规则名的组合。 */
function ruleShortName(rule: RuleDefConfig, context: "entry" | "exit" = "entry"): string {
  if (rule.name?.trim()) return rule.name.trim();
  switch (rule.kind) {
    case "time":
      return context === "exit" ? "平仓时间" : "开仓时间";
    case "exitTime":
      return "平仓时间";
    case "streak":
      return `连续涨跌${rule.threshold ?? ""}%/${rule.bars ?? 3}根`;
    case "stagnation":
      return `盈利回落${rule.bars ?? 3}根`;
    case "hold":
      return `时间止损${rule.bars ?? 4}根`;
    case "holdDays":
      return `时间平仓${rule.bars ?? 5}天`;
    case "deadline":
      return `截止时间${rule.deadline ?? "14:45"}`;
    case "batchOpen":
      return `分批开仓${rule.bars ?? 2}次${rule.merge === false ? "不合批" : "合批"}`;
    case "move":
      return `达到涨跌幅度${rule.threshold ?? ""}%`;
    case "profit":
      return `盈利${rule.threshold ?? ""}%`;
    case "stop":
      return `达到逆向止损${rule.threshold ?? ""}%/${rule.cooldownBars ?? 2}根冷却`;
    default:
      return `${ruleShortLabels[rule.kind]}${rule.threshold ?? ""}`;
  }
}
function ruleDefLabel(rule: RuleDefConfig, context: "entry" | "exit" = "entry"): string {
  const custom = rule.name?.trim();
  switch (rule.kind) {
    case "time":
      return `${context === "exit" ? "平仓时间" : "开仓时间"} ${parseTimeWindows(rule.windows ?? "").map(timeWindowLabel).join(",") || "未设置"}`;
    case "exitTime":
      return `平仓时间 ${parseTimeWindows(rule.windows ?? "").map(timeWindowLabel).join(",") || "未设置"}`;
    case "streak":
      return `${custom || "连续涨跌"} ${rule.threshold ?? ""}%/${rule.bars ?? 3}根·${klinePeriodLabel((rule.period || period.value) as KlinePeriod)}`;
    case "stagnation":
      return `${custom || "盈利回落"} 第${rule.startBar ?? 1}根起/${rule.bars ?? 3}根`;
    case "hold":
      return `${custom || "时间止损"} ${rule.bars ?? 4}根`;
    case "holdDays":
      return `${custom || "时间平仓"} ${rule.bars ?? 5}天`;
    case "deadline":
      return `${custom || "截止时间平仓"} ${rule.deadline ?? "14:45"}`;
    case "batchOpen":
      return `${custom || "分批开仓"} ${rule.bars ?? 2}次，再跌/涨 ${rule.threshold ?? "1"}%，${rule.merge === false ? "不合批" : "合批"}`;
    case "volume":
      return `${custom || ruleShortLabels.volume} ${rule.threshold ?? ""}倍`;
    default:
      return `${custom || ruleShortLabels[rule.kind]} ${rule.threshold ?? ""}%`;
  }
}
function defaultGroupName(group: RuleGroupConfig, context: "entry" | "exit" = "entry"): string {
  return group.rules.length
    ? group.rules
        .map((rule) => ruleShortName(rule, context))
        .join(group.logic === "and" ? "且" : "或")
    : "空组";
}
function groupName(group: RuleGroupConfig, context: "entry" | "exit" = "entry"): string {
  return group.name?.trim() || defaultGroupName(group, context);
}
function setGroupName(group: { name?: string }, value: string) {
  group.name = value;
}
function setGroupType(group: RuleGroupConfig, value: string) {
  if (value !== "entry" && value !== "exit" && value !== "both") return;
  group.type = value;
  sanitizeGroupRules(group);
}
function toggleGroup(group: RuleGroupConfig) {
  group.collapsed = !group.collapsed;
}
function parseAllRuleGroups(s: AutoTradeSettings): RuleGroupConfig[] {
  const groups = [
    ...parseRuleGroups(s.ruleGroups, s).map((group) => ({
      ...group,
      type: (group.type ?? "entry") as RuleScopeConfig,
    })),
    ...parseExitGroups(s.exitRuleGroups, s).map((group) => ({
      ...group,
      type: (group.type ?? "exit") as RuleScopeConfig,
    })),
  ];
  for (const group of groups) sanitizeGroupRules(group);
  return groups;
}
function groupSummary(group: RuleGroupConfig, i: number, context: "entry" | "exit"): string {
  const names = group.rules.map((rule) => ruleDefLabel(rule, context));
  const label = group.name?.trim() ? `组合${i + 1}「${group.name.trim()}」` : `组合${i + 1}`;
  const state = group.enabled === false ? "未启用" : "";
  return `${label}${state}[${names.join(group.logic === "and" ? "且" : "或") || "空"}]`;
}
const activeRuleLabels = computed(() => {
  const labels: string[] = [];
  for (const group of groupRows.value) {
    if (group.enabled === false) continue;
    for (const rule of group.rules) labels.push(ruleDefLabel(rule, "entry"));
  }
  if (settings.ruleLate === "1") labels.push(`尾盘禁开${settings.lateBars}根`);
  return labels;
});
const ruleGroupSummaries = computed(() =>
  groupRows.value.map((group, i) => groupSummary(group, i, "entry")),
);
const ruleLogicLabel = computed(() =>
  groupRows.value.length ? `${ruleGroupSummaries.value.join(" / ")} 组合间或` : "未启用",
);
const rulesSummary = computed(() => {
  const text = activeRuleLabels.value.length ? activeRuleLabels.value.join(" + ") : "未启用";
  return `${text} · ${ruleLogicLabel.value}`;
});
const directionLabel = computed(() =>
  settings.direction === "both" ? "双向" : settings.direction === "forward" ? "仅正T" : "仅反T",
);
const basicsSummary = computed(
  () => `${klinePeriodLabel(period.value)} · ${directionLabel.value} · 每次T ${settings.quantity} 股`,
);
const sourceLabel = computed(() => {
  if (settings.klineProvider === "chart") return "当日分时";
  if (settings.klineProvider === "auto") return "自动回退";
  return klineSourceLabel(
    settings.klineProvider === "eastmoney" ||
      settings.klineProvider === "sina" ||
      settings.klineProvider === "tencent"
      ? settings.klineProvider
      : "tencent",
  );
});

function klineFetchOptions() {
  return {
    allSessions: true as const,
    sources: klineSourceOrder(settings.klineProvider),
    limit: normalizeKlineLength(settings.klineLength),
  };
}

// 启动时按「当前证券 + 当前周期」载入专属参数；没有则用全局值作种子。
const initialScopeParams = loadScopeParams(settings.securityId, period.value, "backtest");
if (initialScopeParams) applyPeriodParams(settings, initialScopeParams);
syncRuleGroups();

// 切换证券/周期/模式时会批量改写 settings，用标记避免把旧参数误存到新作用域。
let applyingScope = false;
let paramMode: "backtest" | "live" = "backtest";
const defaultParams = () => periodParamsFrom(autoTradeDefaults());
const currentScope = () => `${settings.securityId} · ${klinePeriodLabel(period.value)}`;

/** Editable rows for the two window lists; persisted as flat strings in settings. */
const entryRows = ref<TimeWindowText[]>([]);
const exitRows = ref<TimeWindowText[]>([]);
const asRows = (text: string): TimeWindowText[] =>
  parseTimeWindows(text).map((w) => ({ from: w.from, to: w.to }));
function syncWindowRows() {
  entryRows.value = asRows(settings.entryWindows);
  if (settings.ruleTime === "1" && !entryRows.value.length)
    entryRows.value = [{ from: "09:38", to: "-" }];
  exitRows.value = asRows(settings.exitWindows);
}
syncWindowRows();
watch(
  globalRuleRows,
  (rules) => {
    settings.globalRules = encodeGlobalRules(rules);
  },
  { deep: true },
);
watch(
  ruleGroups,
  (groups) => {
    settings.ruleGroups = encodeRuleGroups(groups.filter((group) => groupType(group) !== "exit"));
    settings.exitRuleGroups = encodeExitGroups(groups.filter((group) => groupType(group) === "exit"));
  },
  { deep: true },
);
function syncRuleGroups() {
  ruleGroups.value = parseAllRuleGroups(settings);
  globalRuleRows.value = parseGlobalRules(settings.globalRules);
}
function newRule(kind: RuleKindConfig = "change"): RuleDefConfig {
  if (kind === "volume") return { kind, threshold: settings.volumeMultiple || "2" };
  if (kind === "deviation") return { kind, threshold: settings.deviation || "0.5" };
  if (kind === "time") return { kind, windows: "09:38~-" };
  if (kind === "exitTime") return { kind, windows: "14:45~-" };
  if (kind === "deadline") return { kind, deadline: "14:45" };
  if (kind === "batchOpen") return { kind, bars: 2, threshold: "1", merge: true };
  if (kind === "streak") return { kind, threshold: "5", bars: 3, period: period.value };
  if (kind === "move") return { kind, threshold: effectiveMovePercent.value };
  if (kind === "profit") return { kind, threshold: "1.5" };
  if (kind === "stop") return { kind, threshold: settings.stopPercent || "1", cooldownBars: 2 };
  if (kind === "hold") return { kind, bars: Number(settings.maxHoldBars) || 4 };
  if (kind === "holdDays") return { kind, bars: 5 };
  if (kind === "stagnation")
    return {
      kind,
      startBar: Number(settings.stagnationStartBar) || 1,
      bars: Number(settings.stagnationBars) || 3,
    };
  return { kind: "change", threshold: settings.changeThreshold || "1.2" };
}
function newExitRule(kind: ExitRuleKindConfig = "move"): RuleDefConfig {
  return newRule(kind);
}
function changeRuleKind(
  group: RuleGroupConfig,
  index: number,
  kind: RuleKindConfig,
  context: "entry" | "exit" = "entry",
) {
  if (!kindAllowedForGroup(kind, groupType(group))) return;
  const next = newRule(kind);
  if (kind === "time" && context === "exit") next.windows = "14:45~-";
  group.rules[index] = next;
}
function addRuleGroup() {
  if (ruleGroups.value.length >= 8) return;
  ruleGroups.value.push({
    logic: "and",
    type: "entry",
    enabled: true,
    rules: [newRule("change"), newRule("volume")],
  });
}
function removeRuleGroup(group: RuleGroupConfig) {
  const index = ruleGroups.value.indexOf(group);
  if (index >= 0) ruleGroups.value.splice(index, 1);
}
const globalRuleAddKind = ref<GlobalRuleKindConfig>("entry");
const availableGlobalRuleKinds = computed(() =>
  GLOBAL_RULE_KINDS.filter((kind) => !globalRuleRows.value.some((rule) => rule.kind === kind)),
);
function globalRuleKindsForRow(rule: GlobalRuleDef): GlobalRuleKindConfig[] {
  return GLOBAL_RULE_KINDS.filter(
    (kind) => kind === rule.kind || !globalRuleRows.value.some((item) => item.kind === kind),
  );
}
function newGlobalRule(kind: GlobalRuleKindConfig): GlobalRuleDef {
  if (kind === "exit") return { kind, logic: "or", rules: [newRule("move")] };
  return { kind, logic: "and", rules: [newRule("time")] };
}
function globalComposite(kind: "entry" | "exit"): RuleGroupConfig | undefined {
  const rule = globalRuleRows.value.find((item) => item.kind === kind);
  const rules = (rule?.rules ?? []).filter((item): item is RuleDefConfig => !isOpenCancelRule(item));
  if (!rules.length) return undefined;
  return {
    logic: rule!.logic === "or" ? "or" : rule!.logic === "and" ? "and" : kind === "exit" ? "or" : "and",
    type: kind,
    name: rule!.name?.trim() || (kind === "entry" ? "全局开仓" : "全局平仓"),
    rules,
  };
}
function globalSubKinds(rule: GlobalRuleDef, current?: GlobalSubRuleDef): GlobalSubRuleKindConfig[] {
  if (rule.kind === "exit")
    return [...ENTRY_KIND_OPTIONS.filter((kind) => kind !== "deadline" && kind !== "batchOpen"), ...EXIT_KIND_OPTIONS];
  const kinds: GlobalSubRuleKindConfig[] = [...ENTRY_KIND_OPTIONS.filter((kind) => kind !== "batchOpen")];
  const cancelTaken = (rule.rules ?? []).some((item) => item.kind === "openCancel");
  if (!cancelTaken || current?.kind === "openCancel") kinds.push("openCancel");
  return kinds;
}
function newGlobalSubRule(kind: GlobalSubRuleKindConfig): GlobalSubRuleDef {
  if (kind === "openCancel") return { kind, seconds: 30 };
  return newRule(kind);
}
function addGlobalSubRule(rule: GlobalRuleDef) {
  if (rule.kind !== "entry" && rule.kind !== "exit") return;
  if (!rule.rules) rule.rules = [];
  if (rule.rules.length >= 8) return;
  rule.rules.push(newRule(rule.kind === "exit" ? "move" : "change"));
}
function changeGlobalSubRuleKind(rule: GlobalRuleDef, index: number, kind: GlobalSubRuleKindConfig) {
  if (!rule.rules || !globalSubKinds(rule).includes(kind)) return;
  if (kind === "openCancel" && rule.rules.some((item, i) => i !== index && item.kind === "openCancel")) return;
  const next = newGlobalSubRule(kind);
  if (kind === "time" && rule.kind === "exit" && !isOpenCancelRule(next)) next.windows = "14:45~-";
  rule.rules[index] = next;
}
function addGlobalRule() {
  const kind = availableGlobalRuleKinds.value.includes(globalRuleAddKind.value)
    ? globalRuleAddKind.value
    : availableGlobalRuleKinds.value[0];
  if (!kind || globalRuleRows.value.length >= 8) return;
  globalRuleRows.value.push(newGlobalRule(kind));
  globalRuleAddKind.value = availableGlobalRuleKinds.value[0] ?? kind;
}
function changeGlobalRuleKind(index: number, kind: GlobalRuleKindConfig) {
  const current = globalRuleRows.value[index];
  if (!current || current.kind === kind) return;
  if (globalRuleRows.value.some((rule, i) => i !== index && rule.kind === kind)) return;
  globalRuleRows.value[index] = newGlobalRule(kind);
}
function addRule(group: RuleGroupConfig) {
  if (group.rules.length >= 8) return;
  group.rules.push(newRule("change"));
}
function removeRule(group: RuleGroupConfig, index: number) {
  group.rules.splice(index, 1);
}
function setRuleBars(rule: RuleDefConfig, value: string) {
  const bars = Number(value);
  rule.bars = Number.isInteger(bars) && bars > 0 ? Math.min(bars, 16) : 1;
}
function setRuleNumber(
  rule: GlobalSubRuleDef,
  field: "threshold" | "startBar" | "bars" | "cooldownBars",
  value: string,
) {
  if (isOpenCancelRule(rule)) return;
  if (field === "threshold") rule.threshold = value;
  else if (field === "cooldownBars")
    rule.cooldownBars = Math.min(16, Math.max(0, Number(value) || 2));
  else if (field === "startBar") rule.startBar = Number(value) || 1;
  else if (rule.kind === "streak") setRuleBars(rule, value);
  else if (rule.kind === "holdDays")
    rule.bars = Math.min(60, Math.max(1, Number(value) || 1));
  else rule.bars = Number(value) || 1;
}
function ruleWindowRows(rule: GlobalSubRuleDef): TimeWindowText[] {
  if (isOpenCancelRule(rule)) return [];
  return parseTimeWindows(rule.windows ?? "");
}
function setRuleWindow(rule: GlobalSubRuleDef, index: number, field: keyof TimeWindowText, value: string) {
  if (isOpenCancelRule(rule)) return;
  const rows = ruleWindowRows(rule);
  if (!rows[index]) return;
  rows[index][field] = value;
  rule.windows = encodeTimeWindows(rows);
}
function addRuleWindow(rule: GlobalSubRuleDef, context: "entry" | "exit" = "entry") {
  if (isOpenCancelRule(rule)) return;
  const rows = ruleWindowRows(rule);
  rows.push({ from: context === "exit" ? "14:45" : "09:38", to: "-" });
  rule.windows = encodeTimeWindows(rows);
}
function removeRuleWindow(rule: GlobalSubRuleDef, index: number) {
  if (isOpenCancelRule(rule)) return;
  const rows = ruleWindowRows(rule);
  rows.splice(index, 1);
  rule.windows = encodeTimeWindows(rows);
}
function addExitGroup() {
  if (ruleGroups.value.length >= 8) return;
  ruleGroups.value.push({ logic: "or", type: "exit", enabled: true, rules: [newRule("move")] });
}
function removeExitGroup(group: RuleGroupConfig) {
  removeRuleGroup(group);
}
function addExitRule(group: RuleGroupConfig) {
  if (group.rules.length >= 8) return;
  group.rules.push(newRule("move"));
}
function removeExitRule(group: RuleGroupConfig, index: number) {
  removeRule(group, index);
}
function exitRuleLabel(rule: RuleDefConfig, context: "entry" | "exit" = "exit"): string {
  return ruleDefLabel(rule, context);
}
watch(entryRows, (rows) => { settings.entryWindows = encodeTimeWindows(rows); }, { deep: true });
watch(exitRows, (rows) => { settings.exitWindows = encodeTimeWindows(rows); }, { deep: true });
watch(() => settings.ruleTime, (on) => {
  if (on === "1" && !entryRows.value.length) entryRows.value = [{ from: "09:38", to: "-" }];
});

/**
 * 规则勾选框用原生 v-model + input.click() 转发：
 * 点文字时若只依赖 <label> 的默认激活，部分嵌入式预览不会派发 change，
 * 导致 Vue 状态变了但原生勾选图标不刷新；显式 input.click() 会让浏览器
 * 自己翻转勾选态并派发 change，视觉与状态始终一致。
 * 点 input 本身和键盘空格走原生路径，label 处理器直接跳过，避免重复切换。
 */
function onRuleLabelClick(e: MouseEvent) {
  if ((e.target as HTMLElement).tagName === "INPUT") return;
  e.preventDefault();
  const input = (e.currentTarget as HTMLLabelElement)
    .querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) return;
  input.click();
  // 某些 webview（含 jsdom）的 input.click() 不派发 change；补一次 change 即可，
  // v-model 按 el.checked 赋值而非翻转，重复派发不会造成二次切换。
  input.dispatchEvent(new Event("change", { bubbles: true }));
}
function onRuleInputClick(e: MouseEvent) {
  // 原生勾选态在 click 派发前已翻转；补发 change 保证各环境都同步到 v-model。
  // 浏览器随后自带的 change 是幂等的，不会二次切换。
  (e.currentTarget as HTMLInputElement).dispatchEvent(new Event("change", { bubbles: true }));
}
function clampLeftWidth(px: number) {
  const available = gridEl.value?.clientWidth ?? 0;
  // 预览窄屏ClientWidth 为 0 时给一个宽松上限；宽屏时给右侧留足空间。
  const max = available > 700 ? Math.max(280, available - 380) : 900;
  return Math.round(Math.min(Math.max(px, 260), max));
}
function persistLeftWidth() {
  try {
    localStorage.setItem(LEFT_WIDTH_KEY, String(leftWidth.value));
  } catch {
    /* 本机存储不可用时静默跳过 */
  }
}
function startResize(e: PointerEvent) {
  const handle = e.currentTarget as HTMLElement;
  handle.setPointerCapture?.(e.pointerId);
  const startX = e.clientX;
  const startWidth = leftWidth.value;
  const move = (ev: PointerEvent) => {
    leftWidth.value = clampLeftWidth(startWidth + ev.clientX - startX);
  };
  const end = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    persistLeftWidth();
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
function nudgeLeftWidth(delta: number) {
  leftWidth.value = clampLeftWidth(leftWidth.value + delta);
  persistLeftWidth();
}
function resetLeftWidth() {
  leftWidth.value = 320;
  persistLeftWidth();
}

function addWindow(kind: "entry" | "exit") {
  const rows = kind === "entry" ? entryRows.value : exitRows.value;
  rows.push({ from: kind === "entry" ? "09:38" : "14:45", to: "-" });
}
function removeWindow(kind: "entry" | "exit", index: number) {
  const rows = kind === "entry" ? entryRows.value : exitRows.value;
  rows.splice(index, 1);
}
function defaultExitGroupName(group: RuleGroupConfig): string {
  return defaultGroupName(group, "exit");
}
function exitGroupName(group: RuleGroupConfig): string {
  return groupName(group, "exit");
}
const exitGroupSummaries = computed(() =>
  exitGroupRows.value.map((group, i) => groupSummary(group, i, "exit")),
);
const exitRulesSummary = computed(() =>
  exitGroupRows.value.length ? `${exitGroupSummaries.value.join(" / ")} 组合间或` : "无",
);

watch(
  settings,
  () => {
    if (applyingScope) return;
    saveAutoTradeSettings(settings);
    saveScopeParams(settings.securityId, period.value, periodParamsFrom(settings), paramMode);
  },
  { deep: true },
);

function persistCurrentParams() {
  saveAutoTradeSettings(settings);
  saveScopeParams(settings.securityId, period.value, periodParamsFrom(settings), paramMode);
}

async function exportStrategyParams() {
  persistCurrentParams();
  saveActivePeriod(period.value, paramMode);
  const backup = buildStrategyParamBackup({
    securityId: settings.securityId,
    period: period.value,
    mode: paramMode,
  });
  const filename = `T刻-策略参数-${settings.securityId}-${period.value}.json`;
  const payload = JSON.stringify(backup, null, 2);
  const summary = `回测 ${Object.keys(backup.backtest).length} 组，实时 ${Object.keys(backup.live).length} 组`;
  error.value = "";
  if (isTauri()) {
    try {
      const saved = await invoke<string | null>("save_strategy_params", { filename, payload });
      status.value = saved
        ? `已导出策略参数（${summary}）：${saved}`
        : "已取消导出策略参数";
      return;
    } catch {
      /* 旧桌面二进制尚未包含 save_strategy_params 命令时，回退到浏览器保存。 */
    }
  }
  const picker = (
    window as Window & {
      showSaveFilePicker?: (opts: {
        suggestedName?: string;
        types?: Array<{ description?: string; accept: Record<string, string[]> }>;
      }) => Promise<{
        createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }>;
      }>;
    }
  ).showSaveFilePicker;
  if (typeof picker === "function") {
    try {
      const handle = await picker({
        suggestedName: filename,
        types: [{ description: "策略参数", accept: { "application/json": [".json"] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(payload);
      await writable.close();
      status.value = `已导出策略参数：${summary}`;
      return;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        status.value = "已取消导出策略参数";
        return;
      }
    }
  }
  const blob = new Blob([payload], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  status.value = `已导出策略参数：${summary}`;
}

function readStrategyFile(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("策略参数文件无法读取"));
    reader.readAsText(file);
  });
}

async function importStrategyParams(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    persistCurrentParams();
    const backup = parseStrategyParamBackup(await readStrategyFile(file));
    const importedPeriod = resolveImportedPeriod(backup, paramMode, importSourceMode.value) as
      | KlinePeriod
      | null;
    let targetPeriod: KlinePeriod = period.value;
    let switchedPeriod = false;
    if (importedPeriod && importedPeriod !== period.value) {
      const ok = window.confirm(
        `导入文件的K线周期为「${klinePeriodLabel(importedPeriod)}」，与当前周期「${klinePeriodLabel(period.value)}」不一致。\n是否切换为「${klinePeriodLabel(importedPeriod)}」并覆盖当前参数？`,
      );
      if (ok) {
        targetPeriod = importedPeriod;
        switchedPeriod = true;
      }
    }
    const counts = mergeStrategyParamBackup(backup);
    const resolved = resolveImportedScopeParams(
      backup,
      settings.securityId,
      targetPeriod,
      paramMode,
      importSourceMode.value,
    );
    applyingScope = true;
    if (switchedPeriod) {
      period.value = targetPeriod;
      saveActivePeriod(targetPeriod, paramMode);
    }
    if (resolved) {
      applyPeriodParams(settings, resolved.params);
      saveScopeParams(settings.securityId, targetPeriod, resolved.params, paramMode);
    }
    syncWindowRows();
    syncRuleGroups();
    applyingScope = false;
    saveAutoTradeSettings(settings);
    error.value = "";
    const base = `已导入策略参数：回测 ${counts.backtest} 组，实时 ${counts.live} 组`;
    if (!resolved) {
      const want =
        importSourceMode.value === "backtest"
          ? "回测"
          : importSourceMode.value === "live"
            ? "实时"
            : "";
      status.value = `${base}（文件中不含当前证券「${klinePeriodLabel(targetPeriod)}」的${want}参数）`;
    } else if (switchedPeriod) {
      status.value = `${base}，已切换为「${klinePeriodLabel(targetPeriod)}」并覆盖当前参数`;
    } else if (resolved.fromMode !== paramMode || importSourceMode.value !== "auto") {
      const fromText = resolved.fromMode === "backtest" ? "回测" : "实时";
      const toText = paramMode === "live" ? "实时" : "回测";
      status.value = `${base}，已用同周期${fromText}参数覆盖当前${toText}模式`;
    } else {
      status.value = base;
    }
  } catch (e) {
    applyingScope = false;
    error.value = e instanceof Error ? e.message : "策略参数导入失败";
  }
}

function clearResults(message: string) {
  result.value = null;
  backtestPoints.value = [];
  stepIndex.value = 0;
  liveResult.value = null;
  error.value = "";
  status.value = message;
  restoreLiveSession();
  if (!livePoints.value.length) status.value = message;
}

function onPeriodChange(next: KlinePeriod) {
  if (next === period.value) return;
  parkLiveSession();
  saveScopeParams(settings.securityId, period.value, periodParamsFrom(settings), paramMode);
  applyingScope = true;
  period.value = next;
  saveActivePeriod(next, paramMode);
  const saved = loadScopeParams(settings.securityId, next, paramMode);
  if (saved) applyPeriodParams(settings, saved);
  else if (paramMode === "live") {
    const seed = loadScopeParams(settings.securityId, next, "backtest");
    applyPeriodParams(settings, seed ?? defaultParams());
  }
  syncWindowRows();
  syncRuleGroups();
  applyingScope = false;
  saveAutoTradeSettings(settings);
  saveScopeParams(settings.securityId, next, periodParamsFrom(settings), paramMode);
  clearResults(
    `已切换到${currentScope()} · ${saved ? "载入该证券该周期专属参数" : "以当前参数作为该周期初始值"}`,
  );
}

function onSecurityChange(next: string) {
  if (next === settings.securityId) return;
  parkLiveSession();
  const previous = settings.securityId;
  // 默认/已移除的证券不必产生空存档；真实参数在输入时已持续写入。
  if (securities.value.some((s) => s.id === previous))
    saveScopeParams(previous, period.value, periodParamsFrom(settings), paramMode);
  applyingScope = true;
  settings.securityId = next;
  const saved = loadScopeParams(next, period.value, paramMode);
  // 新证券没有专属参数时用全局默认值，避免把上一只证券的仓位/阈值带过来。
  if (saved) applyPeriodParams(settings, saved);
  else if (paramMode === "live") {
    const seed = loadScopeParams(next, period.value, "backtest");
    applyPeriodParams(settings, seed ?? defaultParams());
  } else applyPeriodParams(settings, defaultParams());
  syncWindowRows();
  syncRuleGroups();
  applyingScope = false;
  saveAutoTradeSettings(settings);
  saveScopeParams(next, period.value, periodParamsFrom(settings), paramMode);
  clearResults(
    `已切换到${currentScope()} · ${saved ? "载入该证券该周期专属参数" : "已载入默认参数"}`,
  );
}

function useAccountPosition() {
  if (!selected.value || !position.value) return;
  const q = position.value.quantity;
  const total = new Decimal(q);
  if (total.lte(0)) {
    status.value = "账本中该证券无持仓，请手动填写仓位";
    return;
  }
  const tradable = Decimal.min(new Decimal(settings.tradableQuantity || "0"), total);
  settings.tradableQuantity = tradable.toFixed(0);
  settings.baseQuantity = total.minus(tradable).toFixed(0);
  settings.cash = ledger.value.cash;
  status.value = `已带入账本持仓 ${q} 股/份：底仓 ${settings.baseQuantity} + 可做T ${settings.tradableQuantity}`;
}

function useQuotePrice() {
  if (quote.value) {
    settings.startPrice = quote.value.latest;
    status.value = `已带入最新价 ${quote.value.latest}`;
  } else status.value = "当前无实时报价，请在桌面版打开行情";
}

async function fetchChartPoints(): Promise<PricePoint[]> {
  if (!selected.value) throw new Error("请先选择证券");
  if (!isTauri()) throw new Error("当日分时需桌面版行情，请改选东方财富、新浪或腾讯K线");
  const data = await invoke<ChartData>("fetch_chart", {
    market: selected.value.market,
    code: selected.value.code,
    mode: "intraday",
    background: false,
  });
  const session = data.sessions[0];
  if (!session || !session.points.length) throw new Error("该证券暂无当日分时数据");
  return session.points
    .filter((p) => Number(p.price) > 0)
    .map((p) => ({
      time: p.time.slice(0, 2) + ":" + p.time.slice(2, 4),
      price: p.price,
      volume: p.volume,
      amount: p.amount,
    }));
}

async function resolvePoints(): Promise<{
  points: PricePoint[];
  label: string;
  seed?: { price: string; volume?: string };
  sessionEnds: number[];
}> {
  seed.value = undefined;
  dataWindow.value = null;
  sessionEnds.value = [];
  if (source.value === "chart") {
    if (period.value !== "1")
      throw new Error("当日分时仅对应1分钟周期；请把周期设为1分钟，或改选K线数据源");
    return { points: await fetchChartPoints(), label: "当日真实分时 1分钟", sessionEnds: [] };
  }
  if (!selected.value) throw new Error("请先选择证券");
  try {
    const { points, source: used, seed: barSeed, window } = await fetchKlineWithSource(
      selected.value.market,
      selected.value.code,
      period.value,
      klineFetchOptions(),
    );
    seed.value = barSeed;
    dataWindow.value = window;
    sessionEnds.value = window.sessionEnds;
    return {
      points,
      seed: barSeed,
      sessionEnds: window.sessionEnds,
      label: `真实K线 · ${klinePeriodLabel(period.value)} · ${klineSourceLabel(used)}`,
    };
  } catch (e) {
    throw new Error(
      `${klinePeriodLabel(period.value)}K线获取失败：${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * 连续涨跌规则可以指定自己的K线周期：为这些周期单独取回K线序列，
 * 引擎会把每根主周期K线对齐到该周期「已收盘」的那根，避免用到未来数据。
 */
/** 演示序列没有独立日线时，按交易日合成日线，供连续涨跌的日线周期使用。 */
function dailyBarsFrom(points: PricePoint[]): PricePoint[] {
  const days: PricePoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const bar = ohlcvAt(points, i);
    if (!bar) continue;
    const day = barDayKey(bar.time);
    const last = days[days.length - 1];
    if (!last || last.time !== day) {
      days.push({
        time: day,
        price: bar.close,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        volume: bar.volume,
        barVolume: bar.volume,
      });
      continue;
    }
    last.price = bar.close;
    last.high = String(Math.max(Number(last.high), Number(bar.high)));
    last.low = String(Math.min(Number(last.low), Number(bar.low)));
    last.volume = String(Number(last.volume ?? 0) + Number(bar.volume));
    last.barVolume = last.volume;
  }
  return days;
}

async function fetchStreakSeries(mainPoints: PricePoint[]): Promise<Record<string, PricePoint[]>> {
  const needed = new Set<string>();
  for (const group of ruleGroups.value) {
    if (group.enabled === false) continue;
    for (const rule of group.rules)
      if (rule.kind === "streak" && rule.period) needed.add(rule.period);
  }
  for (const rule of globalRuleRows.value) {
    for (const sub of rule.rules ?? [])
      if (!isOpenCancelRule(sub) && sub.kind === "streak" && sub.period) needed.add(sub.period);
  }
  const series: Record<string, PricePoint[]> = {};
  if (needed.has(period.value)) series[period.value] = mainPoints;
  if (needed.has("day") && period.value !== "day" && !series.day)
    series.day = dailyBarsFrom(mainPoints);
  if (source.value !== "kline" || !selected.value) return series;
  for (const p of needed) {
    if (p === period.value) continue;
    try {
      const fetched = await fetchKlineWithSource(
        selected.value.market,
        selected.value.code,
        p as KlinePeriod,
        klineFetchOptions(),
      );
      series[p] = fetched.points;
    } catch (e) {
      throw new Error(
        `${klinePeriodLabel(p as KlinePeriod)}K线获取失败：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return series;
}

/** 开仓当根的价格先后只能由更小周期确认。1分钟没有更小周期；取不到时当根不平仓。 */
function pathPeriods(current: KlinePeriod): KlinePeriod[] {
  if (current === "1") return [];
  if (current === "5") return ["1"];
  return ["1", "5"];
}

function pathFetchLimit(current: KlinePeriod, path: KlinePeriod): number {
  const length = normalizeKlineLength(settings.klineLength);
  const mainBars = KLINE_PERIODS.find((item) => item.value === current)?.barsPerDay ?? 1;
  const pathBars = KLINE_PERIODS.find((item) => item.value === path)?.barsPerDay ?? 1;
  return Math.max(length, Math.ceil((length * pathBars) / mainBars));
}

async function fetchPathSeries(): Promise<{ list: PathSeriesItem[]; periods: KlinePeriod[] }> {
  if (source.value !== "kline" || !selected.value) return { list: [], periods: [] };
  const list: PathSeriesItem[] = [];
  const periods: KlinePeriod[] = [];
  for (const p of pathPeriods(period.value)) {
    try {
      const fetched = await fetchKlineWithSource(selected.value.market, selected.value.code, p, {
        ...klineFetchOptions(),
        limit: pathFetchLimit(period.value, p),
      });
      if (fetched.points.length) {
        list.push({ period: p, points: fetched.points });
        periods.push(p);
      }
    } catch {
      // 更小周期取不到时继续试下一档；都没有则开仓当根不平仓。
    }
  }
  return { list, periods };
}

async function runBacktest() {
  error.value = "";
  result.value = null;
  backtestPoints.value = [];
  stepIndex.value = 0;
  if (!config.value) {
    error.value = "请选择证券并确认费率";
    return;
  }
  backtesting.value = true;
  status.value = "正在准备价格序列…";
  try {
    const { points, label, seed: barSeed, sessionEnds: breaks } = await resolvePoints();
    const streakSeries = await fetchStreakSeries(points);
    const path = await fetchPathSeries();
    result.value = stampResultTimes(
      runAutoT(
        {
          ...config.value,
          seed: barSeed,
          sessionEnds: breaks,
          lastSessionOpen: dataWindow.value?.lastSessionComplete === false,
          streakSeries,
          pathSeriesList: path.list,
        },
        points,
      ),
      points,
    );
    backtestPoints.value = points;
    stepIndex.value = 0;
    const days = result.value.summary.sessions;
    const pathLabel = path.periods.map((p) => klinePeriodLabel(p)).join("→");
    status.value =
      `回测完成 · ${label} · ${points.length} 个采样点 · ${days} 个交易日` +
      (pathLabel ? ` · 盘中价格走向按${pathLabel}确认` : period.value === "1" ? "" : " · 更小周期未取到，开仓当根不平仓") +
      (dataWindow.value && !dataWindow.value.lastSessionComplete ? " · 当日未收盘，未平仓腿继续持有" : "");
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    status.value = "回测未执行";
  } finally {
    backtesting.value = false;
  }
}

async function runTune(kind: "strategy" | "params" = "strategy") {
  error.value = "";
  tuneResult.value = null;
  if (!config.value) {
    error.value = "请选择证券并确认费率";
    return;
  }
  const title = kind === "params" ? "参数调优" : "组合调优";
  lastTuneKind.value = kind;
  tuningMode.value = kind;
  backtesting.value = true;
  status.value = `正在准备${title}用的价格序列…`;
  try {
    const { points, seed: barSeed, sessionEnds: breaks } = await resolvePoints();
    const streakSeries = await fetchStreakSeries(points);
    const path = await fetchPathSeries();
    status.value =
      kind === "params"
        ? "正在调优当前开启的开仓/平仓规则参数…"
        : "正在搜索当前证券和当前周期的策略组合…";
    const tuneFn = kind === "params" ? tuneCurrentParams : tuneAutoStrategy;
    const found = await tuneFn({
      config: {
        ...config.value,
        seed: barSeed,
        sessionEnds: breaks,
        lastSessionOpen: dataWindow.value?.lastSessionComplete === false,
        streakSeries,
        pathSeriesList: path.list,
      },
      points,
      entryGroups:
        kind === "params"
          ? ruleGroups.value.filter((g) => groupType(g) !== "exit")
          : groupRows.value,
      exitGroups:
        kind === "params"
          ? ruleGroups.value.filter((g) => groupType(g) === "exit")
          : exitGroupRows.value,
      onProgress: (done, total) => {
        status.value = `${title}中 · ${done}/${total}`;
      },
    });
    tuneResult.value = found;
    status.value = found.best
      ? `${title}完成 · 比较了 ${found.tried} 组${kind === "params" ? "参数" : ""} · 最佳累计收益 ${found.best.net}`
      : kind === "params"
        ? `参数调优完成 · 比较了 ${found.tried} 组参数 · 当前开启的规则在各组参数下均未触发开仓`
        : `调优完成 · 比较了 ${found.tried} 组 · 没有找到能开仓的组合`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    status.value = `${title}未执行`;
  } finally {
    tuningMode.value = null;
    backtesting.value = false;
  }
}

function applyTuneResult() {
  const best = tuneResult.value?.best;
  if (!best || best.label === "当前参数") return;
  settings.direction = best.direction;
  if (best.entryGroups && best.exitGroups) {
    const nextEntry = best.entryGroups.map((group) => ({
      ...group,
      rules: group.rules.map((rule) => ({ ...rule })),
    }));
    const nextExit = best.exitGroups.map((group) => ({
      ...group,
      rules: group.rules.map((rule) => ({ ...rule })),
    }));
    ruleGroups.value = [...nextEntry, ...nextExit];
  } else {
    const others = ruleGroups.value.filter((group) => groupType(group) === "both");
    ruleGroups.value = [
      { ...best.entryGroup, rules: best.entryGroup.rules.map((rule) => ({ ...rule })) },
      { ...best.exitGroup, rules: best.exitGroup.rules.map((rule) => ({ ...rule })) },
      ...others,
    ];
  }
  tuneResult.value = null;
  void runBacktest();
}

const livePoints = ref<PricePoint[]>([]);
const liveResult = ref<AutoTResult | null>(null);
watch(
  () => (liveResult.value?.openPositions ?? (liveResult.value?.openPosition ? [liveResult.value.openPosition] : []))
    .map((pos) => pos.cycle)
    .join(","),
  () => {
    for (const pos of liveResult.value?.openPositions ?? (liveResult.value?.openPosition ? [liveResult.value.openPosition] : []))
      void notifyLiveOpenByEmail(pos);
  },
);
watch(
  () => liveResult.value?.trades.length ?? 0,
  (len, prevLen) => {
    if (len <= (prevLen ?? 0)) return;
    const result = liveResult.value;
    const positions = result?.openPositions?.length
      ? result.openPositions
      : result?.openPosition
        ? [result.openPosition]
        : [];
    if (!result || !positions.length) return;
    for (let i = prevLen ?? 0; i < len; i++) {
      const trade = result.trades[i];
      const pos = positions.find((item) => item.cycle === trade?.cycle);
      if (!trade || !pos) continue;
      // 只对当前最新K线上的开仓发券商委托，历史回放出来的开仓不补单。
      if (trade.index !== livePoints.value.length - 1) continue;
      const opening = pos.type === "forward" ? trade.side === "buy" : trade.side === "sell";
      if (!opening) continue;
      const batchIndex = (pos.fills ?? []).findIndex(
        (fill) => fill.time === trade.time && fill.price === trade.price && fill.quantity === trade.quantity,
      );
      void triggerCmsAutoOpen(pos, {
        price: trade.price,
        quantity: trade.quantity,
        index: batchIndex >= 0 ? batchIndex + 1 : 1,
      });
    }
  },
);
watch(
  () => liveResult.value?.cycles.length ?? 0,
  (len, prevLen) => {
    if (len > (prevLen ?? 0)) {
      const latest = liveResult.value?.cycles[len - 1];
      if (latest) void triggerCmsAutoClose(latest);
    }
  },
);
let liveTimer: ReturnType<typeof setTimeout> | undefined;
let liveCursor = 0;
const liveFeed = ref<"quote" | "replay">("quote");
const LIVE_KEY = "t-calculator.autotrade.live.v1";
let restoringLive = false;

interface LiveLedger {
  length: number;
  committed: boolean;
  beforeLast: AutoTCheckpoint | null;
  result: AutoTResult;
}

interface LiveSession {
  mode: "backtest" | "live";
  feed: "quote" | "replay";
  running: boolean;
  cursor: number;
  points: PricePoint[];
  seed?: { price: string; volume?: string };
  ledger?: LiveLedger;
}

let liveBeforeLast: AutoTCheckpoint | null = null;
let liveLastCommitted = false;
let liveLedgerLength = 0;

function liveScopeKey(securityId = settings.securityId, scopePeriod = period.value) {
  return `${securityId}|${scopePeriod}`;
}

function readLiveMap(): Record<string, LiveSession> {
  try {
    const raw = JSON.parse(localStorage.getItem(LIVE_KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw as Record<string, LiveSession>;
  } catch {
    return {};
  }
}

function validLivePoints(value: unknown): PricePoint[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (point): point is PricePoint =>
        !!point &&
        typeof point === "object" &&
        typeof (point as PricePoint).time === "string" &&
        typeof (point as PricePoint).price === "string",
    )
    .slice(-500);
}

function refreshLiveStarted() {
  const ids = new Set<string>();
  for (const [key, session] of Object.entries(readLiveMap())) {
    const securityId = key.split("|")[0];
    if (session?.running && securityId) ids.add(securityId);
  }
  if (running.value) ids.add(settings.securityId);
  liveStartedIds.value = [...ids];
}

function persistLiveSession(securityId = settings.securityId, scopePeriod = period.value) {
  if (restoringLive) return;
  try {
    const map = readLiveMap();
    const key = liveScopeKey(securityId, scopePeriod);
    if (!livePoints.value.length && !running.value) {
      delete map[key];
    } else {
      map[key] = {
        mode: mode.value,
        feed: liveFeed.value,
        running: running.value,
        cursor: liveCursor,
        points: livePoints.value.slice(-500),
        seed: liveSeed.value,
        ledger:
          liveResult.value && liveLedgerLength === livePoints.value.length
            ? {
                length: liveLedgerLength,
                committed: liveLastCommitted,
                beforeLast: liveBeforeLast,
                result: liveResult.value,
              }
            : undefined,
      };
    }
    localStorage.setItem(LIVE_KEY, JSON.stringify(map));
  } catch {
    /* 本地存储不可用时，实时模式只保留在当前页面。 */
  }
  refreshLiveStarted();
}

function stopLiveTimer() {
  if (liveTimer) clearTimeout(liveTimer);
  liveTimer = undefined;
}

const liveSeed = ref<{ price: string; volume?: string } | undefined>();

function liveDayKey(time: string) {
  return barDayKey(time);
}

function liveBarVolume(point: PricePoint, prev?: PricePoint) {
  if (point.barVolume && Number(point.barVolume) > 0) return point.barVolume;
  if (!point.volume || !(Number(point.volume) > 0)) return undefined;
  if (prev?.volume && liveDayKey(point.time) === liveDayKey(prev.time)) {
    const inc = Number(point.volume) - Number(prev.volume);
    if (inc > 0) return String(inc);
  }
  return point.volume;
}

function normalizeLiveBar(point: PricePoint, prev?: PricePoint): PricePoint {
  const volume = liveBarVolume(point, prev);
  return volume ? { ...point, barVolume: volume } : { ...point };
}

function seedBeforeBar(
  points: PricePoint[],
  index: number,
  fallback?: { price: string; volume?: string },
) {
  if (index <= 0) return fallback;
  const prev = points[index - 1];
  return { price: prev.price, volume: liveBarVolume(prev, points[index - 2]) };
}

function liveSessionEnds(points: PricePoint[]) {
  const ends: number[] = [];
  for (let i = 1; i < points.length; i++)
    if (liveDayKey(points[i].time) !== liveDayKey(points[i - 1].time)) ends.push(i - 1);
  return ends;
}

function sameLiveBar(left: PricePoint, right: PricePoint) {
  return (
    left.time === right.time &&
    left.price === right.price &&
    left.high === right.high &&
    left.low === right.low &&
    left.barVolume === right.barVolume
  );
}

/** 实时开仓从最新K线开始，前面的K线只提供昨收和上一根成交量。 */
function applyFetchedBars(points: PricePoint[], seed?: { price: string; volume?: string }) {
  if (!points.length) return false;
  const kept = livePoints.value.filter((point) => point.barVolume || point.volume);
  if (!kept.length) {
    const last = points.length - 1;
    liveSeed.value = seedBeforeBar(points, last, seed);
    livePoints.value = [normalizeLiveBar(points[last], points[last - 1])];
    return true;
  }
  const lastTime = kept[kept.length - 1].time;
  const index = points.findIndex((point) => point.time === lastTime);
  if (index < 0) return false;
  const next = [
    ...kept.slice(0, -1),
    ...points.slice(index).map((point, offset) => normalizeLiveBar(point, points[index + offset - 1])),
  ];
  const changed =
    next.length !== kept.length || !sameLiveBar(next[next.length - 1], kept[kept.length - 1]);
  if (!changed) return false;
  livePoints.value = next;
  return true;
}

function liveFilledOpenIds(): string[] {
  return Object.values(cmsLiveOrderTracks.value)
    .filter((track) => track.stage === "filled")
    .map((track) => {
      const parts = track.openKey.split("|");
      return parts.slice(2).join("|");
    });
}

function liveRunConfig(
  points: PricePoint[],
  resume?: AutoTCheckpoint | null,
  startIndex?: number,
): AutoTConfig {
  const brokerAuto = cmsConfig.enabled && cmsConfig.autoTrade;
  return {
    ...config.value!,
    forceCloseAtEnd: false,
    seed: liveSeed.value,
    sessionEnds: liveSessionEnds(points),
    lastSessionOpen: liveKlineWindow.value?.lastSessionComplete === false,
    streakSeries: liveKlineStreak.value,
    liveExecutionTime: manualNowText(),
    liveSeriesLength: livePoints.value.length,
    resume: resume && startIndex !== undefined ? { ...resume, startIndex } : undefined,
    holdLiveExit: brokerAuto,
    liveFilledOpens: brokerAuto ? liveFilledOpenIds() : undefined,
  };
}

function clearLiveLedger() {
  liveBeforeLast = null;
  liveLastCommitted = false;
  liveLedgerLength = 0;
}

function barCommitted(result: AutoTResult, index: number) {
  return result.trades.some((trade) => trade.index === index);
}

function mergeLiveRun(previous: AutoTResult | null, next: AutoTResult, startIndex: number): AutoTResult {
  if (!previous || startIndex <= 0) return next;
  return {
    ...next,
    diagnostics: [...previous.diagnostics.slice(0, startIndex), ...next.diagnostics],
    equity: [...previous.equity.slice(0, startIndex), ...next.equity],
  };
}

function liveOpenPositions(result: AutoTResult | null) {
  if (!result) return [];
  return result.openPositions?.length
    ? result.openPositions
    : result.openPosition
      ? [result.openPosition]
      : [];
}

/** 实盘重算最后一根K线时，把持仓上改过的止盈价、止损价带回去。 */
function carryCustomExitPrices(previous: AutoTResult | null, next: AutoTResult): AutoTResult {
  let result = next;
  for (const pos of liveOpenPositions(previous)) {
    if (!pos.customStopPrice && !pos.customTakeProfitPrice) continue;
    const patched = setOpenExitPrices(result, pos.cycle, {
      ...(pos.customStopPrice ? { stopPrice: pos.customStopPrice } : {}),
      ...(pos.customTakeProfitPrice ? { takeProfitPrice: pos.customTakeProfitPrice } : {}),
    });
    if (patched) result = patched;
  }
  return result;
}

function adoptLiveResult(next: AutoTResult | null) {
  liveResult.value = next ? carryCustomExitPrices(liveResult.value, next) : null;
}

function refreshLockedMark() {
  const current = liveResult.value;
  const last = livePoints.value[livePoints.value.length - 1];
  const positions = liveOpenPositions(current);
  if (!current || !positions.length || !last || !config.value) return;
  const mark = new Decimal(last.price);
  let floating = new Decimal(0);
  const marked = positions.map((pos) => {
    const qty = new Decimal(pos.quantity || config.value!.quantity);
    const openPrice = new Decimal(pos.avgOpenPrice || pos.openPrice);
    const legFloating =
      pos.type === "forward"
        ? mark.minus(openPrice).mul(qty)
        : openPrice.minus(mark).mul(qty);
    floating = floating.plus(legFloating);
    return {
      ...pos,
      lastTime: last.time,
      lastPrice: last.price,
      floating: legFloating.toFixed(2),
    };
  });
  const realized = new Decimal(current.summary.totalNet);
  liveResult.value = {
    ...current,
    openPosition: marked[0] ?? null,
    openPositions: marked,
    summary: {
      ...current.summary,
      floatingNet: floating.toFixed(2),
      cumulativeWithFloating: realized.plus(floating).toFixed(2),
    },
  };
  closeTouchedCustomExits();
}

function rebuildLiveLedger() {
  const points = livePoints.value;
  let state: AutoTCheckpoint | null = null;
  let shownResult: AutoTResult | null = null;
  let beforeLast: AutoTCheckpoint | null = null;
  for (let index = 0; index < points.length; index++) {
    const upto = points.slice(0, index + 1);
    const run = runAutoT(
      liveRunConfig(upto, state, state ? index : undefined),
      upto,
    );
    shownResult = mergeLiveRun(shownResult, run, state ? index : 0);
    if (index === points.length - 1) beforeLast = state;
    state = run.checkpoint;
  }
  adoptLiveResult(shownResult);
  liveLedgerLength = points.length;
  liveLastCommitted = shownResult ? barCommitted(shownResult, points.length - 1) : false;
  liveBeforeLast = beforeLast;
  closeTouchedCustomExits();
}

/** 实盘账本缺失时只判断最新K线。已经走过的K线只用来恢复指标，不能按当前规则补开历史仓。 */
function recoverLiveLastBar() {
  const points = livePoints.value;
  if (points.length <= 1) {
    rebuildLiveLedger();
    return;
  }
  const prior = points.slice(0, -1);
  const priorRun = runAutoT(
    {
      ...liveRunConfig(prior),
      liveSeriesLength: prior.length,
      liveSuppressOpen: true,
    },
    prior,
  );
  const resumed = runAutoT(
    liveRunConfig(points, priorRun.checkpoint, points.length - 1),
    points,
  );
  adoptLiveResult(mergeLiveRun(priorRun, resumed, points.length - 1));
  liveLedgerLength = points.length;
  liveLastCommitted = barCommitted(resumed, points.length - 1);
  liveBeforeLast = priorRun.checkpoint;
  closeTouchedCustomExits();
}

function recomputeLiveResult() {
  if (!config.value || !livePoints.value.length) {
    liveResult.value = null;
    clearLiveLedger();
    return;
  }
  try {
    error.value = "";
    const points = livePoints.value;
    const n = points.length;
    if (!liveResult.value || liveLedgerLength <= 0 || n < liveLedgerLength) {
      recoverLiveLastBar();
      return;
    }
    if (n > liveLedgerLength) {
      let state = liveResult.value.checkpoint;
      let shownResult = liveResult.value;
      for (let index = liveLedgerLength; index < n; index++) {
        const upto = points.slice(0, index + 1);
        const resumed = runAutoT(liveRunConfig(upto, state, index), upto);
        shownResult = mergeLiveRun(shownResult, resumed, index);
        if (index === n - 1) liveBeforeLast = state;
        state = resumed.checkpoint;
      }
      adoptLiveResult(shownResult);
      liveLedgerLength = n;
      liveLastCommitted = barCommitted(shownResult, n - 1);
      closeTouchedCustomExits();
      return;
    }
    if (liveLastCommitted) {
      refreshLockedMark();
      return;
    }
    if (!liveBeforeLast && n > 1) {
      liveLastCommitted = true;
      refreshLockedMark();
      return;
    }
    const start = liveBeforeLast ? n - 1 : 0;
    const resumed = runAutoT(liveRunConfig(points, liveBeforeLast, start), points);
    adoptLiveResult(mergeLiveRun(liveResult.value, resumed, start));
    liveLastCommitted = barCommitted(resumed, n - 1);
    closeTouchedCustomExits();
  } catch (e) {
    // 输入尚未完成时保留原账本，避免下一次重算把已经走过的K线重放成开仓。
    error.value = e instanceof Error ? e.message : String(e);
  }
}

function applyLiveParamChange() {
  if (mode.value !== "live" || !livePoints.value.length || !config.value) return;
  try {
    error.value = "";
    if (liveLastCommitted && liveResult.value && liveLedgerLength === livePoints.value.length) {
      refreshLockedMark();
      return;
    }
    if (!liveResult.value || liveLedgerLength !== livePoints.value.length) {
      recoverLiveLastBar();
      return;
    }
    recomputeLiveResult();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

function restoreLiveLedger(saved?: LiveLedger) {
  if (
    saved?.result &&
    saved.length === livePoints.value.length &&
    Array.isArray(saved.result.cycles) &&
    saved.result.checkpoint
  ) {
    liveResult.value = saved.result;
    liveLedgerLength = saved.length;
    liveLastCommitted = !!saved.committed;
    liveBeforeLast = saved.beforeLast ?? null;
    return;
  }
  recomputeLiveResult();
}

function restoreLiveSession() {
  restoringLive = true;
  stopLiveTimer();
  running.value = false;
  const saved = readLiveMap()[liveScopeKey()];
  const points = validLivePoints(saved?.points).filter((point) => point.barVolume || point.volume);
  liveFeed.value = "quote";
  liveCursor = Number.isFinite(saved?.cursor) ? Number(saved?.cursor) : 0;
  liveSeed.value =
    saved?.seed && typeof saved.seed.price === "string" ? saved.seed : undefined;
  livePoints.value = points;
  if (saved?.mode === "live") mode.value = "live";
  restoreLiveLedger(saved?.ledger);
  restoringLive = false;
  if (saved?.running && points.length) startLive();
  else if (points.length) {
    status.value = `实时模式已恢复 · 已接收 ${points.length} 个报价点`;
  }
  refreshLiveStarted();
}

function parkLiveSession() {
  persistLiveSession();
  stopLiveTimer();
  running.value = false;
}

function stepLive() {
  if (!config.value) return;
  void refreshLiveKline(true);
}

async function startLive() {
  error.value = "";
  if (!config.value) {
    error.value = "请先选择证券并确认费率";
    return;
  }
  running.value = true;
  await refreshLiveKline(true);
  const latest = livePoints.value[livePoints.value.length - 1];
  if (error.value || !latest || !liveBarVolume(latest)) {
    running.value = false;
    if (!error.value) error.value = liveKlineError.value || "最新K线还没有成交量，无法按成交量规则判断";
    persistLiveSession();
    return;
  }
  running.value = true;
  status.value = `实时模式运行中 · 已接收 ${livePoints.value.length} 根K线`;
  stopLiveTimer();
  stopLiveKlineTimer();
  scheduleNextLiveRefresh();
  persistLiveSession();
}

function stopLive() {
  running.value = false;
  stopLiveTimer();
  status.value = "实时模式已暂停";
  persistLiveSession();
  if (mode.value === "live") syncLiveKlineView();
}

function resetLive() {
  stopLiveTimer();
  running.value = false;
  livePoints.value = [];
  liveResult.value = null;
  clearLiveLedger();
  liveSeed.value = undefined;
  liveCursor = 0;
  liveKlineErrorCount.value = 0;
  status.value = "实时模式已重置";
  if (mode.value === "live") syncLiveKlineView();
  persistLiveSession();
}

onMounted(() => {
  window.addEventListener(CMS_STATUS_EVENT, syncCmsFromGlobalEvent);
  syncCmsFromGlobalEvent();
  if (
    securities.value.length &&
    !securities.value.some((s) => s.id === settings.securityId)
  )
    onSecurityChange(securities.value[0].id);
  else restoreLiveSession();
});

onBeforeUnmount(() => {
  window.removeEventListener(CMS_STATUS_EVENT, syncCmsFromGlobalEvent);
  persistLiveSession();
  stopLiveTimer();
  stopLiveKlineTimer();
  stopLiveKlineTick();
  stopCmsKeepAliveTimer();
  stopCmsSmsPollTimer();
  stopCmsEntrustPollTimer();
  stopCmsOpenCancelTimer();
  liveKlineSeq += 1;
});

function switchParamMode(next: "backtest" | "live") {
  if (paramMode === next) return;
  saveScopeParams(settings.securityId, period.value, periodParamsFrom(settings), paramMode);
  saveActivePeriod(period.value, paramMode);
  applyingScope = true;
  paramMode = next;
  const nextPeriod = loadActivePeriod(next) as KlinePeriod;
  period.value = nextPeriod;
  saveActivePeriod(nextPeriod, next);
  const saved = loadScopeParams(settings.securityId, nextPeriod, next);
  if (saved) applyPeriodParams(settings, saved);
  else if (next === "live") {
    const seed = loadScopeParams(settings.securityId, nextPeriod, "backtest") ?? defaultParams();
    applyPeriodParams(settings, seed);
    saveScopeParams(settings.securityId, nextPeriod, periodParamsFrom(settings), "live");
  } else applyPeriodParams(settings, defaultParams());
  syncWindowRows();
  syncRuleGroups();
  applyingScope = false;
  saveAutoTradeSettings(settings);
  saveScopeParams(settings.securityId, nextPeriod, periodParamsFrom(settings), paramMode);
}

watch(mode, () => {
  switchParamMode(mode.value);
  result.value = null;
  error.value = "";
  if (mode.value === "live" && livePoints.value.length) {
    status.value = running.value
      ? `实时模式运行中 · 已接收 ${livePoints.value.length} 个报价点`
      : `实时模式已暂停 · 已接收 ${livePoints.value.length} 个报价点`;
  } else if (!restoringLive) {
    status.value = mode.value === "backtest" ? "选择参数后运行回测" : "配置后启动实时模式";
  }
  persistLiveSession();
  syncLiveKlineView();
});

watch(liveFeed, () => {
  persistLiveSession();
  if (mode.value === "live") {
    startLiveKlinePanelTimer();
    armLiveKlineCountdown();
  }
});

watch(running, () => {
  if (mode.value !== "live") return;
  startLiveKlinePanelTimer();
  armLiveKlineCountdown();
});

watch(
  [() => settings.securityId, period],
  () => {
    if (mode.value === "live") void refreshLiveKline();
  },
);

watch(
  config,
  () => {
    if (mode.value !== "live") return;
    recomputeLiveKlineResult();
    if (livePoints.value.length) applyLiveParamChange();
  },
  { deep: true },
);

const liveKlinePoints = ref<PricePoint[]>([]);
const liveKlineResult = ref<AutoTResult | null>(null);
const liveKlineWindow = ref<KlineWindow | null>(null);
const liveKlineSeed = ref<string | undefined>(undefined);
const liveKlineStreak = ref<Record<string, PricePoint[]>>({});
const liveKlineLabel = ref("");
const liveKlineError = ref("");
const liveKlineErrorCount = ref(0);
const liveKlineNote = ref("");
const liveKlineLoading = ref(false);
let liveKlineSeq = 0;
let liveKlineScope = "";
/** 交易时段按 0.5–2 秒随机间隔刷新实时K线。 */
const LIVE_REFRESH_MIN_MS = 500;
const LIVE_REFRESH_MAX_MS = 2000;
/** 演示报价、未启动时的预览面板刷新。 */
const LIVE_KLINE_REFRESH_REPLAY_IDLE_MS = 15000;
let liveKlineTimer: ReturnType<typeof setTimeout> | undefined;
let liveKlineTickTimer: ReturnType<typeof setInterval> | undefined;
const liveKlineNextRefreshAt = ref<number | null>(null);
const liveKlineSecondsLeft = ref<string | null>(null);
let lastTradingSession: boolean | undefined;

function nextLiveRefreshMs(): number {
  return (
    LIVE_REFRESH_MIN_MS +
    Math.floor(Math.random() * (LIVE_REFRESH_MAX_MS - LIVE_REFRESH_MIN_MS + 1))
  );
}

function liveKlineAutoRefreshMs(): number | null {
  if (mode.value !== "live" || !running.value) return null;
  if (liveFeed.value === "quote") {
    return isDomesticTradingSession() ? nextLiveRefreshMs() : null;
  }
  return null;
}

function scheduleNextLiveRefresh() {
  stopLiveTimer();
  stopLiveKlineTimer();
  const ms = liveKlineAutoRefreshMs();
  if (ms == null) {
    liveKlineNextRefreshAt.value = null;
    liveKlineSecondsLeft.value = null;
    return;
  }
  if (liveFeed.value === "quote") {
    liveKlineNextRefreshAt.value = Date.now() + ms;
    updateLiveKlineCountdown();
  } else {
    liveKlineNextRefreshAt.value = null;
    liveKlineSecondsLeft.value = null;
  }
  if (running.value && liveFeed.value === "quote") {
    liveTimer = setTimeout(() => void refreshLiveKline(true), ms);
  } else {
    liveKlineTimer = setTimeout(() => void refreshLiveKline(false), ms);
  }
}

function syncLiveTradingPoll() {
  if (mode.value !== "live") return;
  const open = isDomesticTradingSession();
  if (lastTradingSession === open) return;
  lastTradingSession = open;
  scheduleNextLiveRefresh();
}

/** 启动后实时行情由 liveTimer 轮询；面板定时器只负责未启动或其它来源。 */
function startLiveKlinePanelTimer() {
  scheduleNextLiveRefresh();
}

function updateLiveKlineCountdown() {
  syncLiveTradingPoll();
  const at = liveKlineNextRefreshAt.value;
  if (!at) {
    liveKlineSecondsLeft.value = null;
    return;
  }
  liveKlineSecondsLeft.value = Math.max(0, (at - Date.now()) / 1000).toFixed(1);
}

function armLiveKlineCountdown() {
  scheduleNextLiveRefresh();
}

function ensureLiveKlineTick() {
  if (liveKlineTickTimer) return;
  liveKlineTickTimer = setInterval(updateLiveKlineCountdown, 200);
}

function stopLiveKlineTick() {
  if (liveKlineTickTimer) clearInterval(liveKlineTickTimer);
  liveKlineTickTimer = undefined;
  liveKlineNextRefreshAt.value = null;
  liveKlineSecondsLeft.value = null;
}

const liveKlineRefreshLabel = computed(() => {
  if (liveKlineLoading.value) return "读取中…";
  if (liveKlineSecondsLeft.value != null) return `刷新 ${liveKlineSecondsLeft.value}s`;
  return "刷新";
});

function stopLiveKlineTimer() {
  if (liveKlineTimer) clearTimeout(liveKlineTimer);
  liveKlineTimer = undefined;
}

function syncLiveKlineView() {
  stopLiveKlineTimer();
  if (mode.value !== "live") {
    stopLiveKlineTick();
    lastTradingSession = undefined;
    return;
  }
  lastTradingSession = isDomesticTradingSession();
  ensureLiveKlineTick();
  void refreshLiveKline(running.value);
  startLiveKlinePanelTimer();
}

/** 连续涨跌规则按自己的周期取真实K线；取不到时，日线才退回用主周期合成。 */
async function fetchLiveStreakSeries(
  mainPoints: PricePoint[],
  market: string,
  code: string,
): Promise<Record<string, PricePoint[]>> {
  const needed = new Set<string>();
  for (const group of ruleGroups.value) {
    if (group.enabled === false) continue;
    for (const rule of group.rules)
      if (rule.kind === "streak" && rule.period) needed.add(rule.period);
  }
  const series: Record<string, PricePoint[]> = {};
  if (needed.has(period.value)) series[period.value] = mainPoints;
  const missing: string[] = [];
  for (const p of needed) {
    if (p === period.value) continue;
    try {
      const fetched = await fetchKlineWithSource(market, code, p as KlinePeriod, klineFetchOptions());
      series[p] = fetched.points;
    } catch {
      missing.push(klinePeriodLabel(p as KlinePeriod));
      if (p === "day" && period.value !== "day") series.day = dailyBarsFrom(mainPoints);
    }
  }
  liveKlineNote.value = missing.length
    ? `${missing.join("、")}K线未取到，连续涨跌暂按已有序列比较。`
    : "";
  return series;
}

function recomputeLiveKlineResult() {
  if (liveKlineScope !== liveScopeKey() || !config.value || !liveKlinePoints.value.length) {
    if (liveKlineScope !== liveScopeKey()) liveKlineResult.value = null;
    return;
  }
  try {
    liveKlineResult.value = runAutoT(
      {
        ...config.value,
        forceCloseAtEnd: false,
        seed: seedBeforeBar(
          liveKlinePoints.value,
          liveKlinePoints.value.length - 1,
          liveKlineSeed.value ? { price: liveKlineSeed.value } : undefined,
        ),
        sessionEnds: [],
        lastSessionOpen: liveKlineWindow.value?.lastSessionComplete === false,
        streakSeries: liveKlineStreak.value,
      },
      [normalizeLiveBar(liveKlinePoints.value[liveKlinePoints.value.length - 1], liveKlinePoints.value[liveKlinePoints.value.length - 2])],
    );
    liveKlineError.value = "";
  } catch (e) {
    liveKlineResult.value = null;
    liveKlineError.value = e instanceof Error ? e.message : String(e);
  }
}

async function refreshLiveKline(applyLive = false) {
  if (mode.value !== "live" || !selected.value) return;
  if (liveKlineLoading.value && !applyLive) return;
  const scope = liveScopeKey();
  const seq = ++liveKlineSeq;
  if (liveKlineScope !== scope) {
    liveKlinePoints.value = [];
    liveKlineResult.value = null;
    liveKlineWindow.value = null;
    liveKlineSeed.value = undefined;
    liveKlineStreak.value = {};
    liveKlineLabel.value = "";
    liveKlineNote.value = "";
    liveKlineError.value = "";
    liveKlineErrorCount.value = 0;
  }
  liveKlineLoading.value = true;
  try {
    const fetched = await fetchKlineWithSource(
      selected.value.market,
      selected.value.code,
      period.value,
      klineFetchOptions(),
    );
    if (seq !== liveKlineSeq || mode.value !== "live" || liveScopeKey() !== scope) return;
    const streakSeries = await fetchLiveStreakSeries(
      fetched.points,
      selected.value.market,
      selected.value.code,
    );
    if (seq !== liveKlineSeq || mode.value !== "live" || liveScopeKey() !== scope) return;
    liveKlineScope = scope;
    liveKlinePoints.value = fetched.points;
    if (livePoints.value.some((point) => !/^\d{4}[/-]/.test(point.time))) {
      livePoints.value = livePoints.value.map((point) => ({
        ...point,
        time: formatTradeTime(point.time, fetched.points),
      }));
    }
    stampShownResults([...livePoints.value, ...fetched.points]);
    liveKlineWindow.value = fetched.window;
    liveKlineSeed.value = fetched.seed?.price;
    liveKlineStreak.value = streakSeries;
    liveKlineLabel.value = `${klinePeriodLabel(period.value)} · ${klineSourceLabel(fetched.source)}`;
    if (applyLive || running.value) {
      if (applyFetchedBars(fetched.points, fetched.seed)) {
        recomputeLiveResult();
        status.value = running.value
          ? `实时模式运行中 · 已接收 ${livePoints.value.length} 根K线`
          : `实时模式 · 已接收 ${livePoints.value.length} 根K线`;
        persistLiveSession();
      } else if (!livePoints.value.length) {
        liveKlineError.value = "最新K线还没有成交量，无法按成交量规则判断";
      }
    }
    recomputeLiveKlineResult();
  } catch (e) {
    if (seq !== liveKlineSeq || mode.value !== "live") return;
    liveKlineErrorCount.value += 1;
    liveKlineError.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (seq === liveKlineSeq) {
      liveKlineLoading.value = false;
      armLiveKlineCountdown();
    }
  }
}

const liveLatestBar = computed(() => {
  const points = liveKlinePoints.value;
  if (!points.length) return null;
  const index = points.length - 1;
  const bar = ohlcvAt(points, index, liveKlineSeed.value);
  if (!bar) return null;
  const diagnosed = liveLatestDiagnosis.value?.changePct ?? liveKlineResult.value?.diagnostics?.[0]?.changePct;
  const prevText = index > 0 ? points[index - 1]?.price : liveKlineSeed.value;
  const prev = Number(prevText);
  const close = Number(bar.close);
  const changePct =
    diagnosed ??
    (Number.isFinite(close) && Number.isFinite(prev) && prev > 0
      ? (((close - prev) / prev) * 100).toFixed(2)
      : null);
  return {
    ...bar,
    changePct,
    changeLabel: signedChangeLabel(changePct),
    changeTone: changeTone(changePct),
  };
});

const liveLatestDiagnosis = computed(() => {
  const liveRows = liveResult.value?.diagnostics;
  if (liveRows?.length) return liveRows[liveRows.length - 1];
  const rows = liveKlineResult.value?.diagnostics;
  return rows?.length ? rows[rows.length - 1] : null;
});

const deletedPairKeys = ref<string[]>(
  loadDeletedPairKeys(deletedPairScope(settings.securityId, period.value, mode.value)),
);
function reloadDeletedPairKeys() {
  deletedPairKeys.value = loadDeletedPairKeys(
    deletedPairScope(settings.securityId, period.value, mode.value),
  );
}
watch(
  () => `${settings.securityId}|${period.value}|${mode.value}`,
  () => reloadDeletedPairKeys(),
);
const shown = computed(() => {
  const raw = mode.value === "backtest" ? result.value : liveResult.value;
  return raw ? removePairedCycles(raw, deletedPairKeys.value) : null;
});
const summary = computed(() => shown.value?.summary ?? null);

const manualTrades = ref<ManualTrade[]>(loadManualTrades());
watch(manualTrades, (next, prev) => {
  if (!cmsConfig.enabled || !prev) return;
  const prevIds = new Set(prev.map((item) => item.id));
  const added = next.filter((item) => !prevIds.has(item.id) && !item.closeTime);
  if (!added.length) return;
  for (const trade of added) {
    if (!cmsConnected.value) {
      manualTrades.value = manualTrades.value.filter((item) => item.id !== trade.id);
      error.value = "已启用招商证券实盘接口，但当前未连接券商，请先登录连接后再开仓（未添加到持仓）";
      appendCmsLog(error.value);
      continue;
    }
    const side: "buy" | "sell" = trade.direction === "forward" ? "buy" : "sell";
    const openKey = cmsPositionOpenKey(
      trade.securityId,
      period.value,
      trade.openTime,
      trade.openPrice,
      trade.direction,
    );
    const dedupKey = `cms-manual-open|${trade.id}`;
    void executeCmsOrder(side, trade.openPrice, trade.quantity, "做T管理实盘开仓", dedupKey).then(
      (res) => {
        if (res.ok) {
          markPositionOpenedByBroker(openKey, res.entrustNo);
          status.value = `券商实盘开仓已提交${res.entrustNo ? `（合同号 ${res.entrustNo}）` : ""}`;
        } else {
          manualTrades.value = manualTrades.value.filter((item) => item.id !== trade.id);
          error.value = `券商实盘开仓失败（未添加到持仓）：${res.message || "券商拒单"}`;
          appendCmsLog(error.value);
        }
      },
    );
  }
});
watch(manualTrades, () => saveManualTrades(manualTrades.value), { deep: true });

type OpenPositionRow = {
  key: string;
  manualId?: string;
  manual: boolean;
  cycle: string | number;
  type: "forward" | "reverse";
  quantity: string;
  openTime: string;
  openPrice: string;
  fills?: { price: string; quantity: string; time: string }[];
  lastTime: string;
  lastPrice: string;
  calendarDays: number;
  floating: string;
  openReason: string;
  reason: string;
  stopPrice: string;
  takeProfitPrice: string;
};

const timeSeries = computed(() =>
  mode.value === "live" ? [...livePoints.value, ...liveKlinePoints.value] : backtestPoints.value,
);

function tradeTimeText(time: string) {
  return formatTradeTime(time, timeSeries.value);
}

function remapDeletedPairKeys(before: SimCycle[], after: SimCycle[]) {
  if (!deletedPairKeys.value.length || before.length !== after.length) return;
  const mapped = new Map(before.map((cycle, index) => [cyclePairKey(cycle), cyclePairKey(after[index])]));
  const next = deletedPairKeys.value.map((key) => mapped.get(key) ?? key);
  if (next.some((key, index) => key !== deletedPairKeys.value[index])) {
    deletedPairKeys.value = next;
    saveDeletedPairKeys(deletedPairScope(settings.securityId, period.value, mode.value), next);
  }
}

function stampShownResults(series: Array<{ time: string }>) {
  if (!series.some((point) => /^\d{4}[/-]/.test(point.time))) return;
  if (result.value) {
    const before = result.value.cycles;
    result.value = stampResultTimes(result.value, series);
    remapDeletedPairKeys(before, result.value.cycles);
  }
  if (liveResult.value) {
    const before = liveResult.value.cycles;
    liveResult.value = stampResultTimes(liveResult.value, series);
    remapDeletedPairKeys(before, liveResult.value.cycles);
  }
  let manualChanged = false;
  const nextManual = manualTrades.value.map((trade) => {
    const openTime = formatTradeTime(trade.openTime, series);
    const closeTime = trade.closeTime ? formatTradeTime(trade.closeTime, series) : trade.closeTime;
    if (openTime === trade.openTime && closeTime === trade.closeTime) return trade;
    manualChanged = true;
    return { ...trade, openTime, ...(closeTime ? { closeTime } : {}) };
  });
  if (manualChanged) manualTrades.value = nextManual;
}

watch(timeSeries, (series) => stampShownResults(series), { deep: true });

/** 当前周期已启用的止盈/止损阈值。多条时取离开仓价最近的一档。 */
function nearestExitPrice(
  openPrice: string,
  type: "forward" | "reverse",
  kind: "move" | "stop",
  quantity = settings.quantity,
) {
  const asset = selected.value?.asset ?? "stock";
  const prices: string[] = [];
  for (const group of exitGroupRows.value) {
    if (group.enabled === false) continue;
    for (const rule of group.rules) {
      if (!rule.threshold || !(Number(rule.threshold) > 0)) continue;
      try {
        if (kind === "stop" && rule.kind === "stop")
          prices.push(positionExitPrice(openPrice, rule.threshold, type, asset, true));
        if (kind === "move" && rule.kind === "move")
          prices.push(positionExitPrice(openPrice, rule.threshold, type, asset));
        if (kind === "move" && rule.kind === "profit" && fees.value) {
          const solved = positionProfitPrice(
            openPrice,
            rule.threshold,
            type,
            asset,
            quantity,
            fees.value,
          );
          if (solved) prices.push(solved);
        }
      } catch {
        /* 开仓价或阈值无效时跳过该档。 */
      }
    }
  }
  if (!prices.length) return "—";
  const open = Number(openPrice);
  return prices.reduce((best, price) =>
    Math.abs(Number(price) - open) < Math.abs(Number(best) - open) ? price : best,
  );
}

const markPrice = computed(() => {
  const latest = quote.value?.latest?.trim();
  if (latest) return latest;
  const bar = liveLatestBar.value;
  return bar?.close ?? "";
});

const openPositionRows = computed((): OpenPositionRow[] => {
  const rows: OpenPositionRow[] = [];
  const positions = shown.value?.openPositions?.length
    ? shown.value.openPositions
    : shown.value?.openPosition
      ? [shown.value.openPosition]
      : [];
  for (const pos of positions) {
    const posTrack = getBrokerOrderTrack({
      openTime: pos.openTime,
      openPrice: pos.openPrice,
      type: pos.type,
      fills: pos.fills,
    });
    const posPending = posTrack?.stage === "pending";
    if (posTrack?.stage !== "cancelled") rows.push({
      key: `strategy-${pos.cycle}`,
      manual: false,
      cycle: pos.cycle,
      type: pos.type,
      quantity: pos.quantity,
      openTime: pos.openTime,
      openPrice: pos.avgOpenPrice || pos.openPrice,
      fills: pos.fills,
      lastTime: pos.lastTime,
      lastPrice: pos.lastPrice,
      calendarDays: pos.calendarDays,
      floating: posPending ? "0.00" : pos.floating,
      openReason: pos.openReason,
      reason: posPending ? "等待券商成交" : pos.reason,
      stopPrice:
        pos.customStopPrice ||
        nearestExitPrice(pos.avgOpenPrice || pos.openPrice, pos.type, "stop", pos.quantity),
      takeProfitPrice:
        pos.customTakeProfitPrice ||
        nearestExitPrice(pos.avgOpenPrice || pos.openPrice, pos.type, "move", pos.quantity),
    });
  }
  const asset = selected.value?.asset ?? "stock";
  const feeProfile = fees.value;
  const mark = markPrice.value;
  const lastTime =
    liveLatestBar.value?.time ?? positions[0]?.lastTime ?? manualNowText();
  let manualNo = 0;
  for (const trade of manualTrades.value) {
    if (
      trade.closeTime ||
      trade.securityId !== settings.securityId ||
      !manualTradeMatchesMode(trade, mode.value)
    )
      continue;
    const track = getBrokerOrderTrack({
      openTime: trade.openTime,
      openPrice: trade.openPrice,
      type: trade.direction,
    });
    if (track?.stage === "cancelled") continue;
    const isPending = track?.stage === "pending";
    manualNo++;
    rows.push({
      key: `manual-${trade.id}`,
      manualId: trade.id,
      manual: true,
      cycle: `M${manualNo}`,
      type: trade.direction,
      quantity: trade.quantity,
      openTime: trade.openTime,
      openPrice: trade.openPrice,
      lastTime: mark ? lastTime : "—",
      lastPrice: mark || "—",
      calendarDays: manualDaysHeld(trade),
      floating: isPending
        ? "0.00"
        : feeProfile
          ? manualFloating(trade, mark, asset, feeProfile)
          : "0.00",
      openReason: "手动开仓",
      reason: isPending ? "等待券商成交" : "等待手动平仓",
      stopPrice: trade.customStopPrice || nearestExitPrice(trade.openPrice, trade.direction, "stop"),
      takeProfitPrice:
        trade.customTakeProfitPrice || nearestExitPrice(trade.openPrice, trade.direction, "move"),
    });
  }
  return rows;
});

type PairCycle = SimCycle & { manualId?: string };

const displayCycles = computed((): PairCycle[] => {
  const base = shown.value?.cycles ?? [];
  const asset = selected.value?.asset ?? "stock";
  const feeProfile = fees.value;
  if (!feeProfile) return [...base];
  let index = base.length;
  const extra: PairCycle[] = [];
  for (const trade of manualTrades.value) {
    if (
      !trade.closeTime ||
      trade.securityId !== settings.securityId ||
      !manualTradeMatchesMode(trade, mode.value)
    )
      continue;
    index += 1;
    const cycle = manualTradeToCycle(trade, index, asset, feeProfile);
    if (cycle) extra.push({ ...cycle, manualId: trade.id });
  }
  return [...base, ...extra];
});

function deletePairCycle(cycle: PairCycle) {
  const label = `${cycle.type === "forward" ? "正T" : "反T"} ${tradeTimeText(cycle.openTime)} → ${tradeTimeText(cycle.closeTime)}`;
  const scope = deletedPairScope(settings.securityId, period.value, mode.value);
  // 桌面端 WebView 里 window.confirm() 可能直接返回 false，改用应用内确认弹窗
  openCmsConfirm("删除配对明细", `确定删除这条配对？\n${label}`, "删除", () => {
    if (cycle.manualId) {
      manualTrades.value = manualTrades.value.filter((trade) => trade.id !== cycle.manualId);
      status.value = "已删除配对明细";
      return;
    }
    if (scope !== deletedPairScope(settings.securityId, period.value, mode.value)) return;
    const key = cyclePairKey(cycle);
    const stored = loadDeletedPairKeys(scope);
    const next = [...new Set([...stored, ...deletedPairKeys.value, key])];
    deletedPairKeys.value = next;
    saveDeletedPairKeys(scope, next);
    status.value = "已删除配对明细";
  });
}

function cycleConfirmPeriodText(cycle: SimCycle): string {
  if (cycle.openPathPeriod) return klinePeriodLabel(cycle.openPathPeriod as KlinePeriod);
  return `${klinePeriodLabel(period.value)}（主周期）`;
}

const hasResultView = computed(
  () => !!shown.value || displayCycles.value.length > 0 || openPositionRows.value.length > 0,
);

async function closeOpenRow(row: OpenPositionRow) {
  error.value = "";
  const price = markPrice.value.trim();
  if (!price || Number(price) <= 0) {
    error.value = "暂无可用现价，无法平仓";
    return;
  }
  if (row.manual && row.manualId) {
    const feeProfile = fees.value;
    const asset = selected.value?.asset;
    if (!feeProfile || !asset) {
      error.value = "请先确认费率";
      return;
    }
    const trade = manualTrades.value.find((item) => item.id === row.manualId);
    if (!trade) return;
    const closed = closeManualTrade(trade, price, asset, feeProfile);
    if (!closed) {
      error.value = "平仓价无效";
      return;
    }
    const openKey = cmsPositionOpenKey(
      settings.securityId,
      period.value,
      row.openTime,
      row.openPrice,
      row.type,
    );
    if (cmsConfig.enabled) {
      if (!cmsConnected.value) {
        error.value = "已启用招商证券实盘接口，但当前未连接券商，无法提交实盘平仓";
        appendCmsLog(error.value);
        return;
      }
      if (isBrokerPendingRow(row)) {
        const track = getBrokerOrderTrack(row);
        error.value = `开仓委托（合同号 ${track?.entrustNo || "—"}）尚未成交，禁止反向平仓`;
        appendCmsLog(error.value);
        return;
      }
      const closeSide: "buy" | "sell" = row.type === "forward" ? "sell" : "buy";
      const dedupKey = `cms-manual-close|${row.manualId}|${price}`;
      const res = await executeCmsOrder(closeSide, price, row.quantity, "做T管理实盘平仓", dedupKey);
      if (!res.ok) {
        error.value = `券商实盘平仓失败（持仓未变动）：${res.message || "券商拒单"}`;
        appendCmsLog(error.value);
        return;
      }
      unmarkPositionOpenedByBroker(openKey);
    }
    manualTrades.value = manualTrades.value.map((item) => (item.id === row.manualId ? closed : item));
    status.value = `平仓 @ ${price}，净利 ${fmt(closed.net)} 元 · 已写入配对明细`;
    return;
  }
  if (!config.value) {
    error.value = "请先确认参数与费率";
    return;
  }
  const current = shown.value;
  const closing = (current?.openPositions ?? (current?.openPosition ? [current.openPosition] : []))
    .find((item) => item.cycle === row.cycle) ?? current?.openPosition;
  if (!current || !closing) return;
  if (
    mode.value === "live" &&
    cmsConfig.enabled &&
    cmsConfig.autoTrade &&
    !isBrokerFilledRow(closing)
  ) {
    const track = getBrokerOrderTrack(closing);
    error.value = `开仓委托（合同号 ${track?.entrustNo || "—"}）尚未成交，禁止反向平仓`;
    appendCmsLog(error.value);
    return;
  }
  const closeTime =
    mode.value === "live"
      ? manualNowText()
      : (liveLatestBar.value?.time ?? closing.lastTime ?? manualNowText());
  const next = closeOpenLegAtPrice(current, config.value, price, closeTime, "手动平仓", closing.cycle);
  if (!next) {
    error.value = "平仓价无效";
    return;
  }
  if (mode.value === "live") {
    liveResult.value = next;
    liveLastCommitted = true;
    persistLiveSession();
  } else {
    result.value = next;
  }
  status.value = `平仓 @ ${price}，净利 ${fmt(next.cycles[next.cycles.length - 1]?.net)} 元 · 已写入配对明细`;
}

function normalizeExitPrice(raw: string): string | null {
  const text = raw.trim();
  if (!text || text === "—") return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  const digits = selected.value?.asset === "etf" ? 3 : 2;
  return value.toFixed(digits);
}

function exitPriceSideOk(
  openPrice: string,
  type: "forward" | "reverse",
  kind: "stop" | "take",
  price: string,
) {
  const open = Number(openPrice);
  const next = Number(price);
  if (kind === "stop") return type === "forward" ? next < open : next > open;
  return type === "forward" ? next > open : next < open;
}

function patchCheckpointExitPrices(
  checkpoint: AutoTCheckpoint | null,
  cycle: number,
  prices: { stopPrice?: string | null; takeProfitPrice?: string | null },
) {
  if (!checkpoint) return checkpoint;
  const patchLeg = (leg: NonNullable<AutoTCheckpoint["open"]>) => {
    if (leg.cycle !== cycle) return leg;
    const next = { ...leg };
    if (prices.stopPrice === null) delete next.customStopPrice;
    else if (prices.stopPrice) next.customStopPrice = prices.stopPrice;
    if (prices.takeProfitPrice === null) delete next.customTakeProfitPrice;
    else if (prices.takeProfitPrice) next.customTakeProfitPrice = prices.takeProfitPrice;
    return next;
  };
  const opens = (checkpoint.opens?.length ? checkpoint.opens : checkpoint.open ? [checkpoint.open] : [])
    .filter((item): item is NonNullable<typeof item> => !!item)
    .map(patchLeg);
  return { ...checkpoint, open: opens[0] ?? null, opens };
}

function closeEditedExitIfHit(cycle: number) {
  if (mode.value !== "live" || !config.value || !liveResult.value) return;
  const pos = liveOpenPositions(liveResult.value).find((item) => item.cycle === cycle);
  if (!pos) return;
  if (cmsConfig.enabled && cmsConfig.autoTrade && !isBrokerFilledRow(pos)) return;
  const bar = livePoints.value[livePoints.value.length - 1];
  const leg = (liveResult.value.checkpoint.opens ?? (liveResult.value.checkpoint.open ? [liveResult.value.checkpoint.open] : []))
    .find((item) => item?.cycle === cycle);
  if (!bar || !leg) return;
  const held = livePoints.value.length - 1 - leg.index;
  const stopRule = exitGroupRows.value
    .flatMap((group) => (group.enabled === false ? [] : group.rules))
    .find((rule) => rule.kind === "stop");
  const cooldown = stopRule?.cooldownBars ?? 2;
  const stopHit =
    !!leg.customStopPrice &&
    held >= cooldown &&
    customExitTouched(leg.type, "stop", leg.customStopPrice, bar.price, bar.high, bar.low);
  const takeHit =
    !!leg.customTakeProfitPrice &&
    customExitTouched(leg.type, "take", leg.customTakeProfitPrice, bar.price, bar.high, bar.low);
  if (!stopHit && !takeHit) return;
  const price = stopHit ? leg.customStopPrice! : leg.customTakeProfitPrice!;
  const reason = stopHit ? "达到逆向止损" : "达到涨跌幅度";
  const next = closeOpenLegAtPrice(liveResult.value, config.value, price, manualNowText(), reason, cycle);
  if (!next) return;
  liveResult.value = next;
  liveLastCommitted = true;
  persistLiveSession();
  status.value = `平仓 @ ${price}，净利 ${fmt(next.cycles[next.cycles.length - 1]?.net)} 元 · 已写入配对明细`;
}

function closeTouchedCustomExits() {
  if (mode.value !== "live" || !liveResult.value) return;
  for (const pos of [...liveOpenPositions(liveResult.value)]) {
    if (!pos.customStopPrice && !pos.customTakeProfitPrice) continue;
    closeEditedExitIfHit(pos.cycle);
  }
}

function beginExitEdit(row: OpenPositionRow) {
  editingExitKey.value = row.key;
  exitStopDraft.value = row.stopPrice === "—" ? "" : row.stopPrice;
  exitTakeDraft.value = row.takeProfitPrice === "—" ? "" : row.takeProfitPrice;
  exitPriceError.value = "";
}

function cancelExitEdit() {
  editingExitKey.value = "";
  exitPriceError.value = "";
}

function readExitDraft(raw: string): string | null | undefined {
  const cleared = !raw.trim() || raw.trim() === "—";
  if (cleared) return null;
  return normalizeExitPrice(raw) ?? undefined;
}

function saveExitEdit(row: OpenPositionRow) {
  error.value = "";
  exitPriceError.value = "";
  const stopPrice = readExitDraft(exitStopDraft.value);
  const takeProfitPrice = readExitDraft(exitTakeDraft.value);
  if (stopPrice === undefined || takeProfitPrice === undefined) {
    exitPriceError.value = "止盈价和止损价须为大于 0 的数字";
    return;
  }
  if (stopPrice && !exitPriceSideOk(row.openPrice, row.type, "stop", stopPrice)) {
    exitPriceError.value = row.type === "forward" ? "正T止损价须低于开仓价" : "反T止损价须高于开仓价";
    return;
  }
  if (takeProfitPrice && !exitPriceSideOk(row.openPrice, row.type, "take", takeProfitPrice)) {
    exitPriceError.value = row.type === "forward" ? "正T止盈价须高于开仓价" : "反T止盈价须低于开仓价";
    return;
  }
  const prices = { stopPrice, takeProfitPrice };
  if (row.manual && row.manualId) {
    manualTrades.value = manualTrades.value.map((trade) => {
      if (trade.id !== row.manualId) return trade;
      const next = { ...trade };
      if (stopPrice) next.customStopPrice = stopPrice;
      else delete next.customStopPrice;
      if (takeProfitPrice) next.customTakeProfitPrice = takeProfitPrice;
      else delete next.customTakeProfitPrice;
      return next;
    });
    editingExitKey.value = "";
    return;
  }
  const current = mode.value === "live" ? liveResult.value : result.value;
  if (!current) return;
  const next = setOpenExitPrices(current, Number(row.cycle), prices);
  if (!next) return;
  if (mode.value === "live") {
    liveResult.value = next;
    liveBeforeLast = patchCheckpointExitPrices(liveBeforeLast, Number(row.cycle), prices);
    persistLiveSession();
    closeEditedExitIfHit(Number(row.cycle));
  } else {
    result.value = next;
  }
  editingExitKey.value = "";
}

/** Plain-language meaning of every rule kind, shown by the 规则明细 button. */
const RULE_EXPLAIN: Record<RuleKindConfig, string> = {
  change: "按盘中最高/最低价相对上一收盘的涨跌幅判断；正T要求下跌（看最低价跌幅），反T要求上涨（看最高价涨幅），触及阈值即按触发价开仓。",
  volume: "成交量达到近期均量的设定倍数；单独使用时还要求当根K线方向正确。",
  deviation: "价格偏离均价线达到阈值；正T要求低于均价线、反T要求高于均价线。",
  time: "仅在该时间窗口内允许开仓。",
  streak: "连续N根同向涨跌且幅度达标。前面各根看收盘价，当前这根看盘中最高/最低价；连跌触发正T、连涨触发反T，可指定K线周期。",
  deadline: "开仓后到达该时刻，若平仓规则未命中则按当根收盘价平仓（不是开仓信号）。",
  batchOpen: "开仓条件命中后先开第一批；正T再跌、反T再涨达到设定幅度再开下一批，直到开满每次T数量。它不参与开仓信号的且/或判断。合批开启时，后续批次成交后并入第一笔，按最新成本重算止盈价和止损价；合批关闭时，各批独立持仓，各自按自己的开仓价止盈止损。",
  move: "持仓浮盈达到单股浮度阈值；盘中触及目标价即按目标价成交，不用收盘价。开仓当根也可以止盈平仓。",
  profit: "从开仓价起算扣费后的净盈亏达到阈值即平仓。正T按卖出价、反T按回补价计算；盘中触及目标价按目标价成交。只用于平仓规则。",
  stop: "持仓浮亏达到逆向止损阈值即平仓，优先于盈利条件。冷却按开仓之后的K线根数计算，开仓当根不算。默认 2：开仓当根和下一根都不止损。",
  exitTime: "进入平仓时间窗口后按当根收盘价平仓。",
  stagnation: "出现过更有利价格后，连续N根K线未达浮度即平仓。",
  hold: "持仓达到设定根数后按收盘价时间止损。",
  holdDays: "持仓满设定自然日后平仓，可跨夜；启用后交易日末不再强制平仓。",
};

/** OHLCV of one bar. Sources may omit open/high/low or store cumulative volume only. */
function ohlcvAt(points: PricePoint[], i: number, seedPrice = seed.value?.price) {
  const p = points[i];
  if (!p) return null;
  const prev = i > 0 ? points[i - 1] : null;
  const close = p.price;
  const open = p.open ?? prev?.price ?? seedPrice ?? close;
  const high = p.high ?? String(Math.max(Number(open), Number(close)));
  const low = p.low ?? String(Math.min(Number(open), Number(close)));
  const dayKey = (t: string) =>
    /^\d{4}[/-]\d{1,2}[/-]\d{1,2}/.test(t) || /^\d{1,2}\/\d{1,2}/.test(t) ? barDayKey(t) : "single";
  const sameDay = !!prev && dayKey(p.time) === dayKey(prev.time);
  const volume =
    p.barVolume ??
    (sameDay ? String(Math.max(0, Number(p.volume ?? 0) - Number(prev!.volume ?? 0))) : p.volume ?? "0");
  const amount =
    p.barAmount ??
    (sameDay && p.amount != null && prev!.amount != null
      ? (Number(p.amount) - Number(prev!.amount)).toFixed(2)
      : p.amount ?? null);
  return { index: i, time: p.time, open, high, low, close, volume, amount };
}
const STEP_WINDOW = 60;
const stepBar = computed(() => backtestPoints.value[stepIndex.value] ?? null);
/** Clock text for a bar: "2026/12/14 10:45" → "10:45"; daily bars keep the date. */
function barTimeLabel(time: string) {
  const clock = /(?:^|\s)(\d{1,2}:\d{2})(?::\d{2})?$/.exec(time);
  if (!clock) return time;
  return clock[1].length === 4 ? `0${clock[1]}` : clock[1];
}
function signedChangeLabel(pct: string | null | undefined) {
  if (pct == null || pct === "") return "—";
  const n = Number(pct);
  if (!Number.isFinite(n)) return "—";
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}
function changeTone(pct: string | null | undefined) {
  if (pct == null || pct === "") return "";
  const n = Number(pct);
  if (!Number.isFinite(n) || n === 0) return "";
  return n > 0 ? "up" : "down";
}
/** Engine diagnosis first (昨收/上一根口径); fallback to the previous close. */
function barChangePct(i: number): string | null {
  const diagnosed = result.value?.diagnostics?.[i]?.changePct;
  if (diagnosed != null) return diagnosed;
  const points = backtestPoints.value;
  const cur = Number(points[i]?.price);
  const prevText =
    i > 0 ? points[i - 1]?.price : seed.value?.price;
  const prev = Number(prevText);
  if (!Number.isFinite(cur) || !Number.isFinite(prev) || prev <= 0) return null;
  return (((cur - prev) / prev) * 100).toFixed(2);
}
const stepOhlcv = computed(() => {
  const bar = ohlcvAt(backtestPoints.value, stepIndex.value);
  if (!bar) return null;
  const changePct = barChangePct(stepIndex.value);
  return {
    ...bar,
    timeLabel: barTimeLabel(bar.time),
    changePct,
    changeLabel: signedChangeLabel(changePct),
    changeTone: changeTone(changePct),
  };
});
const stepWindow = computed(() => {
  const pts = backtestPoints.value;
  const start = Math.max(0, stepIndex.value - STEP_WINDOW + 1);
  const bars: Array<
    NonNullable<ReturnType<typeof ohlcvAt>> & {
      timeLabel: string;
      changePct: string | null;
      changeLabel: string;
      changeTone: string;
    }
  > = [];
  for (let i = start; i <= stepIndex.value; i++) {
    const bar = ohlcvAt(pts, i);
    if (!bar) continue;
    const changePct = barChangePct(i);
    bars.push({
      ...bar,
      timeLabel: barTimeLabel(bar.time),
      changePct,
      changeLabel: signedChangeLabel(changePct),
      changeTone: changeTone(changePct),
    });
  }
  return bars;
});
const stepDiagnosis = computed(() => shown.value?.diagnostics?.[stepIndex.value] ?? null);
function stepPrev() {
  if (stepIndex.value > 0) stepIndex.value -= 1;
}
function stepNext() {
  if (stepIndex.value < backtestPoints.value.length - 1) stepIndex.value += 1;
}
function diagnosisResult(d: BarDiagnostic | null | undefined) {
  if (!d) return "无诊断";
  if (d.action && d.closed) return `${d.action}；平仓：${d.closed}`;
  if (d.action) return d.action;
  if (d.closed) return `平仓：${d.closed}`;
  return d.blocked || "无开平仓";
}
function signedTimes(times: string | null | undefined) {
  return times == null || times === "" ? "—" : `${times}×`;
}

const hoverIndex = ref<number | null>(null);
const hoverPos = ref({ left: 12, top: 12 });
function setHover(index: number, event?: MouseEvent) {
  hoverIndex.value = index;
  if (!event) return;
  const wrap = (event.currentTarget as Element | null)?.closest(".lab-step-chart-wrap");
  if (!wrap) return;
  const rect = wrap.getBoundingClientRect();
  const left = Math.min(Math.max(8, event.clientX - rect.left + 14), Math.max(8, rect.width - 230));
  const top = Math.min(Math.max(8, event.clientY - rect.top + 14), Math.max(8, rect.height - 168));
  hoverPos.value = { left, top };
}
function clearHover() {
  hoverIndex.value = null;
}
watch(stepIndex, (index) => {
  if (hoverIndex.value != null && hoverIndex.value > index) hoverIndex.value = null;
});
const hoverBar = computed(() => {
  const index = hoverIndex.value;
  if (index == null) return null;
  const bar = ohlcvAt(backtestPoints.value, index);
  if (!bar) return null;
  const changePct = barChangePct(index);
  const diagnosis = result.value?.diagnostics?.[index] ?? null;
  const marks = tradeMarksUpTo(stepIndex.value).filter((m) => m.index === index);
  return {
    ...bar,
    changeLabel: signedChangeLabel(changePct),
    changeTone: changeTone(changePct),
    diagnosis,
    result: diagnosisResult(diagnosis),
    openMark: marks.find((m) => m.kind === "open") ?? null,
    closeMark: marks.find((m) => m.kind === "close") ?? null,
  };
});

type StepTradeMark = {
  index: number;
  kind: "open" | "close";
  side: "buy" | "sell";
  price: string;
  reason: string;
  cycle: number;
};
/** First fill of a cycle is the open; the later fill is the close. */
function tradeMarksUpTo(step: number): StepTradeMark[] {
  const trades = result.value?.trades ?? [];
  const opened = new Set<number>();
  const marks: StepTradeMark[] = [];
  for (const trade of trades) {
    if (trade.index > step) break;
    const kind = opened.has(trade.cycle) ? "close" : "open";
    opened.add(trade.cycle);
    marks.push({
      index: trade.index,
      kind,
      side: trade.side,
      price: trade.price,
      reason: trade.reason,
      cycle: trade.cycle,
    });
  }
  return marks;
}

/** Candlestick + volume geometry for the last STEP_WINDOW bars up to stepIndex. */
const stepChart = computed(() => {
  const bars = stepWindow.value;
  if (!bars.length) return null;
  const width = 720;
  const height = 320;
  const pad = { l: 36, r: 12, t: 26, b: 58 };
  const priceH = 132;
  const markerBand = 22;
  const volumeTop = pad.t + priceH + markerBand;
  const volumeH = 40;
  const labelTop = volumeTop + volumeH + 12;
  const values = bars.flatMap((b) => [Number(b.high), Number(b.low)]);
  const maxPrice = Math.max(...values);
  const minPrice = Math.min(...values);
  const span = maxPrice - minPrice || 1;
  const priceY = (v: number) => pad.t + ((maxPrice - v) / span) * priceH;
  const slot = (width - pad.l - pad.r) / bars.length;
  const bodyW = Math.max(2, Math.min(10, slot * 0.62));
  const maxVolume = Math.max(1, ...bars.map((b) => Number(b.volume) || 0));
  const rotateLabels = slot < 36;
  const marks = tradeMarksUpTo(stepIndex.value);
  const marksByIndex = new Map<number, StepTradeMark[]>();
  for (const mark of marks) {
    const list = marksByIndex.get(mark.index) ?? [];
    list.push(mark);
    marksByIndex.set(mark.index, list);
  }
  const candles = bars.map((bar, k) => {
    const x = pad.l + k * slot + slot / 2;
    const up = Number(bar.close) >= Number(bar.open);
    const barVolH = ((Number(bar.volume) || 0) / maxVolume) * volumeH;
    const wickTop = priceY(Number(bar.high));
    const wickBottom = priceY(Number(bar.low));
    const barMarks = marksByIndex.get(bar.index) ?? [];
    const openMark = barMarks.find((m) => m.kind === "open") ?? null;
    const closeMark = barMarks.find((m) => m.kind === "close") ?? null;
    const closeY = Math.max(pad.t + 2, wickTop - 14);
    const openY = Math.min(volumeTop - 14, wickBottom + 12);
    return {
      key: bar.index,
      x,
      wickTop,
      wickBottom,
      bodyTop: priceY(Math.max(Number(bar.open), Number(bar.close))),
      bodyH: Math.max(1, Math.abs(priceY(Number(bar.open)) - priceY(Number(bar.close)))),
      up,
      volumeTop: volumeTop + volumeH - barVolH,
      volumeH: barVolH,
      current: bar.index === stepIndex.value,
      hovered: bar.index === hoverIndex.value,
      timeLabel: bar.timeLabel,
      changeLabel: bar.changeLabel,
      changeTone: bar.changeTone,
      openMark,
      closeMark,
      closeY,
      openY,
      closePoints: closeMark
        ? `${x},${closeY + 6} ${x - 5},${closeY} ${x + 5},${closeY}`
        : "",
      openPoints: openMark
        ? `${x},${openY - 6} ${x - 5},${openY} ${x + 5},${openY}`
        : "",
    };
  });
  return {
    width,
    height,
    pad,
    slot,
    bodyW,
    volumeTop,
    volumeH,
    priceBottom: pad.t + priceH,
    labelTop,
    rotateLabels,
    candles,
    maxPrice,
    minPrice,
  };
});
</script>

<template>
  <section class="auto-lab">
    <div class="lab-head">
      <div>
        <h2>T策略</h2>
        <p>可组合信号（单根涨跌幅 / 成交量倍数 / 均价线偏离）+ 可配置平仓规则 · 先回测验证，再实时模式 · 不连接券商</p>
      </div>
      <div class="segmented">
        <button :class="{ active: mode === 'backtest' }" @click="mode = 'backtest'">历史回测</button>
        <button :class="{ active: mode === 'live' }" @click="mode = 'live'">实时模式</button>
      </div>
    </div>

    <div ref="gridEl" class="lab-grid" :style="{ '--lab-left-width': leftWidth + 'px' }">
      <aside class="lab-panel lab-config">
        <div class="section-heading">
          <h3>策略参数</h3>
          <div class="lab-quick">
            <button
              type="button"
              :class="{ primary: !cmsConnected }"
              @click="emit('open-broker-login')"
            >
              {{ cmsConnected ? "实盘已连接 · 设置" : "连接实盘" }}
            </button>
            <button type="button" @click="exportStrategyParams">导出策略参数</button>
            <button type="button" @click="strategyFileInput?.click()">导入策略参数</button>
            <select
              v-model="importSourceMode"
              class="lab-import-source"
              aria-label="导入参数覆盖来源"
              title="选择用文件中的哪类参数覆盖当前页（历史回测 / 实时模式）同证券同周期的参数"
            >
              <option value="auto">导入：自动匹配</option>
              <option value="backtest">导入：用回测参数覆盖当前页</option>
              <option value="live">导入：用实时参数覆盖当前页</option>
            </select>
            <input
              ref="strategyFileInput"
              class="lab-file"
              type="file"
              accept="application/json,.json"
              @change="importStrategyParams"
            />
          </div>
        </div>

        <label class="lab-field" title="选择当前做T的证券。策略参数按「证券 + K线周期」分别保存，换证券或周期不会互相覆盖。">
          <span>证券（每证券 + 每周期独立参数）</span>
          <div class="lab-security-pick">
            <select
              :class="{ 'is-live-started': liveStartedIds.includes(settings.securityId) }"
              :value="settings.securityId"
              @change="onSecurityChange(($event.target as HTMLSelectElement).value)"
            >
              <option
                v-for="s in securities"
                :key="s.id"
                :value="s.id"
                :class="{ 'is-live-started': liveStartedIds.includes(s.id) }"
              >
                {{ s.name }} {{ s.code }}（{{ s.asset === "stock" ? "股票" : "ETF" }}）{{ liveStartedIds.includes(s.id) ? " · 已启动" : "" }}
              </option>
            </select>
            <span v-if="liveStartedIds.includes(settings.securityId)" class="lab-live-flag">已启动</span>
          </div>
        </label>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showBasics"
          @click="showBasics = !showBasics"
        >
          <span class="lab-collapse-arrow">{{ showBasics ? "▾" : "▸" }}</span>
          <span>交易基础设置</span>
          <span class="lab-collapse-tag">{{ basicsSummary }}</span>
        </button>
        <div v-show="showBasics" class="lab-basics">
          <label class="lab-field" title="回测和规则判断使用的K线周期。不同周期参数独立，15分钟不会套用5分钟的参数。切换时自动保存旧周期并载入新周期。">
            <span>K线周期（切换时自动保存/载入专属参数）</span>
            <select :value="period" @change="onPeriodChange(($event.target as HTMLSelectElement).value as KlinePeriod)">
              <option v-for="p in KLINE_PERIODS" :key="p.value" :value="p.value">
                {{ p.label }}
              </option>
            </select>
          </label>

          <div class="lab-quick">
            <button @click="useAccountPosition">带入账本持仓</button>
            <button @click="useQuotePrice">带入最新价</button>
          </div>

          <div class="lab-field-row">
            <label class="lab-field" title="始终保留、不参与做T的股数。正T买入和反T卖出都不会动用这部分仓位。">
              <span>底仓数量（不做T）</span>
              <input v-model="settings.baseQuantity" inputmode="numeric" />
            </label>
            <label class="lab-field" title="可以用来做T的股数。正T先买后卖会占用可卖数量，T+1 下当日买进的部分次日才恢复。">
              <span>可做T数量</span>
              <input v-model="settings.tradableQuantity" inputmode="numeric" />
            </label>
          </div>
          <label class="lab-field" title="每一轮做T的总股数，不能超过可做T数量。添加分批开仓规则后，这一数量会拆成多批。数量越大，同样涨跌幅下的盈亏越大。">
            <span>每次T数量（不超过可做T数量）</span>
            <input v-model="settings.quantity" inputmode="numeric" />
          </label>

          <label class="lab-field" title="正T买入需要足够现金支付成交额和费用。现金不足时该笔正T不会开仓。">
            <span>可用现金（元）</span>
            <input v-model="settings.cash" inputmode="decimal" />
          </label>

          <label class="lab-field" title="双向：下跌开正T、上涨开反T。仅正T只做先买后卖，仅反T只做先卖后买。">
            <span>做T方向</span>
            <select v-model="settings.direction">
              <option value="both">双向（正T + 反T）</option>
              <option value="forward">仅正T（先买后卖）</option>
              <option value="reverse">仅反T（先卖后买）</option>
            </select>
          </label>

          <label class="lab-field" title="本次回测或实时会话最多完成的开仓次数。填 0 表示不限制。">
            <span>最多次数（0不限）</span>
            <input v-model="settings.maxCycles" inputmode="numeric" />
          </label>
          <label class="lab-field" title="一笔开仓后，至少再过这么多根K线才允许下一次开仓。默认 1：开仓当根不再开新仓，下一根可以开。">
            <span>开仓冷却K线根数</span>
            <input v-model="settings.openCooldownBars" inputmode="numeric" />
          </label>
        </div>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showGlobalRules"
          @click="showGlobalRules = !showGlobalRules"
        >
          <span class="lab-collapse-arrow">{{ showGlobalRules ? "▾" : "▸" }}</span>
          <span>全局规则</span>
          <span class="lab-collapse-tag" :class="{ off: !globalRuleRows.length }">
            {{ globalRuleRows.length ? `已添加 ${globalRuleRows.length} 条` : "未添加" }}
          </span>
        </button>
        <div v-show="showGlobalRules" class="lab-rules lab-global-rules">
          <div class="lab-group-title">
            <span>全局规则列表（对当前证券和周期生效）</span>
          </div>
          <div v-for="(rule, gi) in globalRuleRows" :key="`global-${gi}`" class="lab-rule-group">
            <div class="lab-rule-head">
              <div class="lab-rule-meta">
                <span class="lab-kind-wrap">
                  <span class="lab-kind-ghost" aria-hidden="true">{{ globalRuleLabels[rule.kind] }}</span>
                  <select
                    class="lab-rule-kind"
                    :value="rule.kind"
                    title="选择全局规则"
                    @change="changeGlobalRuleKind(gi, ($event.target as HTMLSelectElement).value as GlobalRuleKindConfig)"
                  >
                    <option v-for="k in globalRuleKindsForRow(rule)" :key="k" :value="k">{{ globalRuleLabels[k] }}</option>
                  </select>
                </span>
                <label class="lab-inline-field">
                  <span>子规则关系</span>
                  <select class="lab-group-logic" v-model="rule.logic" title="全局子规则比较类型">
                    <option value="and">且（全部满足）</option>
                    <option value="or">或（任一满足）</option>
                  </select>
                </label>
              </div>
              <div class="lab-rule-params">
                <button class="lab-rule-remove" @click="globalRuleRows.splice(gi, 1)">删除规则</button>
              </div>
            </div>
            <small v-if="rule.kind === 'entry'" class="lab-field-hint">组合规则命中后，还必须满足这里的开仓条件才会开仓。可添加全部开仓规则。开仓委托超时未成交自动撤单也放在这里，只处理招商证券实盘委托，不参与且/或判断。</small>
            <small v-else-if="rule.kind === 'exit'" class="lab-field-hint">持仓期间始终检查。命中后直接平仓，不依赖平仓组合。可添加全部平仓规则。</small>
            <fieldset class="lab-subrules-box">
              <legend>子规则（{{ rule.logic === "or" ? "或" : "且" }}）</legend>
              <div v-for="(sub, ri) in rule.rules ?? []" :key="`global-${gi}-r${ri}`" class="lab-rule-row">
                <div class="lab-rule-head">
                  <div class="lab-rule-meta">
                    <span class="lab-kind-wrap">
                      <span class="lab-kind-ghost" aria-hidden="true">{{ ruleOptionLabels[sub.kind] }}</span>
                      <select
                        class="lab-rule-kind"
                        :value="sub.kind"
                        title="子规则类型"
                        @change="changeGlobalSubRuleKind(rule, ri, ($event.target as HTMLSelectElement).value as GlobalSubRuleKindConfig)"
                      >
                        <option v-for="k in globalSubKinds(rule, sub)" :key="k" :value="k">{{ ruleOptionLabels[k] }}</option>
                      </select>
                    </span>
                  </div>
                  <div class="lab-rule-params">
                    <label
                      v-if="sub.kind === 'openCancel'"
                      class="lab-field lab-field-inline lab-rule-param"
                      title="从提交开仓委托开始计时。超时仍未全部成交则自动撤单。默认 30 秒。"
                    >
                      <span>未成交秒数</span>
                      <input
                        :value="sub.seconds ?? 30"
                        inputmode="numeric"
                        :style="{ width: paramInputWidth(sub.seconds ?? 30) }"
                        @input="sub.seconds = Math.min(3600, Math.max(1, Number(($event.target as HTMLInputElement).value) || 30))"
                      />
                    </label>
                    <label
                      v-if="sub.kind === 'change' || sub.kind === 'deviation' || sub.kind === 'volume' || sub.kind === 'move' || sub.kind === 'profit' || sub.kind === 'stop'"
                      class="lab-field lab-field-inline lab-rule-param"
                      :title="ruleThresholdHint(sub)"
                    >
                      <span>{{ ruleParamLabel(sub) }}</span>
                      <input v-model="sub.threshold" inputmode="decimal" :style="{ width: paramInputWidth(sub.threshold) }" />
                    </label>
                    <label v-if="sub.kind === 'stop'" class="lab-field lab-field-inline lab-rule-param" title="开仓之后再过这么多根K线才允许逆向止损。">
                      <span>冷却K线根数</span>
                      <input
                        :value="sub.cooldownBars ?? 2"
                        inputmode="numeric"
                        :style="{ width: paramInputWidth(sub.cooldownBars ?? 2) }"
                        @input="setRuleNumber(sub, 'cooldownBars', ($event.target as HTMLInputElement).value)"
                      />
                    </label>
                    <label v-if="sub.kind === 'hold'" class="lab-field lab-field-inline lab-rule-param" title="持仓达到这么多根K线后平仓。">
                      <span>根数</span>
                      <input :value="sub.bars ?? 4" inputmode="numeric" :style="{ width: paramInputWidth(sub.bars ?? 4) }" @input="setRuleNumber(sub, 'bars', ($event.target as HTMLInputElement).value)" />
                    </label>
                    <label v-if="sub.kind === 'holdDays'" class="lab-field lab-field-inline lab-rule-param" title="持仓满这么多个自然日后平仓，可跨夜。">
                      <span>天数</span>
                      <input :value="sub.bars ?? 5" inputmode="numeric" :style="{ width: paramInputWidth(sub.bars ?? 5) }" @input="setRuleNumber(sub, 'bars', ($event.target as HTMLInputElement).value)" />
                    </label>
                    <label v-if="sub.kind === 'deadline'" class="lab-field lab-field-inline lab-rule-param" title="开仓后到达该时刻，若平仓规则未命中则按收盘价平仓。">
                      <span>截止</span>
                      <input v-model="sub.deadline" inputmode="text" placeholder="14:45" :style="{ width: paramInputWidth(sub.deadline || '14:45') }" />
                    </label>
                    <template v-if="sub.kind === 'streak'">
                      <label class="lab-field lab-field-inline lab-rule-param">
                        <span>幅度 %</span>
                        <input v-model="sub.threshold" inputmode="decimal" :style="{ width: paramInputWidth(sub.threshold) }" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param">
                        <span>连续根数</span>
                        <input :value="sub.bars ?? 3" inputmode="numeric" :style="{ width: paramInputWidth(sub.bars ?? 3) }" @input="setRuleNumber(sub, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param lab-rule-period-field">
                        <span>周期</span>
                        <select class="lab-rule-period" :value="sub.period || period" @change="sub.period = ($event.target as HTMLSelectElement).value">
                          <option v-for="p in KLINE_PERIODS" :key="p.value" :value="p.value">{{ p.label }}</option>
                        </select>
                      </label>
                    </template>
                    <template v-if="sub.kind === 'stagnation'">
                      <label class="lab-field lab-field-inline lab-rule-param">
                        <span>从第N根</span>
                        <input :value="sub.startBar ?? 1" inputmode="numeric" :style="{ width: paramInputWidth(sub.startBar ?? 1) }" @input="setRuleNumber(sub, 'startBar', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param">
                        <span>连续X根</span>
                        <input :value="sub.bars ?? 3" inputmode="numeric" :style="{ width: paramInputWidth(sub.bars ?? 3) }" @input="setRuleNumber(sub, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                    </template>
                    <button v-if="!ruleIsTime(sub)" class="lab-rule-remove" @click="rule.rules?.splice(ri, 1)">删除规则</button>
                  </div>
                </div>
                <div v-if="ruleIsTime(sub)" class="lab-rule-windows">
                  <div v-for="(w, wi) in ruleWindowRows(sub)" :key="`global-${gi}-r${ri}-w${wi}`" class="lab-window-row">
                    <input :value="w.from" inputmode="text" placeholder="09:38" @input="setRuleWindow(sub, wi, 'from', ($event.target as HTMLInputElement).value)" />
                    <span>→</span>
                    <input :value="w.to" inputmode="text" placeholder="15:00 或 -" @input="setRuleWindow(sub, wi, 'to', ($event.target as HTMLInputElement).value)" />
                    <button @click="removeRuleWindow(sub, wi)">删除</button>
                  </div>
                  <div class="lab-rule-actions">
                    <button class="lab-add-row" @click="addRuleWindow(sub, rule.kind === 'exit' ? 'exit' : 'entry')">+ 添加时间</button>
                    <button class="lab-rule-remove" @click="rule.rules?.splice(ri, 1)">删除规则</button>
                  </div>
                </div>
              </div>
              <button class="lab-add-row" @click="addGlobalSubRule(rule)">+ 添加子规则</button>
            </fieldset>
          </div>
          <div class="lab-rule-actions">
            <select
              class="lab-rule-kind"
              v-model="globalRuleAddKind"
              title="选择要添加的全局规则"
              :disabled="!availableGlobalRuleKinds.length"
            >
              <option v-for="k in availableGlobalRuleKinds" :key="k" :value="k">{{ globalRuleLabels[k] }}</option>
            </select>
            <button
              type="button"
              class="lab-add-row"
              :disabled="!availableGlobalRuleKinds.length || globalRuleRows.length >= 8"
              @click="addGlobalRule"
            >
              + 添加全局规则
            </button>
          </div>
          <p class="lab-window-hint">先选择规则，再点“添加全局规则”。可选：全局开仓规则、平仓全局规则。全局开仓规则里可加入全部开仓规则，以及开仓委托超时未成交自动撤单；平仓全局规则里可加入全部平仓规则。</p>
        </div>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showRules"
          @click="showRules = !showRules"
        >
          <span class="lab-collapse-arrow">{{ showRules ? "▾" : "▸" }}</span>
          <span>做T触发规则</span>
          <span
            class="lab-collapse-tag"
            :class="{ off: !activeRuleLabels.length }"
            :title="rulesSummary"
          >
            {{ rulesSummary }}
          </span>
        </button>
        <div v-show="showRules" class="lab-rules lab-entry-rules">
          <div class="lab-rules-title" :title="ruleLogicLabel">
            <span>做T规则组合：</span>
            <span class="lab-rules-sub">{{ ruleLogicLabel }}</span>
          </div>
          <div class="lab-group-rows">
            <div class="lab-group-title">
              <span>组合规则（开仓用，最多8条；同时命中的组合任一满足）</span>
              <button @click="addRuleGroup">+ 添加组合规则</button>
            </div>
            <div v-for="(group, gi) in groupRows" :key="`g${gi}`" class="lab-rule-group" :class="{ off: group.enabled === false }">
              <div class="lab-group-row">
                <button class="lab-group-toggle" :title="group.collapsed ? '展开组合' : '收缩组合'" @click="toggleGroup(group)">
                  {{ group.collapsed ? "▸" : "▾" }}
                </button>
                <label class="lab-check lab-group-enable" @click="onRuleLabelClick">
                  <input
                    type="checkbox"
                    :checked="group.enabled !== false"
                    title="勾选后才会执行该组合规则"
                    @click="onRuleInputClick"
                    @change="group.enabled = ($event.target as HTMLInputElement).checked"
                  />
                  <span>启用</span>
                </label>
                <span class="lab-group-index">组合{{ gi + 1 }}</span>
                <input
                  class="lab-group-name"
                  :value="groupName(group, 'entry')"
                  :placeholder="defaultGroupName(group, 'entry')"
                  title="组合规则名称：留空则默认为子规则名组合"
                  @input="setGroupName(group, ($event.target as HTMLInputElement).value)"
                />
                <button class="lab-remove-group" @click="removeRuleGroup(group)">删除组合</button>
              </div>
              <div v-show="!group.collapsed" class="lab-group-body">
                <div class="lab-group-config">
                  <label class="lab-inline-field">
                    <span>类型</span>
                    <select
                      class="lab-group-type"
                      :value="groupType(group)"
                      title="组合规则适用类型：开仓 / 平仓 / 两者都适用"
                      @change="setGroupType(group, ($event.target as HTMLSelectElement).value)"
                    >
                      <option value="entry">开仓</option>
                      <option value="exit">平仓</option>
                      <option value="both">两者都适用</option>
                    </select>
                  </label>
                  <label class="lab-inline-field">
                    <span>子规则关系</span>
                    <select class="lab-group-logic" v-model="group.logic" title="子规则比较类型">
                      <option value="and">且（全部满足）</option>
                      <option value="or">或（任一满足）</option>
                    </select>
                  </label>
                </div>
                <fieldset class="lab-subrules-box">
                  <legend>子规则（{{ group.logic === "and" ? "且" : "或" }}）</legend>
              <div v-for="(rule, ri) in group.rules" :key="`g${gi}r${ri}`" class="lab-rule-row">
                <button
                  class="lab-rule-help"
                  :class="{ active: explainedRuleKey === ruleHelpKey('entry', gi, ri) }"
                  :aria-expanded="explainedRuleKey === ruleHelpKey('entry', gi, ri)"
                  :title="`${ruleOptionLabels[rule.kind]}说明`"
                  @click="toggleRuleHelp(ruleHelpKey('entry', gi, ri))"
                >?</button>
                <div v-if="explainedRuleKey === ruleHelpKey('entry', gi, ri)" class="lab-rule-help-pop">
                  <b>{{ ruleOptionLabels[rule.kind] }}</b>
                  <p class="lab-rule-help-config">当前配置：{{ ruleDefLabel(rule, 'entry') }}</p>
                  <p>{{ RULE_EXPLAIN[rule.kind] }}</p>
                </div>
                <div class="lab-rule-head">
                  <div class="lab-rule-meta">
                    <span class="lab-kind-wrap">
                      <span class="lab-kind-ghost" aria-hidden="true">{{ ruleOptionLabels[rule.kind] }}</span>
                      <select
                        class="lab-rule-kind"
                        :value="rule.kind"
                        title="子规则类型"
                        @change="changeRuleKind(group, ri, ($event.target as HTMLSelectElement).value as RuleKindConfig, 'entry')"
                      >
                        <option v-for="k in kindsForGroup(group)" :key="k" :value="k">{{ ruleOptionLabels[k] }}</option>
                      </select>
                    </span>
                  </div>
                  <div class="lab-rule-params">
                    <label
                      v-if="rule.kind === 'change' || rule.kind === 'deviation' || rule.kind === 'volume' || rule.kind === 'move' || rule.kind === 'stop'"
                      class="lab-field lab-field-inline lab-rule-param"
                      :title="ruleThresholdHint(rule)"
                    >
                      <span>{{ ruleParamLabel(rule) }}</span>
                      <input v-model="rule.threshold" inputmode="decimal" :style="{ width: paramInputWidth(rule.threshold) }" />
                    </label>
                    <label
                      v-if="rule.kind === 'stop'"
                      class="lab-field lab-field-inline lab-rule-param"
                      title="开仓之后再过这么多根K线才允许逆向止损。开仓当根不算进冷却。默认 2：15分钟周期下 09:45 开仓，最早 10:15 才可止损。"
                    >
                      <span>冷却K线根数</span>
                      <input
                        :value="rule.cooldownBars ?? 2"
                        inputmode="numeric"
                        :style="{ width: paramInputWidth(rule.cooldownBars ?? 2) }"
                        @input="setRuleNumber(rule, 'cooldownBars', ($event.target as HTMLInputElement).value)"
                      />
                    </label>
                    <label v-if="rule.kind === 'hold'" class="lab-field lab-field-inline lab-rule-param" title="持仓达到这么多根K线后，按当根收盘价时间止损。">
                      <span>根数</span>
                      <input :value="rule.bars ?? 4" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 4) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                    </label>
                    <label v-if="rule.kind === 'holdDays'" class="lab-field lab-field-inline lab-rule-param" title="持仓满这么多个自然日后平仓，可跨夜。启用后交易日收盘不再强制平仓。">
                      <span>{{ ruleParamLabel(rule) }}</span>
                      <input :value="rule.bars ?? 5" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 5) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                    </label>
                    <label v-if="rule.kind === 'deadline'" class="lab-field lab-field-inline lab-rule-param" title="开仓后到达该时刻，若平仓规则都未命中，按当根收盘价平仓。默认 14:45。">
                      <span>截止</span>
                      <input v-model="rule.deadline" inputmode="text" placeholder="14:45" :style="{ width: paramInputWidth(rule.deadline || '14:45') }" />
                    </label>
                    <template v-if="rule.kind === 'batchOpen'">
                      <label class="lab-field lab-field-inline lab-rule-param" title="每次T数量按次数均分，每批至少 100 股，除不尽的余数放在最后一批。">
                        <span>分几次</span>
                        <input :value="rule.bars ?? 2" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 2) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param" title="相对上一批成交价。正T再跌这么多才开下一批，反T再涨这么多才开下一批。">
                        <span>再跌/涨 %</span>
                        <input v-model="rule.threshold" inputmode="decimal" :style="{ width: paramInputWidth(rule.threshold) }" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param" title="开启后，后续批次成交并入第一笔，按最新成本重算止盈价和止损价。关闭后各批独立持仓，各自止盈止损。">
                        <span>合批</span>
                        <select :value="rule.merge === false ? '0' : '1'" @change="rule.merge = ($event.target as HTMLSelectElement).value !== '0'">
                          <option value="1">开启</option>
                          <option value="0">关闭</option>
                        </select>
                      </label>
                    </template>
                    <template v-if="rule.kind === 'streak'">
                      <label class="lab-field lab-field-inline lab-rule-param" title="连续涨跌的累计幅度阈值，单位%。">
                        <span>幅度 %</span>
                        <input v-model="rule.threshold" inputmode="decimal" :style="{ width: paramInputWidth(rule.threshold) }" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param" title="需要连续同向的K线根数。连跌触发正T，连涨触发反T，不跨交易日。">
                        <span>连续根数</span>
                        <input :value="rule.bars ?? 3" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 3) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param lab-rule-period-field" title="连续涨跌单独使用的K线周期。和主周期不同时，按该周期已经收盘的K线对齐，不用未走完的K线。">
                        <span>周期</span>
                        <select
                          class="lab-rule-period"
                          :value="rule.period || period"
                          title="连续涨跌规则的K线周期"
                          @change="rule.period = ($event.target as HTMLSelectElement).value"
                        >
                        <option v-for="p in KLINE_PERIODS" :key="p.value" :value="p.value">{{ p.label }}</option>
                        </select>
                      </label>
                    </template>
                    <template v-if="rule.kind === 'stagnation'">
                      <label class="lab-field lab-field-inline lab-rule-param" title="开仓后从第几根K线开始统计盈利回落。">
                        <span>从第N根</span>
                        <input :value="rule.startBar ?? 1" inputmode="numeric" :style="{ width: paramInputWidth(rule.startBar ?? 1) }" @input="setRuleNumber(rule, 'startBar', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param" title="出现过更有利价格后，连续这么多根都没有达到止盈浮度，就平仓。">
                        <span>连续X根</span>
                        <input :value="rule.bars ?? 3" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 3) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                    </template>
                    <button v-if="!ruleIsTime(rule)" class="lab-rule-remove" @click="removeRule(group, ri)">删除规则</button>
                  </div>
                </div>
                <small v-if="rule.kind === 'streak'" class="lab-field-hint">
                  在指定K线周期上连续 X 根同向且累计幅度达标：连涨触发反T（先卖后买），连跌触发正T（先买后卖）；不跨交易日。主周期不同时按已收盘的该周期K线对齐。默认 5% / 3 根。
                </small>
                <div v-if="ruleIsTime(rule)" class="lab-rule-windows">
                  <div v-for="(w, wi) in ruleWindowRows(rule)" :key="`g${gi}r${ri}w${wi}`" class="lab-window-row" title="允许开仓的起止时间，含两端。结束填 - 表示到当日收盘。">
                    <input :value="w.from" inputmode="text" placeholder="09:38" title="开仓窗口开始时间，格式 HH:MM" @input="setRuleWindow(rule, wi, 'from', ($event.target as HTMLInputElement).value)" />
                    <span>→</span>
                    <input :value="w.to" inputmode="text" placeholder="15:00 或 -" title="开仓窗口结束时间；填 - 表示到收盘" @input="setRuleWindow(rule, wi, 'to', ($event.target as HTMLInputElement).value)" />
                    <button @click="removeRuleWindow(rule, wi)">删除</button>
                  </div>
                  <div class="lab-rule-actions">
                    <button class="lab-add-row" @click="addRuleWindow(rule, 'entry')">+ 添加开仓时间</button>
                    <button class="lab-rule-remove" @click="removeRule(group, ri)">删除规则</button>
                  </div>
                </div>
              </div>
                  <button class="lab-add-row" @click="addRule(group)">+ 添加子规则</button>
                </fieldset>
              </div>
            </div>
            <p class="lab-window-hint">
              每条组合规则从上到下设置适用类型（开仓 / 平仓 / 两者都适用）、子规则关系（且/或）与子规则；勾选「启用」后才会执行该组合，未勾选的组合保留配置但不参与开仓或平仓。子规则按适用类型筛选：开仓只能选通用规则，平仓可选通用或仅平仓规则，两者都适用只能选通用规则。「截止时间平仓」专用于开仓侧，到达设定时刻后若平仓规则未命中则按收盘价平仓（默认 14:45）。组合规则之间为「或」，任一命中即开仓；尾盘禁开仍为全局硬条件。规则按「证券 + K线周期」独立保存。
            </p>
          </div>
          <label class="lab-check" title="勾选后，每个交易日收盘前 N 根K线不再开新仓，避免刚开仓就被收盘强平。" @click="onRuleLabelClick">
            <input type="checkbox" v-model="settings.ruleLate" true-value="1" false-value="0" @click="onRuleInputClick" />
            <span>尾盘禁开：收盘前 N 根K线不再开新仓（避免收盘强平随机决定盈亏）</span>
          </label>
          <label class="lab-field lab-field-inline" title="收盘前禁止开仓的K线根数。只在勾选尾盘禁开时生效；实时模式不启用尾盘禁开。">
            <span>收盘前 N 根</span>
            <input v-model="settings.lateBars" inputmode="numeric" :disabled="settings.ruleLate !== '1'" />
          </label>
        </div>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showExitRules"
          @click="showExitRules = !showExitRules"
        >
          <span class="lab-collapse-arrow">{{ showExitRules ? "▾" : "▸" }}</span>
          <span>平仓规则与平仓时间</span>
          <span
            class="lab-collapse-tag"
            :class="{ off: !exitGroupRows.length }"
            :title="exitRulesSummary"
          >
            {{ exitRulesSummary }}
          </span>
        </button>
        <div v-show="showExitRules" class="lab-exit-rules">
          <div class="lab-rules-title" :title="exitRulesSummary">
            <span>平仓规则组合：</span>
            <span class="lab-rules-sub">{{ exitRulesSummary }}</span>
          </div>
          <div class="lab-group-rows">
            <div class="lab-group-title">
              <span>组合规则（平仓用，最多8条；同时命中的组合任一满足）</span>
              <button @click="addExitGroup">+ 添加组合规则</button>
            </div>
            <div v-for="(group, gi) in exitGroupRows" :key="`xg${gi}`" class="lab-exit-group" :class="{ off: group.enabled === false }">
              <div class="lab-group-row">
                <button class="lab-group-toggle" :title="group.collapsed ? '展开组合' : '收缩组合'" @click="toggleGroup(group)">
                  {{ group.collapsed ? "▸" : "▾" }}
                </button>
                <label class="lab-check lab-group-enable" @click="onRuleLabelClick">
                  <input
                    type="checkbox"
                    :checked="group.enabled !== false"
                    title="勾选后才会执行该组合规则"
                    @click="onRuleInputClick"
                    @change="group.enabled = ($event.target as HTMLInputElement).checked"
                  />
                  <span>启用</span>
                </label>
                <span class="lab-group-index">组合{{ gi + 1 }}</span>
                <input
                  class="lab-group-name"
                  :value="exitGroupName(group)"
                  :placeholder="defaultExitGroupName(group)"
                  title="组合规则名称：留空则默认为子规则名组合"
                  @input="setGroupName(group, ($event.target as HTMLInputElement).value)"
                />
                <button class="lab-remove-group" @click="removeExitGroup(group)">删除组合</button>
              </div>
              <div v-show="!group.collapsed" class="lab-group-body">
                <div class="lab-group-config">
                  <label class="lab-inline-field">
                    <span>类型</span>
                    <select
                      class="lab-group-type"
                      :value="groupType(group)"
                      title="组合规则适用类型：开仓 / 平仓 / 两者都适用"
                      @change="setGroupType(group, ($event.target as HTMLSelectElement).value)"
                    >
                      <option value="entry">开仓</option>
                      <option value="exit">平仓</option>
                      <option value="both">两者都适用</option>
                    </select>
                  </label>
                  <label class="lab-inline-field">
                    <span>子规则关系</span>
                    <select class="lab-group-logic" v-model="group.logic" title="子规则比较类型">
                      <option value="and">且（全部满足）</option>
                      <option value="or">或（任一满足）</option>
                    </select>
                  </label>
                </div>
                <fieldset class="lab-subrules-box">
                  <legend>子规则（{{ group.logic === "and" ? "且" : "或" }}）</legend>
              <div v-for="(rule, ri) in group.rules" :key="`xg${gi}r${ri}`" class="lab-exit-rule-row">
                <button
                  class="lab-rule-help"
                  :class="{ active: explainedRuleKey === ruleHelpKey('exit', gi, ri) }"
                  :aria-expanded="explainedRuleKey === ruleHelpKey('exit', gi, ri)"
                  :title="`${ruleOptionLabels[rule.kind]}说明`"
                  @click="toggleRuleHelp(ruleHelpKey('exit', gi, ri))"
                >?</button>
                <div v-if="explainedRuleKey === ruleHelpKey('exit', gi, ri)" class="lab-rule-help-pop">
                  <b>{{ ruleOptionLabels[rule.kind] }}</b>
                  <p class="lab-rule-help-config">当前配置：{{ ruleDefLabel(rule, 'exit') }}</p>
                  <p>{{ RULE_EXPLAIN[rule.kind] }}</p>
                </div>
                <div class="lab-exit-rule-head">
                  <div class="lab-rule-meta">
                    <span class="lab-kind-wrap">
                      <span class="lab-kind-ghost" aria-hidden="true">{{ ruleOptionLabels[rule.kind] }}</span>
                      <select
                        class="lab-rule-kind"
                        :value="rule.kind"
                        title="子规则类型"
                        @change="changeRuleKind(group, ri, ($event.target as HTMLSelectElement).value as RuleKindConfig, 'exit')"
                      >
                        <option v-for="k in kindsForGroup(group)" :key="k" :value="k">{{ ruleOptionLabels[k] }}</option>
                      </select>
                    </span>
                  </div>
                  <div class="lab-rule-params">
                    <label
                      v-if="rule.kind === 'change' || rule.kind === 'deviation' || rule.kind === 'volume' || rule.kind === 'move' || rule.kind === 'profit' || rule.kind === 'stop'"
                      class="lab-field lab-field-inline lab-rule-param"
                      :title="ruleThresholdHint(rule)"
                    >
                      <span>{{ ruleParamLabel(rule) }}</span>
                      <input v-model="rule.threshold" inputmode="decimal" :style="{ width: paramInputWidth(rule.threshold) }" />
                    </label>
                    <label
                      v-if="rule.kind === 'stop'"
                      class="lab-field lab-field-inline lab-rule-param"
                      title="开仓之后再过这么多根K线才允许逆向止损。开仓当根不算进冷却。默认 2：15分钟周期下 09:45 开仓，最早 10:15 才可止损。"
                    >
                      <span>冷却K线根数</span>
                      <input
                        :value="rule.cooldownBars ?? 2"
                        inputmode="numeric"
                        :style="{ width: paramInputWidth(rule.cooldownBars ?? 2) }"
                        @input="setRuleNumber(rule, 'cooldownBars', ($event.target as HTMLInputElement).value)"
                      />
                    </label>
                    <label v-if="rule.kind === 'hold'" class="lab-field lab-field-inline lab-rule-param" title="持仓达到这么多根K线后，按当根收盘价时间止损。">
                      <span>根数</span>
                      <input :value="rule.bars ?? 4" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 4) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                    </label>
                    <label v-if="rule.kind === 'holdDays'" class="lab-field lab-field-inline lab-rule-param" title="持仓满这么多个自然日后平仓，可跨夜。启用后交易日收盘不再强制平仓。">
                      <span>{{ ruleParamLabel(rule) }}</span>
                      <input :value="rule.bars ?? 5" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 5) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                    </label>
                    <label v-if="rule.kind === 'deadline'" class="lab-field lab-field-inline lab-rule-param" title="开仓后到达该时刻，若平仓规则都未命中，按当根收盘价平仓。默认 14:45。">
                      <span>截止</span>
                      <input v-model="rule.deadline" inputmode="text" placeholder="14:45" :style="{ width: paramInputWidth(rule.deadline || '14:45') }" />
                    </label>
                    <template v-if="rule.kind === 'streak'">
                      <label class="lab-field lab-field-inline lab-rule-param" title="连续涨跌的累计幅度阈值，单位%。">
                        <span>幅度 %</span>
                        <input v-model="rule.threshold" inputmode="decimal" :style="{ width: paramInputWidth(rule.threshold) }" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param" title="需要连续同向的K线根数。连跌触发正T，连涨触发反T，不跨交易日。">
                        <span>连续根数</span>
                        <input :value="rule.bars ?? 3" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 3) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param lab-rule-period-field" title="连续涨跌单独使用的K线周期。和主周期不同时，按该周期已经收盘的K线对齐，不用未走完的K线。">
                        <span>周期</span>
                        <select
                          class="lab-rule-period"
                          :value="rule.period || period"
                          title="连续涨跌规则的K线周期"
                          @change="rule.period = ($event.target as HTMLSelectElement).value"
                        >
                        <option v-for="p in KLINE_PERIODS" :key="p.value" :value="p.value">{{ p.label }}</option>
                        </select>
                      </label>
                    </template>
                    <template v-if="rule.kind === 'stagnation'">
                      <label class="lab-field lab-field-inline lab-rule-param" title="开仓后从第几根K线开始统计盈利回落。">
                        <span>从第N根</span>
                        <input :value="rule.startBar ?? 1" inputmode="numeric" :style="{ width: paramInputWidth(rule.startBar ?? 1) }" @input="setRuleNumber(rule, 'startBar', ($event.target as HTMLInputElement).value)" />
                      </label>
                      <label class="lab-field lab-field-inline lab-rule-param" title="出现过更有利价格后，连续这么多根都没有达到止盈浮度，就平仓。">
                        <span>连续X根</span>
                        <input :value="rule.bars ?? 3" inputmode="numeric" :style="{ width: paramInputWidth(rule.bars ?? 3) }" @input="setRuleNumber(rule, 'bars', ($event.target as HTMLInputElement).value)" />
                      </label>
                    </template>
                    <button v-if="!ruleIsTime(rule)" class="lab-rule-remove" @click="removeExitRule(group, ri)">删除规则</button>
                  </div>
                </div>
                <small v-if="rule.kind === 'streak'" class="lab-field-hint">
                  在指定K线周期上连续 X 根同向且累计幅度达标：连涨触发反T（先卖后买），连跌触发正T（先买后卖）；不跨交易日。主周期不同时按已收盘的该周期K线对齐。默认 5% / 3 根。
                </small>
                <div v-if="ruleIsTime(rule)" class="lab-rule-windows">
                  <div v-for="(w, wi) in ruleWindowRows(rule)" :key="`xg${gi}r${ri}w${wi}`" class="lab-window-row" title="进入该时间窗口后按当根收盘价平仓。结束填 - 表示到当日收盘。">
                    <input :value="w.from" inputmode="text" placeholder="14:45" title="平仓窗口开始时间，格式 HH:MM" @input="setRuleWindow(rule, wi, 'from', ($event.target as HTMLInputElement).value)" />
                    <span>→</span>
                    <input :value="w.to" inputmode="text" placeholder="15:00 或 -" title="平仓窗口结束时间；填 - 表示到收盘" @input="setRuleWindow(rule, wi, 'to', ($event.target as HTMLInputElement).value)" />
                    <button @click="removeRuleWindow(rule, wi)">删除</button>
                  </div>
                  <div class="lab-rule-actions">
                    <button class="lab-add-row" @click="addRuleWindow(rule, 'exit')">+ 添加平仓时间</button>
                    <button class="lab-rule-remove" @click="removeExitRule(group, ri)">删除规则</button>
                  </div>
                </div>
              </div>
                  <button class="lab-add-row" @click="addExitRule(group)">+ 添加子规则</button>
                </fieldset>
              </div>
            </div>
            <p class="lab-window-hint">
              组合规则之间为「或」，任一命中即平仓；组合内按「且/或」判断。只有勾选「启用」的组合才会执行，未勾选的组合保留配置。每条子规则独立设置参数：达到涨跌幅度/逆向止损按盘中目标价成交，其余按收盘价；「时间平仓（天）」默认 5 天、可过夜，启用后交易日末不再强平，未启用时收盘强平仍为硬条件。规则按「证券 + K线周期」独立保存。
            </p>
          </div>
        </div>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showTradeManager"
          @click="showTradeManager = !showTradeManager"
        >
          <span class="lab-collapse-arrow">{{ showTradeManager ? "▾" : "▸" }}</span>
          <span>做T交易管理（可过夜）</span>
          <span class="lab-collapse-tag">手动开仓 · 右侧持仓平仓</span>
        </button>
        <div v-show="showTradeManager" class="lab-trade-manager">
          <p class="lab-hint" style="margin: 0 0 6px;">
            <template v-if="cmsConfig.enabled">
              当前模式：<strong>招商证券实盘</strong>（已启用实盘接口，手动开/平仓均提交真实委托；券商拒单或未连接时不写入持仓并提示）
            </template>
            <template v-else>
              当前模式：<strong>模拟操作</strong>（未启用招商证券实盘接口，仅本地模拟记账）
            </template>
          </p>
          <AutoTTradeManager
            v-model:trades="manualTrades"
            :visible="showTradeManager"
            :security-id="selected?.id ?? ''"
            :security-name="selected?.name ?? ''"
            :origin-mode="mode"
            :asset="selected?.asset ?? 'stock'"
            :fees="fees"
            :price="quote?.latest || markPrice || ''"
            :default-quantity="settings.quantity"
          />
        </div>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showDemoParams"
          @click="showDemoParams = !showDemoParams"
        >
          <span class="lab-collapse-arrow">{{ showDemoParams ? "▾" : "▸" }}</span>
          <span>设置数据源</span>
          <span class="lab-collapse-tag">{{ sourceLabel }}</span>
        </button>
        <div v-show="showDemoParams" class="lab-source-params">
          <label class="lab-field" title="回测和实时模式优先使用这里选中的数据源。该源失败或不支持当前周期时，自动改用其他数据源。1分钟由新浪或腾讯提供，日线由东方财富或腾讯提供。">
            <span>数据源</span>
            <select v-model="settings.klineProvider">
              <option value="auto">自动回退</option>
              <option
                v-for="item in KLINE_SOURCES"
                :key="item.value"
                :value="item.value"
              >
                {{ item.label }}
              </option>
              <option value="chart">当日分时（仅1分钟，需桌面版）</option>
            </select>
          </label>
          <label class="lab-field" title="第一次读取这么多根K线，默认 1000。之后的刷新只取最新一根，再合并进已有序列。腾讯最多 800 根，新浪1分钟最多 1970 根。">
            <span>K线长度</span>
            <input v-model="settings.klineLength" inputmode="numeric" />
          </label>
          <p class="lab-hint">
            回测和实时模式优先使用当前选中的数据源。该源失败或不支持当前周期时，自动改用其他数据源。自动回退按东方财富、新浪、腾讯依次尝试。15分钟K线三家都支持；1分钟由新浪或腾讯提供，日线由东方财富或腾讯提供。第一次按K线长度取回，之后只更新最新一根。
          </p>
        </div>

        <template v-if="mode === 'backtest'">
          <button class="primary wide" :disabled="backtesting" @click="runBacktest">
            {{ backtesting && !tuning ? "回测中…" : "运行回测" }}
          </button>
          <button class="wide lab-tune" :disabled="backtesting" @click="runTune('strategy')">
            {{ tuningMode === "strategy" ? "组合调优中…" : "组合调优" }}
          </button>
          <button class="wide lab-tune" :disabled="backtesting" @click="runTune('params')">
            {{ tuningMode === "params" ? "参数调优中…" : "参数调优" }}
          </button>
          <div v-if="tuneResult" class="lab-tune-result">
            <template v-if="tuneResult.best">
              <p>{{ tuneResult.best.label }}</p>
              <p>累计收益 {{ fmt(tuneResult.best.net) }} · 当前参数 {{ fmt(tuneResult.currentNet) }} · 配对 {{ tuneResult.best.cycles }}</p>
              <button
                v-if="tuneResult.best.label !== '当前参数'"
                class="wide"
                @click="applyTuneResult"
              >采用这组参数</button>
              <p v-else class="lab-hint">当前参数已经是这次搜索里最好的一组。</p>
            </template>
            <p v-else class="lab-hint">
              {{
                lastTuneKind === "params"
                  ? "当前开启的规则在尝试的参数下均未触发开仓。"
                  : "这次搜索没有找到能完成开仓的组合。"
              }}
            </p>
          </div>
        </template>

        <template v-else>
          <p class="lab-hint">实时模式按所选数据源读取最新K线，失败时自动回退到其他数据源，交易时段每 0.5–2 秒随机刷新。</p>
          <div class="lab-actions">
            <button v-if="!running" class="primary" @click="startLive">启动</button>
            <button v-else @click="stopLive">暂停</button>
            <button @click="stepLive()">手动走一步</button>
            <button @click="resetLive">重置</button>
          </div>
        </template>

        <p v-if="error" class="lab-error">{{ error }}</p>
        <p class="lab-status">{{ status }}</p>
        <p class="lab-hint">
          底仓不参与做T、始终保留；只有「可做T数量」会被消耗（T+1）。下方仓位、方向、触发规则、时间段、平仓规则、阈值、次数等策略参数按「证券代码 + K线周期」分别保存并自动载入，切换证券或周期不会互相覆盖；新证券无存档时载入默认参数。勾选多条规则时须在同一根K线上同时满足才开仓；成交量单独使用时按当根涨跌方向决定正T/反T。真实K线回测覆盖数据源返回的全部交易日，各日独立且当日收盘强制平仓。费用沿用「费用设置」中的费率。
        </p>

        <button
          class="lab-collapse-toggle"
          :aria-expanded="showEmailSettings"
          @click="showEmailSettings = !showEmailSettings"
        >
            <span class="lab-collapse-arrow">{{ showEmailSettings ? "▾" : "▸" }}</span>
            <span>开仓邮件通知</span>
            <span class="lab-collapse-tag">{{ emailConfig.enabled ? "已开启" : "未开启" }}</span>
          </button>
          <div v-show="showEmailSettings" class="lab-source-params">
            <label class="lab-check">
              <input v-model="emailConfig.enabled" type="checkbox" />
              <span>实时模式开仓时自动发送邮件（含开仓价、止盈价、止损价）</span>
            </label>
            <label class="lab-field">
              <span>发件邮箱</span>
              <input v-model="emailConfig.from" placeholder="例如 yourname@163.com" />
            </label>
            <label class="lab-field">
              <span>收件邮箱（留空同发件邮箱）</span>
              <input v-model="emailConfig.to" placeholder="例如 yourname@163.com" />
            </label>
            <label class="lab-field">
              <span>邮箱授权码</span>
              <input v-model="emailConfig.authCode" type="password" placeholder="粘贴 163 邮箱 SMTP 授权码" />
            </label>
            <div class="lab-two">
              <label class="lab-field">
                <span>SMTP 服务器</span>
                <input v-model="emailConfig.smtpHost" placeholder="smtp.163.com" />
              </label>
              <label class="lab-field">
                <span>端口</span>
                <input v-model.number="emailConfig.smtpPort" inputmode="numeric" />
              </label>
            </div>
            <button
              type="button"
              class="wide"
              :disabled="emailSending"
              @click="sendTestTradeEmail"
            >
              {{ emailSending ? "发送中…" : "发送测试邮件" }}
            </button>
            <p v-if="emailStatus" class="lab-hint">{{ emailStatus }}</p>
          </div>
      </aside>

      <div
        class="lab-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整左右区域宽度"
        :aria-valuenow="leftWidth"
        tabindex="0"
        title="拖动调整左右宽度；双击恢复默认 320px"
        @pointerdown="startResize"
        @keydown.left.prevent="nudgeLeftWidth(-16)"
        @keydown.right.prevent="nudgeLeftWidth(16)"
        @dblclick="resetLeftWidth"
      >
        <span></span>
      </div>

      <div class="lab-main">
        <div v-if="summary" class="lab-kpis">
          <div>
            <span>周期 / 持仓</span>
            <strong>{{ klinePeriodLabel(period) }}<small>/ 底{{ fmt(settings.baseQuantity, 0) }} + T{{ fmt(settings.tradableQuantity, 0) }}</small></strong>
          </div>
          <div>
            <span>配对净收益</span>
            <strong :class="tone(summary.totalNet)">{{ fmt(summary.totalNet) }}<small>元</small></strong>
          </div>
          <div>
            <span>做T累计收益（含浮动）</span>
            <strong :class="tone(summary.cumulativeWithFloating)">
              {{ fmt(summary.cumulativeWithFloating) }}<small>元</small>
            </strong>
            <em class="lab-kpi-sub">已实现 {{ fmt(summary.totalNet) }} · 浮动 {{ fmt(summary.floatingNet) }}</em>
          </div>
          <div>
            <span>配对次数</span>
            <strong>{{ summary.cycles }}<small>次</small></strong>
            <em v-if="summary.sessions > 1" class="lab-kpi-sub">跨 {{ summary.sessions }} 个交易日</em>
          </div>
          <div>
            <span>胜率</span>
            <strong>{{ summary.winRate }}<small>%</small></strong>
          </div>
          <div>
            <span>手续费合计</span>
            <strong>{{ fmt(summary.totalFees) }}<small>元</small></strong>
          </div>
          <div>
            <span>最大回撤</span>
            <strong>{{ fmt(summary.maxDrawdown) }}<small>元</small></strong>
          </div>
          <div>
            <span title="配对净收益 − 买入并持有（首根买入、末根卖出，含全部费用）的净收益；为负说明做T不如直接持有。">相对持有超额</span>
            <strong :class="tone(summary.excessNet)">{{ fmt(summary.excessNet) }}<small>元</small></strong>
          </div>
        </div>
        <p class="lab-kpi-hint">
          相对持有超额 = 配对净收益 − 买入持有净收益（整个回测区间首根买入、末根卖出，含往返费用，按底仓+可做T总量计算）；为正说明做T跑赢了什么都不做。做T累计收益 = 已配对净收益 + 当前未平仓腿的浮动盈亏（浮动未扣退出费用，仅供观察）。
        </p>

        <div v-if="mode === 'backtest' && dataWindow" class="lab-panel lab-window">
          <div class="section-heading"><h3>历史数据范围</h3></div>
          <div class="lab-window-grid">
            <div><span>数据源返回</span><b>{{ dataWindow.totalBars }} 根 · {{ dataWindow.sessions }} 个交易日</b></div>
            <div><span>完整区间</span><b class="mono">{{ dataWindow.from }} → {{ dataWindow.to }}</b></div>
            <div><span>本次回测使用</span><b>{{ dataWindow.usedBars }} 根 · {{ dataWindow.usedSessions }} 个交易日</b></div>
            <div><span>回测区间</span><b class="mono">{{ dataWindow.usedFrom }} → {{ dataWindow.usedTo }}</b></div>
            <div v-if="dataWindow.seedTime"><span>前收种子</span><b class="mono">{{ dataWindow.seedTime }}</b></div>
          </div>
          <p class="lab-footnote">
            数据源按各自接口可返回的最大长度取回K线（覆盖多个交易日），现在<strong>全部交易日都参与回测</strong>。每个交易日是独立的日内会话：已收盘交易日的末根K线按收盘价强制平掉未平仓腿，隔夜不持仓，次日做T池按 T+1 恢复，因此不会产生跨夜跳空的虚假信号；当日首根的涨跌幅/量比以昨日收盘与昨日末根量为基准。<strong v-if="!dataWindow.lastSessionComplete">最新交易日尚未收盘（末根 {{ dataWindow.usedTo }}），该日不强制平仓，未平仓腿按最新价计入浮动盈亏。</strong>
          </p>
        </div>

        <div v-if="mode === 'live'" class="lab-panel lab-live-kline">
          <div class="section-heading">
            <h3>{{ selected ? `${selected.name} ${selected.code}` : "" }}</h3>
            <div class="lab-live-actions">
              <span
                v-if="liveKlineErrorCount > 0"
                class="lab-live-error-count"
                :title="liveKlineError || '获取K线数据发生错误'"
              >
                错误 {{ liveKlineErrorCount }} 次
              </span>
              <button type="button" class="lab-live-refresh" :disabled="liveKlineLoading" @click="refreshLiveKline()">
                {{ liveKlineRefreshLabel }}
              </button>
            </div>
          </div>
          <p v-if="liveKlineError" class="lab-error">{{ liveKlineError }}</p>
          <p v-if="liveKlineLoading && !liveLatestBar" class="lab-empty">正在读取当前证券、当前周期的最新K线…</p>
          <template v-if="liveLatestBar">
            <div class="lab-window-grid">
              <div><span>周期 / 数据源</span><b>{{ liveKlineLabel || klinePeriodLabel(period) }}</b></div>
              <div><span>K线时间</span><b class="mono">{{ liveLatestBar.time }}</b></div>
              <div>
                <span>K线状态</span>
                <b>{{ liveKlineWindow?.lastSessionComplete === false ? "最新交易日未收盘" : "最新交易日已收盘" }}</b>
              </div>
            </div>
            <div class="lab-step-ohlcv">
              <div><span>开盘</span><b class="mono">{{ fmt(liveLatestBar.open) }}</b></div>
              <div><span>最高</span><b class="mono up">{{ fmt(liveLatestBar.high) }}</b></div>
              <div><span>最低</span><b class="mono down">{{ fmt(liveLatestBar.low) }}</b></div>
              <div><span>收盘</span><b class="mono">{{ fmt(liveLatestBar.close) }}</b></div>
              <div>
                <span>涨跌幅</span>
                <b class="mono" :class="liveLatestBar.changeTone">{{ liveLatestBar.changeLabel }}</b>
              </div>
              <div><span>成交量(手)</span><b class="mono">{{ fmt(liveLatestBar.volume, 0) }}</b></div>
              <div><span>成交额(元)</span><b class="mono">{{ liveLatestBar.amount == null ? "—" : fmt(liveLatestBar.amount, 0) }}</b></div>
            </div>
            <div class="lab-step-log">
              <div class="section-heading"><h3>规则比较结果</h3></div>
              <dl v-if="liveLatestDiagnosis">
                <div><dt>时间</dt><dd>{{ liveLatestDiagnosis.time }}</dd></div>
                <div>
                  <dt>涨跌幅</dt>
                  <dd>
                    {{ liveLatestDiagnosis.changePct == null ? "—" : signedChangeLabel(liveLatestDiagnosis.changePct) }}
                    <small>基准 {{ liveLatestDiagnosis.changeBase }}</small>
                  </dd>
                </div>
                <div>
                  <dt>量倍数</dt>
                  <dd>
                    {{ signedTimes(liveLatestDiagnosis.volumeTimes) }}
                    <small>基准 {{ liveLatestDiagnosis.volumeBase }}</small>
                  </dd>
                </div>
                <div><dt>均价偏离</dt><dd>{{ liveLatestDiagnosis.deviationPct }}%</dd></div>
                <div><dt>规则判定</dt><dd>{{ liveLatestDiagnosis.detail || "—" }}</dd></div>
                <div v-if="liveLatestDiagnosis.exitDetail"><dt>平仓判定</dt><dd>{{ liveLatestDiagnosis.exitDetail }}</dd></div>
                <div><dt>结果</dt><dd>{{ diagnosisResult(liveLatestDiagnosis) }}</dd></div>
                <div v-if="liveLatestDiagnosis.blocked"><dt>未开仓</dt><dd>{{ liveLatestDiagnosis.blocked }}</dd></div>
              </dl>
              <p v-else class="lab-step-detail">当前K线暂无规则比较结果。</p>
            </div>
            <p class="lab-footnote">
              实时开仓按当前证券、当前周期的最新K线判断，成交量倍数用这根K线和上一根K线的成交量。盘中未收盘的K线按已经出现的最高价、最低价判断。
              <template v-if="liveKlineNote">{{ liveKlineNote }}</template>
            </p>
          </template>
          <p v-else-if="!liveKlineLoading && !liveKlineError" class="lab-empty">还没有最新K线。点「刷新」重新读取。</p>
        </div>

        <div v-if="mode === 'backtest' && backtestPoints.length && stepBar" class="lab-panel lab-step-panel">
          <div class="section-heading">
            <h3>回测步进 · K线明细</h3>
            <span class="lab-step-count">第 {{ stepIndex + 1 }} / {{ backtestPoints.length }} 根 · {{ stepBar.time }}</span>
          </div>
          <div class="lab-step-controls">
            <button :disabled="stepIndex === 0" @click="stepIndex = 0">回到开头</button>
            <button :disabled="stepIndex === 0" @click="stepPrev">← 上一根</button>
            <button class="lab-step-next" :disabled="stepIndex >= backtestPoints.length - 1" @click="stepNext">下一根 →</button>
            <button :disabled="stepIndex >= backtestPoints.length - 1" @click="stepIndex = backtestPoints.length - 1">到末尾</button>
            <input
              class="lab-step-range"
              type="range"
              min="0"
              :max="Math.max(0, backtestPoints.length - 1)"
              v-model.number="stepIndex"
            />
          </div>
          <div v-if="stepOhlcv" class="lab-step-ohlcv">
            <div><span>时间</span><b class="mono">{{ stepOhlcv.time }}</b></div>
            <div><span>开盘</span><b class="mono">{{ fmt(stepOhlcv.open) }}</b></div>
            <div><span>最高</span><b class="mono up">{{ fmt(stepOhlcv.high) }}</b></div>
            <div><span>最低</span><b class="mono down">{{ fmt(stepOhlcv.low) }}</b></div>
            <div><span>收盘</span><b class="mono">{{ fmt(stepOhlcv.close) }}</b></div>
            <div>
              <span>涨跌幅</span>
              <b class="mono" :class="stepOhlcv.changeTone">{{ stepOhlcv.changeLabel }}</b>
            </div>
            <div><span>成交量(手)</span><b class="mono">{{ fmt(stepOhlcv.volume, 0) }}</b></div>
            <div><span>成交额(元)</span><b class="mono">{{ stepOhlcv.amount == null ? "—" : fmt(stepOhlcv.amount, 0) }}</b></div>
          </div>
          <div class="lab-step-chart-wrap" @mouseleave="clearHover">
          <svg v-if="stepChart" :viewBox="`0 0 ${stepChart.width} ${stepChart.height}`" preserveAspectRatio="xMidYMid meet" class="lab-step-chart">
            <line
              :x1="stepChart.pad.l" :x2="stepChart.width - stepChart.pad.r"
              :y1="stepChart.volumeTop + stepChart.volumeH" :y2="stepChart.volumeTop + stepChart.volumeH"
              class="lab-step-axis"
            />
            <g v-for="c in stepChart.candles" :key="c.key">
              <line
                v-if="c.hovered"
                :x1="c.x" :x2="c.x" :y1="stepChart.pad.t" :y2="stepChart.volumeTop + stepChart.volumeH"
                class="lab-step-cross"
              />
              <line
                :x1="c.x" :x2="c.x" :y1="c.wickTop" :y2="c.wickBottom"
                class="lab-candle-wick" :class="{ up: c.up, down: !c.up, current: c.current, hovered: c.hovered }"
              />
              <rect
                :x="c.x - stepChart.bodyW / 2" :y="c.bodyTop"
                :width="stepChart.bodyW" :height="c.bodyH"
                class="lab-candle-body" :class="{ up: c.up, down: !c.up, current: c.current, hovered: c.hovered }"
              />
              <rect
                :x="c.x - stepChart.bodyW / 2" :y="c.volumeTop"
                :width="stepChart.bodyW" :height="c.volumeH"
                class="lab-step-volume" :class="{ up: c.up, down: !c.up }"
              />
              <g v-if="c.closeMark" class="lab-trade-mark close">
                <polygon :points="c.closePoints" class="lab-trade-close" />
                <text :x="c.x" :y="c.closeY - 4" class="lab-trade-label close">平</text>
                <title>平仓 {{ c.closeMark.reason }} · {{ c.closeMark.price }}</title>
              </g>
              <g v-if="c.openMark" class="lab-trade-mark open">
                <polygon :points="c.openPoints" class="lab-trade-open" />
                <text :x="c.x" :y="c.openY + 14" class="lab-trade-label open">开</text>
                <title>开仓 {{ c.openMark.reason }} · {{ c.openMark.price }}</title>
              </g>
              <g
                class="lab-step-bar-meta"
                :transform="stepChart.rotateLabels
                  ? `translate(${c.x},${stepChart.labelTop}) rotate(-55)`
                  : `translate(${c.x},${stepChart.labelTop})`"
              >
                <text
                  class="lab-step-time"
                  :text-anchor="stepChart.rotateLabels ? 'end' : 'middle'"
                  x="0"
                  y="0"
                >{{ c.timeLabel }}</text>
                <text
                  class="lab-step-change"
                  :class="c.changeTone"
                  :text-anchor="stepChart.rotateLabels ? 'end' : 'middle'"
                  x="0"
                  y="11"
                >{{ c.changeLabel }}</text>
              </g>
            </g>
            <text :x="4" :y="stepChart.pad.t + 10" class="lab-axis">{{ fmt(stepChart.maxPrice, 2) }}</text>
            <text :x="4" :y="stepChart.priceBottom" class="lab-axis">{{ fmt(stepChart.minPrice, 2) }}</text>
            <rect
              v-for="c in stepChart.candles"
              :key="`hit-${c.key}`"
              class="lab-step-hit"
              :x="c.x - stepChart.slot / 2"
              y="0"
              :width="stepChart.slot"
              :height="stepChart.height"
              @mouseenter="setHover(c.key, $event)"
              @mousemove="setHover(c.key, $event)"
            />
          </svg>
          <div
            v-if="hoverBar"
            class="lab-step-hover"
            :style="{ left: hoverPos.left + 'px', top: hoverPos.top + 'px' }"
          >
            <b>{{ hoverBar.time }}</b>
            <div>开 {{ fmt(hoverBar.open) }} · 高 {{ fmt(hoverBar.high) }} · 低 {{ fmt(hoverBar.low) }} · 收 {{ fmt(hoverBar.close) }}</div>
            <div>
              涨跌幅
              <span :class="hoverBar.changeTone">{{ hoverBar.changeLabel }}</span>
              · 量 {{ fmt(hoverBar.volume, 0) }} 手
            </div>
            <div>判断：{{ hoverBar.result }}</div>
            <div v-if="hoverBar.diagnosis?.detail" class="lab-step-hover-detail">{{ hoverBar.diagnosis.detail }}</div>
            <div v-if="hoverBar.diagnosis?.exitDetail" class="lab-step-hover-detail">{{ hoverBar.diagnosis.exitDetail }}</div>
            <div v-if="hoverBar.openMark">开仓 {{ hoverBar.openMark.reason }} · {{ hoverBar.openMark.price }}</div>
            <div v-if="hoverBar.closeMark">平仓 {{ hoverBar.closeMark.reason }} · {{ hoverBar.closeMark.price }}</div>
          </div>
          </div>
          <div class="lab-step-legend">
            <span class="lab-trade-legend open">▲ 开仓</span>
            <span class="lab-trade-legend close">▼ 平仓</span>
            <span>每根K线下方显示时间与相对上一收盘的涨跌幅；步进只显示截至当前根已发生的开平仓。</span>
          </div>
          <div class="lab-step-log">
            <div class="section-heading"><h3>当前K线判断日志</h3></div>
            <dl v-if="stepDiagnosis">
              <div><dt>时间</dt><dd>{{ stepDiagnosis.time }}</dd></div>
              <div>
                <dt>涨跌幅</dt>
                <dd>
                  {{ stepDiagnosis.changePct == null ? "—" : signedChangeLabel(stepDiagnosis.changePct) }}
                  <small>基准 {{ stepDiagnosis.changeBase }}</small>
                </dd>
              </div>
              <div>
                <dt>量倍数</dt>
                <dd>
                  {{ signedTimes(stepDiagnosis.volumeTimes) }}
                  <small>基准 {{ stepDiagnosis.volumeBase }}</small>
                </dd>
              </div>
              <div><dt>均价偏离</dt><dd>{{ stepDiagnosis.deviationPct }}%</dd></div>
              <div><dt>规则判定</dt><dd>{{ stepDiagnosis.detail || "—" }}</dd></div>
              <div v-if="stepDiagnosis.exitDetail"><dt>平仓判定</dt><dd>{{ stepDiagnosis.exitDetail }}</dd></div>
              <div><dt>结果</dt><dd>{{ diagnosisResult(stepDiagnosis) }}</dd></div>
            </dl>
            <p v-else class="lab-step-detail">当前K线暂无诊断日志。</p>
          </div>
          <p class="lab-step-detail">
            当前K线信号：{{ stepDiagnosis?.action || "无" }}
            <template v-if="stepDiagnosis?.closed"> · 平仓：{{ stepDiagnosis.closed }}</template>
            <template v-if="stepDiagnosis?.blocked"> · 未开仓原因：{{ stepDiagnosis.blocked }}</template>
            · 红涨绿跌，成交量与K线同色；显示最近 {{ Math.min(stepIndex + 1, 60) }} 根。鼠标移到K线上可查看该根信息。
          </p>
        </div>

        <div v-if="openPositionRows.length" class="lab-panel lab-open-position">
          <div class="section-heading"><h3>持仓</h3></div>
          <p v-if="exitPriceError" class="lab-error">{{ exitPriceError }}</p>
          <div class="lab-table-scroll">
            <table>
              <thead>
                <tr>
                  <th>#</th><th>类型</th><th>数量</th><th>开仓时间</th><th>开仓价</th>
                  <th>止损价</th><th>止盈价</th>
                  <th>最新时间</th><th>最新价</th><th>持有天数</th><th>浮动盈亏</th><th>开仓原因</th><th>状态</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in openPositionRows" :key="row.key">
                  <td>{{ row.cycle }}</td>
                  <td>
                    {{ row.type === "forward" ? "正T" : "反T" }}
                    <span
                      :title="brokerChannelBadge(row).title"
                      :style="{
                        marginLeft: '4px',
                        padding: '1px 5px',
                        borderRadius: '999px',
                        fontSize: '11px',
                        fontWeight: 600,
                        background: brokerChannelBadge(row).bg,
                        color: brokerChannelBadge(row).color,
                      }"
                    >
                      {{ brokerChannelBadge(row).text }}
                    </span>
                  </td>
                  <td class="mono">{{ fmt(row.quantity, 0) }}</td>
                  <td>{{ tradeTimeText(row.openTime) }}</td>
                  <td class="mono">{{ row.openPrice }}</td>
                  <td class="mono">
                    <input
                      v-if="editingExitKey === row.key"
                      v-model="exitStopDraft"
                      class="lab-exit-price"
                      inputmode="decimal"
                      title="止损价。清空后恢复按平仓规则计算。"
                    />
                    <template v-else>{{ row.stopPrice }}</template>
                  </td>
                  <td class="mono">
                    <input
                      v-if="editingExitKey === row.key"
                      v-model="exitTakeDraft"
                      class="lab-exit-price"
                      inputmode="decimal"
                      title="止盈价。清空后恢复按平仓规则计算。"
                    />
                    <template v-else>{{ row.takeProfitPrice }}</template>
                  </td>
                  <td>{{ tradeTimeText(row.lastTime) }}</td>
                  <td class="mono">{{ row.lastPrice }}</td>
                  <td>{{ row.calendarDays }}</td>
                  <td class="mono" :class="tone(row.floating)">{{ fmt(row.floating) }}</td>
                  <td>{{ row.openReason }}</td>
                  <td>{{ row.reason }}</td>
                  <td>
                    <div class="lab-position-actions">
                      <template v-if="editingExitKey === row.key">
                        <button type="button" class="lab-position-edit" @click="saveExitEdit(row)">保存</button>
                        <button type="button" class="lab-position-edit" @click="cancelExitEdit">取消</button>
                      </template>
                      <template v-else>
                        <button type="button" class="lab-position-edit" @click="beginExitEdit(row)">
                          编辑
                        </button>
                        <button
                          v-if="isBrokerPendingRow(row)"
                          type="button"
                          class="lab-position-close"
                          style="border-color: #d97706; color: #b45309; background: #fff7ed;"
                          :disabled="cmsBusy"
                          @click="cancelPendingBrokerRow(row)"
                        >
                          撤单
                        </button>
                        <button v-else type="button" class="lab-position-close" @click="closeOpenRow(row)">
                          平仓
                        </button>
                      </template>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="lab-note">
            持仓中尚未平仓的记录不在「配对明细」里，浮动盈亏计入上方做T累计收益（含浮动）。止损价、止盈价默认按当前证券和当前周期的平仓规则计算，显示在原来的位置。点「编辑」后可调整这一笔的止损价和止盈价，清空后恢复规则价。任意行可点「平仓」按现价了结；平仓原因为「手动平仓」并写入配对明细。
          </p>
        </div>

        <div v-if="shown || displayCycles.length" class="lab-panel lab-trades">
          <div class="section-heading"><h3>配对明细</h3></div>
          <div class="lab-table-scroll">
            <table>
              <thead>
                <tr>
                  <th>#</th><th>类型</th><th>开仓数量</th><th>开仓时间</th><th>开仓价</th>
                  <th v-if="mode === 'backtest'">确认周期</th>
                  <th>平仓时间</th><th>平仓价</th><th>价差收益</th><th>费用</th><th>净收益</th><th>开仓原因</th><th>平仓原因</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in displayCycles" :key="c.manualId || `${c.index}-${c.openTime}-${c.closeTime}`">
                  <td>{{ c.index }}</td>
                  <td>{{ c.type === "forward" ? "正T" : "反T" }}</td>
                  <td class="mono">{{ fmt(c.quantity, 0) }}</td>
                  <td>{{ tradeTimeText(c.openTime) }}</td>
                  <td class="mono">{{ c.avgOpenPrice || c.openPrice }}</td>
                  <td v-if="mode === 'backtest'">{{ cycleConfirmPeriodText(c) }}</td>
                  <td>{{ tradeTimeText(c.closeTime) }}</td>
                  <td class="mono">{{ c.closePrice }}</td>
                  <td class="mono">{{ fmt(c.gross) }}</td>
                  <td class="mono">{{ fmt(c.fees) }}</td>
                  <td class="mono" :class="tone(c.net)">{{ fmt(c.net) }}</td>
                  <td>{{ c.openReason }}</td>
                  <td>{{ c.closeReason }}</td>
                  <td>
                    <button type="button" class="lab-pair-delete" @click.stop="deletePairCycle(c)">删除</button>
                  </td>
                </tr>
              </tbody>
            </table>
            <p v-if="!displayCycles.length" class="lab-empty">尚未产生配对，试着调低开仓规则阈值，或调低平仓规则中「达到涨跌幅度」的浮度百分比。</p>
          </div>
          <p v-for="n in shown?.notes ?? []" :key="n" class="lab-note">{{ n }}</p>
        </div>

        <div v-if="!hasResultView" class="lab-empty-main">
          <b>还没有模拟结果</b>
          <p>
            {{ mode === "backtest"
              ? "点击「运行回测」查看策略在价格序列上的表现。"
              : "点击「启动」或「手动走一步」开始实时模式。" }}
          </p>
        </div>
      </div>
    </div>

    <div v-if="cmsConfirmDialog" class="lab-confirm-mask" @click.self="closeCmsConfirm">
      <div class="lab-confirm-box" role="dialog" aria-modal="true">
        <h4>{{ cmsConfirmDialog.title }}</h4>
        <p class="lab-confirm-msg">{{ cmsConfirmDialog.message }}</p>
        <div class="lab-confirm-actions">
          <button type="button" @click="closeCmsConfirm">取消</button>
          <button type="button" class="primary" @click="confirmCmsDialog">
            {{ cmsConfirmDialog.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped src="./auto-lab.css"></style>
