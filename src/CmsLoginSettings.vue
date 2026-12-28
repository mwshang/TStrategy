<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { isTauri } from "@tauri-apps/api/core";
import {
  CMS_STATUS_EVENT,
  autoSolveCmsLoginCaptcha,
  cmsQueryCapitalAndHolding,
  extractCmsWindowCookie,
  fetchCmsSmsWebhookStatus,
  fillCmsLoginCaptcha,
  clickCmsGetSmsWhenReady,
  fillCmsLoginForm,
  fillCmsLoginFormWhenReady,
  fillCmsSmsCode,
  inspectCmsCookie,
  keepAliveCmsLoginWindow,
  loadCmsBrokerConfig,
  openCmsLoginWindow,
  openCmsLogDir,
  probeCmsLoginPage,
  openMacosFdaSettings,
  publishCmsConnectionStatus,
  readMacosCmsSmsCode,
  recognizeCmsCaptcha,
  saveCmsBrokerConfig,
  writeCmsFileLog,
  type CmsBrokerConfig,
} from "./sim/cmsBroker";
import { loadTradeEmailConfig, sendTradeEmail } from "./sim/tradeEmail";

const props = defineProps<{
  active?: boolean;
}>();

const cmsConfig = reactive<CmsBrokerConfig>(loadCmsBrokerConfig());
const cmsBusy = ref(false);
const cmsConnected = ref(false);
const cmsStatus = ref("");
const cmsLogs = ref<string[]>([]);
const cmsCaptchaAnswer = ref("");
const cmsSmsInput = ref("");
const cmsSmsWebhookUrl = ref("");
const cmsLastKeepAliveAt = ref("");
const macFdaWarning = ref("");

let cmsKeepAliveTimer: ReturnType<typeof setTimeout> | undefined;
let cmsSmsPollTimer: ReturnType<typeof setInterval> | undefined;
let cmsLoginPollTimer: ReturnType<typeof setInterval> | null = null;
let cmsLoginPollInFlight = false;
let cmsMacSmsPollTimer: ReturnType<typeof setInterval> | null = null;
let cmsMacSmsPollInFlight = false;
let lastHandledMacSmsRowId = 0;
let cmsLoginTimeoutEmailTimer: ReturnType<typeof setTimeout> | null = null;
let cmsLoginRetryTimer: ReturnType<typeof setTimeout> | null = null;
let cmsLoginResultWatchTimer: ReturnType<typeof setInterval> | null = null;
let cmsCaptchaErrorProbeTimer: ReturnType<typeof setTimeout> | null = null;
let cmsLoginFailCount = 0;
let cmsLoginRetryInFlight = false;
let cmsLoginAttemptActive = false;
let lastSeenSmsStamp = "";

const CMS_LOGIN_RETRY_DELAY_MS = 60_000;
const CMS_LOGIN_MAX_FAILS = 3;

const CMS_DAILY_LOGIN_DATE_KEY = "t-calculator:cms-daily-login-date";
let cmsDailyLoginTimer: ReturnType<typeof setInterval> | null = null;
let cmsDailyLoginInFlight = false;

const cmsCookieInfo = computed(() => inspectCmsCookie(cmsConfig.cookie));
const cmsLoggedInReady = computed(
  () => cmsConfig.enabled && (cmsCookieInfo.value.hasCms1 || cmsCookieInfo.value.hasSso),
);

function nowText(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function appendCmsLog(line: string) {
  cmsLogs.value = [`[${nowText()}] ${line}`, ...cmsLogs.value].slice(0, 100);
  const level = /失败|异常|错误/.test(line) ? "ERROR" : /跳过|警告|未/.test(line) ? "WARN" : "INFO";
  writeCmsFileLog("LOGIN", line, undefined, level);
}

async function handleOpenLogDir() {
  try {
    const dir = await openCmsLogDir();
    if (dir) {
      cmsStatus.value = `已打开本地日志目录：${dir}`;
      appendCmsLog(cmsStatus.value);
    }
  } catch (e) {
    cmsStatus.value = `打开日志目录失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

async function probeMacSmsPermission() {
  if (!isTauri()) return;
  try {
    await readMacosCmsSmsCode(Math.floor(Date.now() / 1000) + 60);
    macFdaWarning.value = "";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    macFdaWarning.value = `Mac 短信读取权限未生效（覆盖安装新版本后，请在「完全磁盘访问权限」中先关闭再重新打开 TStock，或删除后重新添加，再重启应用）：${msg}`;
    appendCmsLog(macFdaWarning.value);
  }
}

async function handleOpenMacFdaSettings() {
  try {
    await openMacosFdaSettings();
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "打开系统设置失败";
  }
}

watch(cmsConfig, () => saveCmsBrokerConfig({ ...cmsConfig }), { deep: true });

watch(
  [() => cmsConfig.enabled, cmsConnected, () => cmsConfig.fundAccount, () => cmsConfig.autoTrade],
  () => {
    publishCmsConnectionStatus({
      enabled: cmsConfig.enabled,
      connected: cmsConfig.enabled && cmsConnected.value,
      autoTrade: cmsConfig.autoTrade,
      brokerName: "招商证券",
      fundAccount: cmsConfig.fundAccount,
    });
  },
  { immediate: true },
);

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
      cmsLastKeepAliveAt.value = nowText();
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

function stopCmsDailyLoginTimer() {
  if (cmsDailyLoginTimer) {
    clearInterval(cmsDailyLoginTimer);
    cmsDailyLoginTimer = null;
  }
}

function stopCmsLoginPollTimer() {
  if (cmsLoginPollTimer) {
    clearInterval(cmsLoginPollTimer);
    cmsLoginPollTimer = null;
  }
}

async function runCmsAutoKeepAliveTick() {
  if (!cmsLoggedInReady.value || !cmsConfig.autoKeepAlive || cmsBusy.value) return;
  try {
    const snap = await keepAliveCmsLoginWindow();
    cmsConfig.cookie = snap.cookie;
    if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
    saveCmsBrokerConfig({ ...cmsConfig });
    cmsLastKeepAliveAt.value = nowText();
    appendCmsLog(`自动保活刷新成功（浏览器全量 Cookie ${snap.cookieNames.length}项）`);
  } catch {
    try {
      const res = await cmsQueryCapitalAndHolding({ ...cmsConfig });
      applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
      if (res.ok) {
        cmsConnected.value = true;
        cmsLastKeepAliveAt.value = nowText();
        appendCmsLog("自动保活心跳成功（接口会话已刷新）");
      } else {
        cmsConnected.value = false;
        appendCmsLog(`自动保活失败，已标记为未连接：${res.message}`);
      }
    } catch (e) {
      cmsConnected.value = false;
      appendCmsLog(`自动保活失败，已标记为未连接：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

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

watch(
  [cmsLoggedInReady, () => cmsConfig.autoKeepAlive, () => cmsConfig.keepAliveMinutes],
  () => scheduleNextCmsKeepAlive(),
  { immediate: true },
);

function beijingDateParts(now = new Date()) {
  const bj = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60_000);
  const y = bj.getFullYear();
  const m = String(bj.getMonth() + 1).padStart(2, "0");
  const d = String(bj.getDate()).padStart(2, "0");
  return {
    dateKey: `${y}-${m}-${d}`,
    weekday: bj.getDay(),
    hour: bj.getHours(),
    minute: bj.getMinutes(),
  };
}

async function verifyCmsSessionAlive(): Promise<boolean> {
  if (!cmsConfig.enabled) {
    cmsConnected.value = false;
    return false;
  }
  const snap = inspectCmsCookie(cmsConfig.cookie);
  if (!snap.hasCms1 && !snap.hasSso && !snap.hasCmsToken) {
    cmsConnected.value = false;
    return false;
  }
  try {
    const res = await cmsQueryCapitalAndHolding({ ...cmsConfig });
    applyCmsUpdatedCookie(res.updatedCookie, res.refreshedCookieKeys);
    cmsConnected.value = res.ok;
    if (!res.ok) {
      appendCmsLog(`招商会话已失效：${res.message}`);
    }
    return res.ok;
  } catch (e) {
    cmsConnected.value = false;
    appendCmsLog(`招商会话校验失败：${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

async function runCmsDailyAutoLoginIfDue() {
  if (!cmsConfig.autoDailyLogin || cmsDailyLoginInFlight || cmsBusy.value) {
    return;
  }
  const { dateKey, weekday, hour, minute } = beijingDateParts();
  if (weekday < 1 || weekday > 5) return;
  if (hour !== 9 || minute > 30) return;
  try {
    if (localStorage.getItem(CMS_DAILY_LOGIN_DATE_KEY) === dateKey) return;
  } catch {
    /* ignore */
  }
  if (cmsConnected.value) {
    const alive = await verifyCmsSessionAlive();
    if (alive) {
      appendCmsLog("09:00 检查：招商证券会话仍有效，跳过自动登录");
      try {
        localStorage.setItem(CMS_DAILY_LOGIN_DATE_KEY, dateKey);
      } catch {
        /* ignore */
      }
      return;
    }
    appendCmsLog("09:00 检查：隔夜会话已失效，开始自动重新登录");
  }
  cmsLoginFailCount = 0;
  stopCmsLoginRetryTimer();
  cmsDailyLoginInFlight = true;
  cmsBusy.value = true;
  cmsStatus.value = "已到交易日 09:00，正在自动打开招商登录页并发送手机验证码…";
  appendCmsLog(cmsStatus.value);
  const smsSinceUnixSec = Math.floor(Date.now() / 1000) - 30;
  try {
    const res = await openCmsLoginWindow({
      account: cmsConfig.fundAccount,
      password: cmsConfig.loginPassword,
      phone: cmsConfig.loginPhone,
    });
    try {
      localStorage.setItem(CMS_DAILY_LOGIN_DATE_KEY, dateKey);
    } catch {
      /* ignore */
    }
    await fillCmsLoginFormWhenReady({
      account: cmsConfig.fundAccount,
      password: cmsConfig.loginPassword,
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
      password: cmsConfig.loginPassword,
      phone: cmsConfig.loginPhone,
    });
    cmsStatus.value = `09:00 自动登录：${res.message}${captchaNote}${smsRes.clickedSms ? "，已触发发送手机短信验证码" : "，请检查登录页获取短信按钮"}`;
    appendCmsLog(cmsStatus.value);
    cmsLoginAttemptActive = true;
    startMacSmsAutoLoginPoll(smsSinceUnixSec);
    startCmsLoginPollTimer();
    startCmsLoginTimeoutEmailTimer("09:00 自动登录");
    scheduleCmsCaptchaErrorProbe();
  } catch (e) {
    cmsStatus.value = `09:00 自动登录失败：${e instanceof Error ? e.message : String(e)}`;
    appendCmsLog(cmsStatus.value);
  } finally {
    cmsBusy.value = false;
    cmsDailyLoginInFlight = false;
  }
}

watch(
  () => cmsConfig.autoDailyLogin,
  (on, prev) => {
    stopCmsDailyLoginTimer();
    if (!on) return;
    if (prev === false) {
      try {
        localStorage.removeItem(CMS_DAILY_LOGIN_DATE_KEY);
      } catch {
        /* ignore */
      }
    }
    void runCmsDailyAutoLoginIfDue();
    cmsDailyLoginTimer = setInterval(() => void runCmsDailyAutoLoginIfDue(), 10_000);
  },
  { immediate: true },
);

function onAppBecameActive() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  void runCmsDailyAutoLoginIfDue();
  if (cmsConfig.enabled && cmsConnected.value) {
    void verifyCmsSessionAlive();
  }
}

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

watch(
  () => props.active,
  (open) => {
    if (open) {
      void refreshCmsSmsWebhookInfo();
      stopCmsSmsPollTimer();
      cmsSmsPollTimer = setInterval(() => void refreshCmsSmsWebhookInfo(), 2500);
    } else {
      stopCmsSmsPollTimer();
    }
  },
  { immediate: true },
);

function stopCmsLoginTimeoutEmailTimer() {
  if (cmsLoginTimeoutEmailTimer !== null) {
    clearTimeout(cmsLoginTimeoutEmailTimer);
    cmsLoginTimeoutEmailTimer = null;
  }
}

/** 发起登录后 2 分钟仍未连接成功时，自动通过已配置的 SMTP 邮箱发送提醒。 */
function startCmsLoginTimeoutEmailTimer(triggerLabel: string) {
  stopCmsLoginTimeoutEmailTimer();
  const startedAtText = nowText();
  cmsLoginTimeoutEmailTimer = setTimeout(async () => {
    cmsLoginTimeoutEmailTimer = null;
    if (cmsConnected.value) return;
    const emailCfg = loadTradeEmailConfig();
    if (!emailCfg.from.trim() || !emailCfg.authCode.trim()) {
      appendCmsLog("招商登录已超过 2 分钟仍未连接，但未配置发件邮箱或授权码，跳过邮件通知");
      return;
    }
    const recentLogs = cmsLogs.value.slice(0, 8).join("\n");
    const subject = `[T刻] 招商证券登录超时提醒（${triggerLabel}超过2分钟未成功）`;
    const body = [
      `触发来源：${triggerLabel}`,
      `开始时间：${startedAtText}`,
      `当前时间：${nowText()}`,
      `资金账号：${cmsConfig.fundAccount || "未填写"}`,
      `当前状态：${cmsStatus.value || "未连接"}`,
      "",
      "最近登录日志：",
      recentLogs || "（无）",
      "",
      "请尽快检查招商证券登录窗口或短信验证码，以免影响实盘交易。",
    ].join("\n");
    try {
      await sendTradeEmail(emailCfg, subject, body);
      appendCmsLog(`招商登录超过 2 分钟仍未成功，已发送邮件通知至 ${emailCfg.to.trim() || emailCfg.from.trim()}`);
    } catch (e) {
      appendCmsLog(`招商登录超时邮件发送失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, 2 * 60 * 1000);
}

watch(cmsConnected, (ok) => {
  if (ok) {
    stopCmsLoginTimeoutEmailTimer();
    markCmsLoginAttemptSuccess();
  }
});

function stopCmsLoginResultWatch() {
  if (cmsLoginResultWatchTimer !== null) {
    clearInterval(cmsLoginResultWatchTimer);
    cmsLoginResultWatchTimer = null;
  }
}

function stopCmsCaptchaErrorProbe() {
  if (cmsCaptchaErrorProbeTimer !== null) {
    clearTimeout(cmsCaptchaErrorProbeTimer);
    cmsCaptchaErrorProbeTimer = null;
  }
}

function stopCmsLoginRetryTimer() {
  if (cmsLoginRetryTimer !== null) {
    clearTimeout(cmsLoginRetryTimer);
    cmsLoginRetryTimer = null;
  }
}

function markCmsLoginAttemptSuccess() {
  cmsLoginAttemptActive = false;
  cmsLoginFailCount = 0;
  cmsLoginRetryInFlight = false;
  stopCmsLoginResultWatch();
  stopCmsCaptchaErrorProbe();
  stopCmsLoginRetryTimer();
}

function isCmsCaptchaOrSmsError(hint: string, pageText: string): boolean {
  const text = `${hint} ${pageText}`;
  return /(验证码|短信|图形码|校验码|动态码).{0,8}(错误|不正确|有误|失效|过期|失败)|(错误|不正确|有误).{0,6}(验证码|短信)/.test(
    text,
  );
}

async function sendCmsLoginFailEmail(reason: string) {
  const emailCfg = loadTradeEmailConfig();
  if (!emailCfg.from.trim() || !emailCfg.authCode.trim()) {
    appendCmsLog("招商登录连续 3 次失败，但未配置发件邮箱或授权码，跳过邮件通知");
    return;
  }
  const recentLogs = cmsLogs.value.slice(0, 8).join("\n");
  const subject = "[T刻] 招商证券连续 3 次自动登录失败";
  const body = [
    `失败原因：${reason}`,
    `连续失败次数：${cmsLoginFailCount}`,
    `当前时间：${nowText()}`,
    `资金账号：${cmsConfig.fundAccount || "未填写"}`,
    `当前状态：${cmsStatus.value || "未连接"}`,
    "",
    "最近登录日志：",
    recentLogs || "（无）",
    "",
    "请尽快检查图形验证码识别、手机短信验证码和登录窗口，以免影响实盘交易。",
  ].join("\n");
  try {
    await sendTradeEmail(emailCfg, subject, body);
    appendCmsLog(`招商登录连续 3 次失败，已发送邮件通知至 ${emailCfg.to.trim() || emailCfg.from.trim()}`);
  } catch (e) {
    appendCmsLog(`招商登录失败邮件发送失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function handleCmsLoginVerifyFailure(reason: string) {
  if (cmsConnected.value || cmsLoginRetryInFlight) return;
  cmsLoginAttemptActive = false;
  stopCmsLoginResultWatch();
  stopCmsCaptchaErrorProbe();
  stopMacSmsAutoLoginPoll();
  cmsLoginFailCount += 1;
  appendCmsLog(`招商登录失败（第 ${cmsLoginFailCount}/${CMS_LOGIN_MAX_FAILS} 次）：${reason}`);
  if (cmsLoginFailCount >= CMS_LOGIN_MAX_FAILS) {
    cmsStatus.value = `招商登录连续 ${CMS_LOGIN_MAX_FAILS} 次失败：${reason}`;
    appendCmsLog(cmsStatus.value);
    await sendCmsLoginFailEmail(reason);
    return;
  }
  cmsStatus.value = `${reason}，1 分钟后重新执行登录流程（已失败 ${cmsLoginFailCount}/${CMS_LOGIN_MAX_FAILS} 次）`;
  appendCmsLog(cmsStatus.value);
  stopCmsLoginRetryTimer();
  cmsLoginRetryTimer = setTimeout(() => {
    cmsLoginRetryTimer = null;
    void retryCmsAutoLoginFlow();
  }, CMS_LOGIN_RETRY_DELAY_MS);
}

async function probeCmsLoginFailureOnce(): Promise<string | null> {
  if (cmsConnected.value) return null;
  try {
    const probe = await probeCmsLoginPage();
    if (!probe) return null;
    if (isCmsCaptchaOrSmsError(probe.errorHint, probe.pageText)) {
      return probe.errorHint || "图形验证码或手机验证码校验失败";
    }
  } catch {
    /* 登录窗口可能正在跳转 */
  }
  return null;
}

function scheduleCmsCaptchaErrorProbe() {
  if (!isTauri()) return;
  stopCmsCaptchaErrorProbe();
  cmsCaptchaErrorProbeTimer = setTimeout(() => {
    cmsCaptchaErrorProbeTimer = null;
    void (async () => {
      if (!cmsLoginAttemptActive || cmsConnected.value) return;
      const reason = await probeCmsLoginFailureOnce();
      if (reason) await handleCmsLoginVerifyFailure(reason);
    })();
  }, 3500);
}

function startCmsLoginResultWatch() {
  if (!isTauri()) return;
  cmsLoginAttemptActive = true;
  stopCmsLoginResultWatch();
  const startedAt = Date.now();
  cmsLoginResultWatchTimer = setInterval(() => {
    void (async () => {
      if (!cmsLoginAttemptActive || cmsConnected.value) {
        stopCmsLoginResultWatch();
        return;
      }
      const reason = await probeCmsLoginFailureOnce();
      if (reason) {
        await handleCmsLoginVerifyFailure(reason);
        return;
      }
      if (Date.now() - startedAt < 40_000) return;
      try {
        const probe = await probeCmsLoginPage();
        if (probe?.stillLogin) {
          await handleCmsLoginVerifyFailure("提交登录后仍停留在登录页，验证码或手机验证码可能识别错误");
          return;
        }
      } catch {
        /* ignore */
      }
      stopCmsLoginResultWatch();
    })();
  }, 2000);
}

function stopMacSmsAutoLoginPoll() {
  if (cmsMacSmsPollTimer !== null) {
    clearInterval(cmsMacSmsPollTimer);
    cmsMacSmsPollTimer = null;
  }
  cmsMacSmsPollInFlight = false;
}

/** 填入短信验证码并点击登录；发送短信后登录页可能清空密码，点击前先补填账号/密码/手机号。 */
async function autoFillSmsAndLogin(code: string) {
  await fillCmsSmsCode(code, { autoSubmit: false });
  try {
    await fillCmsLoginForm({
      account: cmsConfig.fundAccount,
      password: cmsConfig.loginPassword,
      phone: cmsConfig.loginPhone,
    });
  } catch {
    /* 补填失败时仍尝试登录 */
  }
  await fillCmsSmsCode(code, { autoSubmit: true });
}

/** macOS 桌面端：轮询本机“信息”数据库，收到招商 6 位短信验证码后自动填入并点击登录。 */
function startMacSmsAutoLoginPoll(sinceUnixSec: number) {
  if (!isTauri()) return;
  stopMacSmsAutoLoginPoll();
  const startedAt = Date.now();
  const wasConnectedAtStart = cmsConnected.value;
  appendCmsLog(
    `已启动 Mac 信息短信验证码监听（起点 ${sinceUnixSec}，最长 3 分钟${wasConnectedAtStart ? "，重登模式" : ""}）`,
  );
  cmsMacSmsPollTimer = setInterval(async () => {
    if (!wasConnectedAtStart && cmsConnected.value) {
      appendCmsLog("检测到招商证券已连接成功，停止 Mac 信息短信监听");
      stopMacSmsAutoLoginPoll();
      return;
    }
    if (Date.now() - startedAt > 3 * 60 * 1000) {
      appendCmsLog("Mac 信息短信监听已超过 3 分钟未收到新验证码，自动停止");
      stopMacSmsAutoLoginPoll();
      return;
    }
    if (cmsMacSmsPollInFlight) return;
    cmsMacSmsPollInFlight = true;
    try {
      const sms = await readMacosCmsSmsCode(sinceUnixSec);
      if (sms && sms.code && sms.rowid !== lastHandledMacSmsRowId) {
        lastHandledMacSmsRowId = sms.rowid;
        cmsSmsInput.value = sms.code;
        await autoFillSmsAndLogin(sms.code);
        const tip = `已从 Mac 信息自动读取招商短信验证码 ${sms.code}（rowid=${sms.rowid}），已自动填入并点击登录`;
        cmsStatus.value = tip;
        appendCmsLog(tip);
        stopMacSmsAutoLoginPoll();
        startCmsLoginResultWatch();
      }
    } catch (e) {
      appendCmsLog(`Mac 信息自动读取短信暂未成功，继续监听：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      cmsMacSmsPollInFlight = false;
    }
  }, 2500);
  void (async () => {
    try {
      const sms = await readMacosCmsSmsCode(sinceUnixSec);
      if (sms && sms.code && sms.rowid !== lastHandledMacSmsRowId) {
        lastHandledMacSmsRowId = sms.rowid;
        cmsSmsInput.value = sms.code;
        await autoFillSmsAndLogin(sms.code);
        const tip = `已从 Mac 信息自动读取招商短信验证码 ${sms.code}（rowid=${sms.rowid}），已自动填入并点击登录`;
        cmsStatus.value = tip;
        appendCmsLog(tip);
        stopMacSmsAutoLoginPoll();
        startCmsLoginResultWatch();
      }
    } catch (e) {
      appendCmsLog(`Mac 信息自动读取短信暂未成功，继续监听：${e instanceof Error ? e.message : String(e)}`);
    }
  })();
}

function startCmsLoginPollTimer() {
  stopCmsLoginPollTimer();
  const startedAt = Date.now();
  const cookieAtStart = cmsConfig.cookie;
  cmsLoginPollTimer = setInterval(async () => {
    if (Date.now() - startedAt > 10 * 60 * 1000) {
      stopCmsLoginPollTimer();
      return;
    }
    if (cmsLoginPollInFlight || cmsBusy.value) return;
    cmsLoginPollInFlight = true;
    try {
      const snap = await extractCmsWindowCookie();
      const cookieChanged = Boolean(snap.cookie && snap.cookie !== cookieAtStart);
      if ((snap.hasCms1 || snap.hasSso) && snap.cookie && (cookieChanged || !cmsConnected.value)) {
        cmsConfig.cookie = snap.cookie;
        if (snap.userAgent) cmsConfig.userAgent = snap.userAgent;
        if (!cmsConfig.enabled) cmsConfig.enabled = true;
        await autoConnectCmsWithSavedCookie("检测到浏览器已登录");
        if (cmsConnected.value) {
          stopCmsLoginPollTimer();
        }
      }
    } catch {
      /* 继续轮询 */
    } finally {
      cmsLoginPollInFlight = false;
    }
  }, 3000);
}

async function retryCmsAutoLoginFlow() {
  if (cmsConnected.value || cmsBusy.value) return;
  cmsLoginRetryInFlight = true;
  appendCmsLog("验证码或手机验证码校验失败，开始重新执行登录流程");
  try {
    await handleOpenCmsLogin(true);
  } finally {
    cmsLoginRetryInFlight = false;
  }
}

async function handleOpenCmsLogin(isRetry = false) {
  if (!isRetry) {
    cmsLoginFailCount = 0;
    stopCmsLoginRetryTimer();
    stopCmsLoginResultWatch();
    stopCmsCaptchaErrorProbe();
  }
  cmsBusy.value = true;
  cmsStatus.value = isRetry
    ? "验证码校验失败，正在重新打开招商登录页并自动填充…"
    : "正在打开招商登录页并自动填充账号与手机号…";
  const smsSinceUnixSec = Math.floor(Date.now() / 1000) - 30;
  try {
    const res = await openCmsLoginWindow({
      account: cmsConfig.fundAccount,
      password: cmsConfig.loginPassword,
      phone: cmsConfig.loginPhone,
    });
    let fillNote = "";
    if (isTauri()) {
      await fillCmsLoginFormWhenReady({
        account: cmsConfig.fundAccount,
        password: cmsConfig.loginPassword,
        phone: cmsConfig.loginPhone,
      });
      fillNote = "；桌面端已自动填充账号/手机号";
    }
    let captchaNote = "";
    try {
      const cap = await autoSolveCmsLoginCaptcha(cmsConfig);
      cmsCaptchaAnswer.value = cap.answer;
      captchaNote = cap.filled
        ? `；已自动识别并填入图形验证码：${cap.answer}`
        : `；图形验证码识别结果：${cap.answer}`;
    } catch (e) {
      appendCmsLog(`图形验证码自动识别跳过：${e instanceof Error ? e.message : String(e)}`);
    }
    let smsNote = "";
    if (cmsConfig.oneClickLogin || cmsConfig.autoDailyLogin) {
      try {
        const smsRes = await clickCmsGetSmsWhenReady({
          account: cmsConfig.fundAccount,
          password: cmsConfig.loginPassword,
          phone: cmsConfig.loginPhone,
        });
        smsNote = smsRes.clickedSms
          ? "；一键登录已点击“获取验证码”，等待自动登录"
          : "；一键登录未检测到“获取验证码”按钮，请检查登录页";
      } catch (e) {
        appendCmsLog(`一键登录触发发送短信失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    cmsStatus.value = `${res.message}${fillNote}${captchaNote}${smsNote}（登录成功后将自动检测并连接）`;
    appendCmsLog(cmsStatus.value);
    if (cmsConfig.oneClickLogin || cmsConfig.autoDailyLogin) {
      cmsLoginAttemptActive = true;
      scheduleCmsCaptchaErrorProbe();
    }
    startMacSmsAutoLoginPoll(smsSinceUnixSec);
    startCmsLoginPollTimer();
    startCmsLoginTimeoutEmailTimer(isRetry ? "登录失败后重试" : "手动打开登录页");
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

async function handleTestCmsConnection() {
  cmsBusy.value = true;
  cmsStatus.value = "正在同步登录 Cookie 并查询招商证券资金与持仓…";
  try {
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
      cmsLastKeepAliveAt.value = nowText();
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

async function handleFillCmsLoginForm(clickGetSms: boolean) {
  cmsBusy.value = true;
  try {
    const res = await fillCmsLoginForm({
      account: cmsConfig.fundAccount,
      password: cmsConfig.loginPassword,
      phone: cmsConfig.loginPhone,
      clickGetSms,
    });
    const parts: string[] = [];
    if (res.filled.length) parts.push(`已自动填充：${res.filled.join(" / ")}`);
    if (res.clickedSms) parts.push("已点击“获取验证码”");
    cmsStatus.value = parts.length ? parts.join("，") : "未检测到可填充字段，请确认登录页已打开";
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
    cmsStatus.value = res.filled
      ? `已提取并填入短信验证码：${res.code}`
      : `已提取验证码 ${res.code}，但未找到登录页短信输入框`;
    appendCmsLog(cmsStatus.value);
  } catch (e) {
    cmsStatus.value = e instanceof Error ? e.message : "填入短信验证码失败";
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
  cmsStatus.value = "正在识别图形验证码…";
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

const confirmDialog = ref<{
  title: string;
  message: string;
  confirmText: string;
  onConfirm: () => void;
} | null>(null);

function toggleCmsAutoTrade(event: Event) {
  const input = event.target as HTMLInputElement;
  const checked = input.checked;
  if (checked) {
    input.checked = false;
    cmsConfig.autoTrade = false;
    confirmDialog.value = {
      title: "开启实时信号自动实盘下单",
      message:
        "开启“自动实盘下单”后，实时模式触发新开仓/平仓信号时将直接向招商证券提交真实委托！\n请确认已测试连接、核对股东账号及交易股数，是否开启？",
      confirmText: "确认开启",
      onConfirm: () => {
        cmsConfig.autoTrade = true;
        saveCmsBrokerConfig({ ...cmsConfig });
        appendCmsLog("已开启实时信号自动实盘下单");
      },
    };
    return;
  }
  cmsConfig.autoTrade = false;
}

function onExternalStatus() {
  const latest = loadCmsBrokerConfig();
  if (latest.cookie !== cmsConfig.cookie) cmsConfig.cookie = latest.cookie;
  if (latest.autoTrade !== cmsConfig.autoTrade) cmsConfig.autoTrade = latest.autoTrade;
}

onMounted(() => {
  window.addEventListener(CMS_STATUS_EVENT, onExternalStatus);
  window.addEventListener("focus", onAppBecameActive);
  document.addEventListener("visibilitychange", onAppBecameActive);
  if (cmsConfig.enabled) void autoConnectCmsWithSavedCookie("启动自动连接");
  void probeMacSmsPermission();
});

onBeforeUnmount(() => {
  window.removeEventListener(CMS_STATUS_EVENT, onExternalStatus);
  window.removeEventListener("focus", onAppBecameActive);
  document.removeEventListener("visibilitychange", onAppBecameActive);
  stopCmsKeepAliveTimer();
  stopCmsSmsPollTimer();
  stopCmsDailyLoginTimer();
  stopMacSmsAutoLoginPoll();
  stopCmsLoginPollTimer();
  stopCmsLoginTimeoutEmailTimer();
  stopCmsLoginRetryTimer();
  stopCmsLoginResultWatch();
  stopCmsCaptchaErrorProbe();
});
</script>

<template>
  <div class="cms-login-grid">
    <div class="cms-card">
      <div class="cms-login-head">
        <h3>招商证券实盘连接</h3>
        <span class="cms-badge" :class="{ on: cmsConfig.autoTrade }">
          {{ cmsConfig.autoTrade ? "自动下单：开" : "自动下单：关" }}
        </span>
      </div>

      <label class="cms-check">
        <input v-model="cmsConfig.enabled" type="checkbox" />
        <span>启用招商证券网页 Cookie 实盘接口</span>
      </label>

      <div class="cms-btn-grid">
        <button type="button" class="primary" :disabled="cmsBusy" @click="() => void handleOpenCmsLogin()">
          打开招商登录页
        </button>
        <button type="button" :disabled="cmsBusy" @click="handleReadCmsCookie">
          读取登录 Cookie
        </button>
        <button type="button" :disabled="cmsBusy" @click="handleKeepAliveCmsCookie">
          保活刷新 Cookie
        </button>
        <button type="button" :disabled="cmsBusy" @click="handleTestCmsConnection">
          {{ cmsBusy ? "请求中…" : "测试连接/查持仓" }}
        </button>
      </div>

      <div class="cms-form-row">
        <label>
          <span>资金账号 / 牛卡号（登录自动填 &amp; 查成交用）</span>
          <input v-model="cmsConfig.fundAccount" placeholder="例如 00xxxxxxxx" />
        </label>
        <label>
          <span>登录手机号（打开登录页自动填）</span>
          <input v-model="cmsConfig.loginPhone" placeholder="11位手机号" maxlength="11" />
        </label>
        <label>
          <span>交易密码（本地保存，打开登录页自动填）</span>
          <input v-model="cmsConfig.loginPassword" type="password" placeholder="选填，打开登录页自动填" />
        </label>
      </div>

      <div class="cms-form-row">
        <label>
          <span>短信验证码 / 整条短信</span>
          <div class="cms-inline">
            <input v-model="cmsSmsInput" placeholder="粘贴招商短信或6位码" />
            <button type="button" :disabled="cmsBusy" @click="handleFillCmsSmsCode">
              填入短信验证码
            </button>
          </div>
        </label>
        <label>
          <span>图形验证码识别结果（也可在此框 Ctrl+V 粘贴截图）</span>
          <div class="cms-inline">
            <input
              :value="cmsCaptchaAnswer"
              readonly
              placeholder="打开登录页自动识别，或截图后在此 Ctrl+V"
              @paste="handlePasteCmsCaptcha"
            />
            <button type="button" :disabled="cmsBusy" @click="handleAutoSolveCmsCaptcha">
              识别验证码
            </button>
          </div>
        </label>
      </div>

      <div class="cms-btn-grid">
        <button type="button" :disabled="cmsBusy" @click="handleFillCmsLoginForm(true)">
          触发获取短信验证码
        </button>
      </div>

      <p v-if="cmsSmsWebhookUrl" class="cms-hint">
        手机短信自动推送 Webhook：<code>{{ cmsSmsWebhookUrl }}</code>
      </p>

      <label class="cms-field">
        <span>
          招商 Cookie（{{
            cmsCookieInfo.hasCms1 && cmsCookieInfo.hasSso
              ? `票据齐全：${cmsCookieInfo.cookieNames.length}项`
              : cmsCookieInfo.hasCms1 || cmsCookieInfo.hasSso
                ? `部分票据：${cmsCookieInfo.cookieNames.length}项`
                : "未检测到 cms1/sso 票据"
          }}）
        </span>
        <input
          v-model="cmsConfig.cookie"
          type="password"
          placeholder="点击上方“打开招商登录页”登录后自动获取"
        />
      </label>

      <div class="cms-form-row">
        <label>
          <span>上海股东账号</span>
          <input v-model="cmsConfig.shGdzh" placeholder="A 开头股东号" />
        </label>
        <label>
          <span>深圳股东账号</span>
          <input v-model="cmsConfig.szGdzh" placeholder="0 开头股东号" />
        </label>
        <label>
          <span>自定义 User-Agent（留空自动使用）</span>
          <input v-model="cmsConfig.userAgent" placeholder="可留空" />
        </label>
      </div>
    </div>

    <div class="cms-card">
      <h3>自动登录、保活与实盘下单开关</h3>

      <div class="cms-form-row">
        <label class="cms-check">
          <input v-model="cmsConfig.autoKeepAlive" type="checkbox" />
          <span>登录后自动保活刷新 Cookie</span>
        </label>
        <label>
          <span>保活基准间隔（分钟，±30%随机）</span>
          <input v-model.number="cmsConfig.keepAliveMinutes" type="number" min="1" max="30" />
        </label>
      </div>

      <label class="cms-check">
        <input v-model="cmsConfig.oneClickLogin" type="checkbox" />
        <span>一键登录（打开登录页后自动识别图形验证码、发送短信验证码并自动登录）</span>
      </label>

      <label class="cms-check">
        <input v-model="cmsConfig.autoDailyLogin" type="checkbox" />
        <span>交易日每天 09:00 自动登录并发送手机验证码</span>
      </label>

      <label class="cms-check">
        <input v-model="cmsConfig.simulateBeforeOrder" type="checkbox" />
        <span>下单前拟人前置校验（防反爬，依次请求 getuserinfo/输入代码/查最大可买）</span>
      </label>

      <label class="cms-check">
        <input
          :checked="cmsConfig.autoTrade"
          type="checkbox"
          :disabled="!cmsConfig.enabled"
          @change="toggleCmsAutoTrade"
        />
        <span>实时信号自动实盘下单（慎用，异常自动熔断）</span>
      </label>

      <div class="cms-check-row">
        <label class="cms-check">
          <input v-model="cmsConfig.buyEnabled" type="checkbox" />
          <span>允许实盘买入</span>
        </label>
        <label class="cms-check">
          <input v-model="cmsConfig.sellEnabled" type="checkbox" />
          <span>允许实盘卖出</span>
        </label>
      </div>

      <details class="cms-details">
        <summary>百度 OCR 备选配置（留空默认使用免费免 Key 本地离线 OCR）</summary>
        <div class="cms-form-row" style="margin-top: 8px;">
          <label>
            <span>百度 OCR API Key</span>
            <input v-model="cmsConfig.baiduOcrApiKey" placeholder="可留空" />
          </label>
          <label>
            <span>百度 OCR Secret Key</span>
            <input v-model="cmsConfig.baiduOcrSecretKey" type="password" placeholder="可留空" />
          </label>
        </div>
      </details>

      <p v-if="cmsLastKeepAliveAt" class="cms-hint">
        上次自动刷新/保活时间：{{ cmsLastKeepAliveAt }}
      </p>
      <p v-if="macFdaWarning" class="cms-status-line" style="color: #b42318;">
        {{ macFdaWarning }}
      </p>
      <p v-if="cmsStatus" class="cms-status-line">{{ cmsStatus }}</p>
      <div v-if="isTauri()" class="cms-btn-row" style="margin-top: 6px;">
        <button type="button" @click="handleOpenLogDir">打开本地日志目录</button>
        <button v-if="macFdaWarning" type="button" @click="handleOpenMacFdaSettings">
          打开完全磁盘访问权限设置
        </button>
      </div>
      <ul v-if="cmsLogs.length" class="cms-login-logs">
        <li v-for="(log, idx) in cmsLogs" :key="idx">{{ log }}</li>
      </ul>
    </div>

    <div v-if="confirmDialog" class="cms-confirm-mask" @click.self="confirmDialog = null">
      <div class="cms-confirm-box" role="dialog" aria-modal="true">
        <h4>{{ confirmDialog.title }}</h4>
        <p>{{ confirmDialog.message }}</p>
        <div class="cms-confirm-actions">
          <button type="button" @click="confirmDialog = null">取消</button>
          <button
            type="button"
            class="primary"
            @click="() => { const fn = confirmDialog?.onConfirm; confirmDialog = null; fn?.(); }"
          >
            {{ confirmDialog.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cms-login-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 16px;
  align-items: start;
}
@media (max-width: 920px) {
  .cms-login-grid {
    grid-template-columns: 1fr;
  }
}
.cms-card {
  padding: 16px 18px;
  border: 1px solid var(--line, #e2e6ef);
  border-radius: 10px;
  background: var(--surface, #fff);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.cms-card h3 {
  margin: 0;
  font-size: 15px;
}
.cms-login-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.cms-badge {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: #eef2f7;
  color: #5c6b7a;
}
.cms-badge.on {
  background: #e6f6ee;
  color: #0d8a55;
}
.cms-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
}
.cms-check-row {
  display: flex;
  gap: 18px;
  flex-wrap: wrap;
}
.cms-btn-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.cms-btn-grid button,
.cms-inline button {
  padding: 6px 12px;
  border: 1px solid var(--line, #cbd5e1);
  border-radius: 6px;
  background: #fff;
  color: #1e293b;
  font-size: 13px;
  cursor: pointer;
}
.cms-btn-grid button.primary {
  border-color: #1f6feb;
  background: #1f6feb;
  color: #fff;
}
.cms-btn-grid button:disabled,
.cms-inline button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.cms-form-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}
@media (max-width: 640px) {
  .cms-form-row {
    grid-template-columns: 1fr;
  }
}
.cms-form-row label,
.cms-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted, #5c6574);
  min-width: 0;
}
.cms-form-row input,
.cms-field input {
  width: 100%;
  height: 32px;
  padding: 5px 8px;
  border: 1px solid var(--line, #d5dbe5);
  border-radius: 6px;
  font-size: 13px;
  box-sizing: border-box;
}
.cms-inline {
  display: flex;
  gap: 6px;
}
.cms-inline input {
  flex: 1;
  min-width: 0;
}
.cms-inline button {
  flex-shrink: 0;
  height: 32px;
  padding: 0 10px;
  white-space: nowrap;
}
.cms-details {
  font-size: 12px;
  color: var(--muted, #5c6574);
}
.cms-details summary {
  cursor: pointer;
}
.cms-hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #5c6574);
}
.cms-status-line {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: #f5f7fb;
  font-size: 13px;
}
.cms-login-logs {
  margin: 0;
  padding: 8px 10px 8px 22px;
  max-height: 200px;
  overflow-y: auto;
  overflow-x: hidden;
  border: 1px solid #dfe7f2;
  border-radius: 6px;
  background: #f8fafd;
  color: #5b6b7d;
  font-size: 12px;
  line-height: 1.5;
  word-break: break-all;
}
.cms-login-logs li + li {
  margin-top: 3px;
}
.cms-confirm-mask {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.42);
}
.cms-confirm-box {
  width: min(420px, calc(100vw - 32px));
  padding: 18px 20px;
  border-radius: 10px;
  background: #fff;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.22);
}
.cms-confirm-box h4 {
  margin: 0 0 10px;
  font-size: 15px;
}
.cms-confirm-box p {
  margin: 0 0 16px;
  font-size: 13px;
  line-height: 1.6;
  color: #475569;
  white-space: pre-line;
}
.cms-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.cms-confirm-actions button {
  height: 32px;
  padding: 0 14px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #fff;
  cursor: pointer;
}
.cms-confirm-actions button.primary {
  border-color: #1f6feb;
  background: #1f6feb;
  color: #fff;
}
</style>
