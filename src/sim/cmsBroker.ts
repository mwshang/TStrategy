import { invoke, isTauri } from "@tauri-apps/api/core";

export interface CmsBrokerConfig {
  enabled: boolean;
  autoTrade: boolean;
  buyEnabled: boolean;
  sellEnabled: boolean;
  simulateBeforeOrder: boolean;
  autoKeepAlive: boolean;
  keepAliveMinutes: number;
  autoDailyLogin: boolean;
  oneClickLogin: boolean;
  fundAccount: string;
  loginPhone: string;
  loginPassword: string;
  shGdzh: string;
  szGdzh: string;
  cookie: string;
  userAgent: string;
  baiduOcrApiKey: string;
  baiduOcrSecretKey: string;
}

export interface CmsProxyResponse {
  status: number;
  body: string;
  setCookies: string[];
}

export interface CmsOrderRequest {
  side: "buy" | "sell";
  securityId: string;
  price: string;
  quantity: string;
}

export interface CmsOrderResult {
  ok: boolean;
  entrustNo?: string;
  code?: string;
  message: string;
  updatedCookie?: string;
  refreshedCookieKeys?: string[];
}

export interface CmsLiveSummarySnapshot {
  totalAsset?: string;
  availableCash?: string;
  fundBalance?: string;
  withdrawableCash?: string;
  marketValue?: string;
  floatingProfit?: string;
  floatingProfitPercent?: string;
  dailyProfit?: string;
  dailyProfitPercent?: string;
  holdingsCount: number;
  fundAccount?: string;
  updatedAt: string;
}

export interface CmsAccountSummary {
  ok: boolean;
  availableCash?: string;
  totalAsset?: string;
  fundBalance?: string;
  withdrawableCash?: string;
  marketValue?: string;
  floatingProfit?: string;
  floatingProfitPercent?: string;
  dailyProfit?: string;
  dailyProfitPercent?: string;
  holdingsCount?: number;
  fundAccount?: string;
  shGdzh?: string;
  szGdzh?: string;
  raw?: unknown;
  message: string;
  updatedCookie?: string;
  refreshedCookieKeys?: string[];
}

export interface CmsDealsResult {
  ok: boolean;
  rows: Array<Record<string, unknown>>;
  message: string;
  updatedCookie?: string;
  refreshedCookieKeys?: string[];
}

export interface CmsCancelResult {
  ok: boolean;
  code?: string;
  message: string;
  updatedCookie?: string;
  refreshedCookieKeys?: string[];
}

export interface CmsSmsWebhookStatus {
  webhookUrl: string;
  latest: {
    code: string;
    filled: boolean;
    receivedAt: string;
    source: string;
  } | null;
}

export interface CmsConnectionStatus {
  enabled: boolean;
  connected: boolean;
  autoTrade?: boolean;
  brokerName: string;
  fundAccount: string;
  accountSummary?: CmsLiveSummarySnapshot;
}

export const CMS_STATUS_EVENT = "t-calculator:cms-status";

let latestCmsConnectionStatus: CmsConnectionStatus = {
  enabled: false,
  connected: false,
  autoTrade: false,
  brokerName: "招商证券",
  fundAccount: "",
};

export function getCmsConnectionStatus(): CmsConnectionStatus {
  return { ...latestCmsConnectionStatus };
}

export function publishCmsConnectionStatus(next: Partial<CmsConnectionStatus>): void {
  latestCmsConnectionStatus = {
    ...latestCmsConnectionStatus,
    ...next,
  };
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<CmsConnectionStatus>(CMS_STATUS_EVENT, {
        detail: { ...latestCmsConnectionStatus },
      }),
    );
  }
}

export function formatBrokerHeaderBadge(
  isDesktop: boolean,
  status: Pick<CmsConnectionStatus, "enabled" | "connected" | "brokerName" | "fundAccount">,
): string {
  const envLabel = isDesktop ? "本机账本" : "浏览器预览";
  if (!status.enabled) return `${envLabel} · 不连接券商账户`;
  const broker = status.brokerName || "招商证券";
  const tail = status.fundAccount.trim().length >= 4 ? `(${status.fundAccount.trim().slice(-4)})` : "";
  if (status.connected) return `${envLabel} · ${broker}${tail} 已连接券商账户`;
  return `${envLabel} · ${broker} 待连接`;
}

export interface CmsCaptchaOcrResult {
  rawText: string;
  answer: string;
}

export interface CmsCookieSnapshot {
  cookie: string;
  userAgent?: string;
  hasCmsToken: boolean;
  hasCms1: boolean;
  hasSso: boolean;
  hasPlaySession: boolean;
  cookieNames: string[];
}

const CMS_CONFIG_KEY = "t-calculator.broker.cms.v1";

export const CMS_LOGIN_URL = "https://t.cmschina.com/pch5/trade/ssologin/#/?t=jykstd";
export const CMS_TRADE_URL = "https://t.cmschina.com/pch5/trade/kstd/#/trade/ptjy/mm";
export const CMS_COMMONSTOCK_BASE =
  "https://t.cmschina.com/int_cmsweb_trd/web_common_trade/app-ba/commonstock";
export const CMS_CAPITAL_HOLDING_URL =
  "https://t.cmschina.com/int_cmsweb_trd/web_capital_holding/stock/zcyk/cc/gp_querycapitalandholding";
export const DEFAULT_CMS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export function defaultCmsBrokerConfig(): CmsBrokerConfig {
  return {
    enabled: false,
    autoTrade: false,
    buyEnabled: true,
    sellEnabled: true,
    simulateBeforeOrder: true,
    autoKeepAlive: true,
    keepAliveMinutes: 5,
    autoDailyLogin: false,
    oneClickLogin: false,
    fundAccount: "",
    loginPhone: "",
    loginPassword: "",
    shGdzh: "",
    szGdzh: "",
    cookie: "",
    userAgent: "",
    baiduOcrApiKey: "",
    baiduOcrSecretKey: "",
  };
}

export function loadCmsBrokerConfig(): CmsBrokerConfig {
  const base = defaultCmsBrokerConfig();
  try {
    const raw = localStorage.getItem(CMS_CONFIG_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<CmsBrokerConfig>;
    const minutes = Number(parsed.keepAliveMinutes);
    return {
      enabled: Boolean(parsed.enabled),
      autoTrade: Boolean(parsed.autoTrade),
      buyEnabled: parsed.buyEnabled !== false,
      sellEnabled: parsed.sellEnabled !== false,
      simulateBeforeOrder: parsed.simulateBeforeOrder !== false,
      autoKeepAlive: parsed.autoKeepAlive !== false,
      keepAliveMinutes:
        Number.isFinite(minutes) && minutes >= 1 && minutes <= 30 ? Math.round(minutes) : 5,
      autoDailyLogin: Boolean(parsed.autoDailyLogin),
      oneClickLogin: Boolean(parsed.oneClickLogin),
      fundAccount: typeof parsed.fundAccount === "string" ? parsed.fundAccount.trim() : "",
      loginPhone: typeof parsed.loginPhone === "string" ? parsed.loginPhone.trim() : "",
      loginPassword: typeof parsed.loginPassword === "string" ? parsed.loginPassword : "",
      shGdzh: typeof parsed.shGdzh === "string" ? parsed.shGdzh.trim() : "",
      szGdzh: typeof parsed.szGdzh === "string" ? parsed.szGdzh.trim() : "",
      cookie: typeof parsed.cookie === "string" ? parsed.cookie.trim() : "",
      userAgent: typeof parsed.userAgent === "string" ? parsed.userAgent.trim() : "",
      baiduOcrApiKey: typeof parsed.baiduOcrApiKey === "string" ? parsed.baiduOcrApiKey.trim() : "",
      baiduOcrSecretKey:
        typeof parsed.baiduOcrSecretKey === "string" ? parsed.baiduOcrSecretKey.trim() : "",
    };
  } catch {
    return base;
  }
}

export function saveCmsBrokerConfig(config: CmsBrokerConfig): void {
  try {
    localStorage.setItem(CMS_CONFIG_KEY, JSON.stringify(config));
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}

/** 从 Cookie 串中解析键值对。 */
export function parseCookieMap(cookieHeader: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) map[name] = value;
  }
  return map;
}

export function extractCmsToken(cookieHeader: string): string {
  const map = parseCookieMap(cookieHeader);
  return map["cms1"] || map["cms_token"] || "";
}

export function inspectCmsCookie(cookieHeader: string): CmsCookieSnapshot {
  const map = parseCookieMap(cookieHeader);
  return {
    cookie: cookieHeader,
    hasCmsToken: Boolean(map["cms_token"]),
    hasCms1: Boolean(map["cms1"]),
    hasSso: Boolean(map["sso"]),
    hasPlaySession: Boolean(map["PLAY_SESSION"]),
    cookieNames: Object.keys(map),
  };
}

function safeDoubleDecode(value: string): string {
  let out = value;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}

/** 提取响应 Set-Cookie 中变更的键名列表（去重）。 */
export function extractSetCookieNames(setCookies: string[]): string[] {
  const names = new Set<string>();
  for (const raw of setCookies) {
    const first = raw.split(";")[0] ?? "";
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    if (name) names.add(name);
  }
  return Array.from(names);
}

/** 从短信文本中安全提取 4~6 位数字验证码（避免误抓 11 位手机号或年份）。 */
export function extractSmsVerificationCode(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  if (/^\d{4,6}$/.test(text)) return text;
  const keywordMatch = text.match(/(?:验证码|校验码|动态码|动态密码|短信码)[^\d]{0,12}(\d{4,6})/);
  if (keywordMatch) return keywordMatch[1];
  const standalone = text.match(/(?<!\d)(\d{6})(?!\d)/) ?? text.match(/(?<!\d)(\d{4})(?!\d)/);
  return standalone ? standalone[1] : "";
}

/** 将响应头返回的 Set-Cookie 合并进当前 Cookie 串。 */
export function mergeCookieHeader(existing: string, setCookies: string[]): string {
  if (!setCookies.length) return existing;
  const map = parseCookieMap(existing);
  for (const raw of setCookies) {
    const first = raw.split(";")[0] ?? "";
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const value = first.slice(idx + 1).trim();
    if (name) map[name] = value;
  }
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/**
 * 将 sh600519 / sz000001 映射为招商新版参数：
 * - 上海：scdm = 1, tdxMarket = "1"
 * - 深圳：scdm = 2, tdxMarket = "0"
 */
export function resolveCmsMarket(
  securityId: string,
  config: Pick<CmsBrokerConfig, "shGdzh" | "szGdzh">,
): { zqdm: string; scdm: 1 | 2; tdxMarket: "1" | "0"; gdzh: string } {
  const normalized = securityId.trim().toLowerCase();
  const isSz = normalized.startsWith("sz");
  const isSh = normalized.startsWith("sh");
  const digits = normalized.replace(/^(sh|sz)/, "").slice(0, 6);
  if (!/^\d{6}$/.test(digits)) {
    throw new Error(`无效证券代码：${securityId}`);
  }
  const sz = isSz || (!isSh && /^(0|2|3|15|16|18)/.test(digits));
  const scdm: 1 | 2 = sz ? 2 : 1;
  const tdxMarket: "1" | "0" = sz ? "0" : "1";
  const gdzh = (sz ? config.szGdzh : config.shGdzh).trim();
  if (!gdzh) {
    throw new Error(sz ? "请先填写深圳股东账号（或先点“测试连接”自动拉取）" : "请先填写上海股东账号（或先点“测试连接”自动拉取）");
  }
  return { zqdm: digits, scdm, tdxMarket, gdzh };
}

export function resolveCmsUserAgent(customUa?: string): string {
  const trimmed = customUa?.trim();
  if (trimmed) return trimmed;
  if (typeof navigator !== "undefined" && navigator.userAgent && !/jsdom/i.test(navigator.userAgent)) {
    return navigator.userAgent;
  }
  return DEFAULT_CMS_UA;
}

/** 构造招商证券新版 t.cmschina.com 请求头（自动携带匹配的 sec-ch-ua 与 cms-sso 票据头）。 */
export function buildCmsXtradeHeaders(
  cookie: string,
  opts?: { fundAccount?: string; userAgent?: string; referer?: string; contentType?: string },
): Record<string, string> {
  const ua = resolveCmsUserAgent(opts?.userAgent);
  const chromeMatch = ua.match(/Chrome\/(\d+)/);
  const map = parseCookieMap(cookie);
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    "Content-Type": opts?.contentType ?? "application/json",
    Origin: "https://t.cmschina.com",
    Referer: opts?.referer ?? "https://t.cmschina.com/pch5/trade/kstd/",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "User-Agent": ua,
    Cookie: cookie,
  };
  if (chromeMatch) {
    const major = chromeMatch[1];
    headers["sec-ch-ua"] = `"Not/A)Brand";v="8", "Chromium";v="${major}", "Google Chrome";v="${major}"`;
    headers["sec-ch-ua-mobile"] = "?0";
    headers["sec-ch-ua-platform"] = '"Windows"';
  }
  const act = opts?.fundAccount?.trim() || (map["ya"] ? safeDoubleDecode(map["ya"]) : "");
  const cms1Token = map["cms1"] ? safeDoubleDecode(map["cms1"]) : "";
  if (act) headers["cms-sso-act"] = act;
  if (cms1Token) headers["cms-sso-token"] = cms1Token;
  return headers;
}

async function cmsHttpPost(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<CmsProxyResponse> {
  const request = { url, method: "POST", headers, body };
  if (isTauri()) {
    const result = await invoke<CmsProxyResponse>("cms_request", { request });
    if (result.setCookies.length) {
      await invoke("cms_sync_window_cookies", { setCookies: result.setCookies }).catch(() => {});
    }
    return result;
  }
  const response = await fetch("/api/broker/cms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(text || `实盘代理请求失败（HTTP ${response.status}）`);
  }
  return JSON.parse(text) as CmsProxyResponse;
}

export async function openCmsLoginWindow(autoFill?: {
  account?: string;
  password?: string;
  phone?: string;
}): Promise<{ message: string; autoFilled: string[] }> {
  if (isTauri()) {
    await invoke("cms_open_login_window");
    return { message: "已打开桌面端招商登录窗口", autoFilled: [] };
  }
  const res = await fetch("/api/broker/cms-browser/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(autoFill ?? {}),
  });
  if (res.ok) {
    const data = (await res.json()) as { browser?: string; autoFilled?: string[] };
    const filled = Array.isArray(data.autoFilled) ? data.autoFilled : [];
    const suffix = filled.length ? `，并已自动填充 ${filled.join("/")}` : "";
    return {
      message: `已拉起独立浏览器（${data.browser || "Chrome/Edge"}）打开招商登录页${suffix}`,
      autoFilled: filled,
    };
  }
  window.open(CMS_LOGIN_URL, "_blank");
  return { message: "已在新标签页打开招商新版登录页", autoFilled: [] };
}

export async function extractCmsWindowCookie(): Promise<CmsCookieSnapshot> {
  if (isTauri()) {
    const cookie = await invoke<string>("cms_extract_window_cookies");
    return inspectCmsCookie(cookie);
  }
  const res = await fetch("/api/broker/cms-browser/cookies", { method: "POST" });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || "读取独立浏览器 Cookie 失败，请先点击“打开招商登录页”并完成登录");
  }
  const data = JSON.parse(text) as CmsCookieSnapshot;
  return {
    ...inspectCmsCookie(data.cookie || ""),
    userAgent: data.userAgent,
  };
}

export async function keepAliveCmsLoginWindow(): Promise<CmsCookieSnapshot> {
  if (isTauri()) {
    const cookie = await invoke<string>("cms_keepalive_login_window");
    return inspectCmsCookie(cookie);
  }
  const res = await fetch("/api/broker/cms-browser/keepalive", { method: "POST" });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || "保活刷新 Cookie 失败，请确认招商专用浏览器仍在运行");
  }
  const data = JSON.parse(text) as CmsCookieSnapshot;
  return {
    ...inspectCmsCookie(data.cookie || ""),
    userAgent: data.userAgent,
  };
}

export async function fillCmsLoginCaptcha(code: string): Promise<boolean> {
  if (isTauri()) {
    await invoke("cms_fill_login_captcha", { code });
    return true;
  }
  const res = await fetch("/api/broker/cms-browser/fill-captcha", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { filled?: boolean };
  return Boolean(data.filled);
}

/**
 * 桌面版：让登录窗口截取验证码图片（经导航拦截回传 data URL）。
 * 页面或验证码图片未就绪时脚本会静默返回（避免改写 location.href 中止页面加载），此处按间隔重试。
 */
export async function captureCmsLoginCaptchaDesktop(
  opts: { attempts?: number; timeoutMs?: number; initialDelayMs?: number } = {},
): Promise<string> {
  const { listen } = await import("@tauri-apps/api/event");
  const attempts = opts.attempts ?? 8;
  const timeoutMs = opts.timeoutMs ?? 1500;
  const initialDelayMs = opts.initialDelayMs ?? 400;
  if (initialDelayMs > 0) {
    await sleep(initialDelayMs);
  }
  type CaptchaEvent = { status: string; dataUrl: string };
  for (let i = 0; i < attempts; i++) {
    const result = await new Promise<CaptchaEvent | null>((resolve) => {
      let unlisten: (() => void) | undefined;
      let settled = false;
      const finish = (value: CaptchaEvent | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unlisten?.();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      void listen<CaptchaEvent>("cms-login-captcha", (event) => finish(event.payload)).then((fn) => {
        unlisten = fn;
        if (settled) fn();
        else {
          invoke("cms_capture_login_captcha").catch(() => finish(null));
        }
      });
    });
    if (result?.status === "ok" && result.dataUrl) return result.dataUrl;
    if (result?.status === "tainted") throw new Error("登录页验证码图片受跨域限制，无法读取，请手动粘贴验证码截图");
  }
  throw new Error("未能读取登录页验证码图片，请确认登录页已显示验证码后重试");
}

/** 自动从招商登录页截取验证码 -> 本地/百度 OCR 识别计算 -> 自动填入网页输入框。 */
export async function autoSolveCmsLoginCaptcha(
  config: Pick<CmsBrokerConfig, "baiduOcrApiKey" | "baiduOcrSecretKey">,
): Promise<CmsCaptchaOcrResult & { filled: boolean }> {
  if (isTauri()) {
    const dataUrl = await captureCmsLoginCaptchaDesktop();
    const ocr = await recognizeCmsCaptcha(config, dataUrl.replace(/^data:image\/[a-z]+;base64,/i, ""));
    const filled = await fillCmsLoginCaptcha(ocr.answer).catch(() => false);
    return { ...ocr, filled };
  }
  const capRes = await fetch("/api/broker/cms-browser/capture-captcha", { method: "POST" });
  const capText = await capRes.text();
  if (!capRes.ok) {
    throw new Error(capText || "截取招商登录页图形验证码失败");
  }
  const { imageBase64 } = JSON.parse(capText) as { imageBase64: string };
  const ocr = await recognizeCmsCaptcha(config, imageBase64);
  const filled = await fillCmsLoginCaptcha(ocr.answer).catch(() => false);
  return { ...ocr, filled };
}

/** 自动填充招商登录页的牛卡号/交易密码/11位手机号，并可选点击“获取验证码”。 */
export async function fillCmsLoginForm(opts: {
  account?: string;
  password?: string;
  phone?: string;
  clickGetSms?: boolean;
}): Promise<{ filled: string[]; clickedSms: boolean }> {
  if (isTauri()) {
    const filled: string[] = [];
    if (opts.account?.trim()) filled.push("账号");
    if (opts.password) filled.push("密码");
    if (opts.phone?.trim()) filled.push("手机号");
    if (!opts.clickGetSms) {
      await invoke("cms_fill_login_form", {
        account: opts.account ?? "",
        password: opts.password ?? "",
        phone: opts.phone ?? "",
        clickSms: false,
      });
      return { filled, clickedSms: false };
    }
    const { listen } = await import("@tauri-apps/api/event");
    const action = await new Promise<{ clickedSms: boolean; smsButtonText: string } | null>((resolve) => {
      let unlisten: (() => void) | undefined;
      let settled = false;
      const finish = (value: { clickedSms: boolean; smsButtonText: string } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unlisten?.();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 3000);
      void listen<{ clickedSms: boolean; smsButtonText: string }>("cms-login-action", (event) =>
        finish(event.payload),
      ).then((fn) => {
        unlisten = fn;
        if (settled) fn();
        else {
          invoke("cms_fill_login_form", {
            account: opts.account ?? "",
            password: opts.password ?? "",
            phone: opts.phone ?? "",
            clickSms: true,
          }).catch(() => finish(null));
        }
      });
    });
    return { filled, clickedSms: Boolean(action?.clickedSms) };
  }
  const res = await fetch("/api/broker/cms-browser/fill-login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opts),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || "自动填充登录表单失败");
  return JSON.parse(text) as { filled: string[]; clickedSms: boolean };
}

/**
 * 登录页刚打开时页面可能还未渲染完成，桌面端按间隔重试填充；
 * 只在最后一次尝试时才点击“获取验证码”，避免重复触发短信。浏览器预览模式直接调用一次（已由 CDP 轮询填充）。
 */
export async function fillCmsLoginFormWhenReady(
  opts: { account?: string; password?: string; phone?: string; clickGetSms?: boolean },
  retry: { attempts?: number; intervalMs?: number } = {},
): Promise<{ filled: string[]; clickedSms: boolean }> {
  if (!isTauri()) {
    return fillCmsLoginForm(opts);
  }
  const attempts = retry.attempts ?? 6;
  const intervalMs = retry.intervalMs ?? 400;
  let last: { filled: string[]; clickedSms: boolean } = { filled: [], clickedSms: false };
  for (let i = 0; i < attempts; i++) {
    try {
      last = await fillCmsLoginForm({ ...opts, clickGetSms: false });
    } catch {
      /* 页面未就绪，继续重试 */
    }
    await sleep(intervalMs);
  }
  if (opts.clickGetSms) {
    last = await clickCmsGetSmsWhenReady(opts);
  }
  return last;
}

/** 图形验证码填好后立即点击“获取验证码”；未点到则短间隔重试，避免验证码过期。 */
export interface CmsLoginPageProbe {
  stillLogin: boolean;
  errorHint: string;
  pageText: string;
}

/** 桌面端：回读登录页是否仍停在登录表单，以及是否出现验证码/短信校验失败提示。 */
export async function probeCmsLoginPage(): Promise<CmsLoginPageProbe | null> {
  if (!isTauri()) return null;
  const { listen } = await import("@tauri-apps/api/event");
  return new Promise<CmsLoginPageProbe | null>((resolve) => {
    let unlisten: (() => void) | undefined;
    let settled = false;
    const finish = (value: CmsLoginPageProbe | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unlisten?.();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 2500);
    void listen<CmsLoginPageProbe>("cms-login-probe", (event) => finish(event.payload)).then((fn) => {
      unlisten = fn;
      if (settled) fn();
      else {
        invoke("cms_probe_login_page").catch(() => finish(null));
      }
    });
  });
}

export async function clickCmsGetSmsWhenReady(opts: {
  account?: string;
  password?: string;
  phone?: string;
}): Promise<{ filled: string[]; clickedSms: boolean }> {
  let last: { filled: string[]; clickedSms: boolean } = { filled: [], clickedSms: false };
  for (let i = 0; i < 4; i++) {
    try {
      last = await fillCmsLoginForm({ ...opts, clickGetSms: true });
      if (last.clickedSms) return last;
    } catch {
      /* 页面未就绪，继续重试点击获取验证码 */
    }
    await sleep(400);
  }
  return last;
}

export interface CmsMacSmsCode {
  rowid: number;
  code: string;
  receivedAt: number;
  text: string;
}

/** macOS 桌面端：读取本机“信息”数据库中 sinceUnixSec 之后收到的招商证券 6 位短信验证码。 */
export async function readMacosCmsSmsCode(sinceUnixSec: number): Promise<CmsMacSmsCode | null> {
  if (!isTauri()) return null;
  return invoke<CmsMacSmsCode | null>("cms_read_macos_sms_code", { sinceUnixSec });
}

export async function openMacosFdaSettings(): Promise<void> {
  if (!isTauri()) return;
  await invoke("cms_open_macos_fda_settings");
}

/** 桌面端：将实盘关键事件写入本地按天滚动日志文件（cms-live-YYYY-MM-DD.log），失败时静默忽略以免阻塞交易。 */
export function writeCmsFileLog(
  category: string,
  message: string,
  detail?: string,
  level: "INFO" | "WARN" | "ERROR" = "INFO",
): void {
  if (!isTauri()) return;
  void invoke("cms_append_log", {
    level,
    category,
    message,
    detail: detail ?? null,
  }).catch(() => {});
}

/** 桌面端：获取本地日志目录路径。 */
export async function getCmsLogDir(): Promise<string> {
  if (!isTauri()) return "";
  return invoke<string>("cms_get_log_dir");
}

/** 桌面端：在系统文件管理器（Finder / 资源管理器）中打开本地日志目录。 */
export async function openCmsLogDir(): Promise<string> {
  if (!isTauri()) return "";
  return invoke<string>("cms_open_log_dir");
}

/** 从短信文本或 4~6 位验证码中提取数字并自动填入招商登录页短信验证码输入框；桌面端可选自动点击登录。 */
export async function fillCmsSmsCode(
  text: string,
  options: { autoSubmit?: boolean } = {},
): Promise<{ code: string; filled: boolean }> {
  if (isTauri()) {
    const code = extractSmsVerificationCode(text);
    if (!code) {
      throw new Error("未能从内容中提取出 4~6 位数字短信验证码");
    }
    await invoke("cms_fill_login_sms", { code, autoSubmit: Boolean(options.autoSubmit) });
    return { code, filled: true };
  }
  const res = await fetch("/api/broker/cms-browser/fill-sms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(body || "自动填入短信验证码失败");
  return JSON.parse(body) as { code: string; filled: boolean };
}

/** 查询本机短信转发 Webhook 地址与最新收到的短信验证码状态。 */
export async function fetchCmsSmsWebhookStatus(): Promise<CmsSmsWebhookStatus | null> {
  if (isTauri()) return null;
  try {
    const res = await fetch("/api/broker/cms-sms", { method: "GET" });
    if (!res.ok) return null;
    return (await res.json()) as CmsSmsWebhookStatus;
  } catch {
    return null;
  }
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isCmsOk(json: Record<string, unknown> | null): boolean {
  if (!json) return false;
  if (json.success === true) return true;
  const code = json.code != null ? String(json.code) : "";
  return code === "0" || code === "000000";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function humanDelayMs(): number {
  return 200 + Math.floor(Math.random() * 150);
}

/** 自动拉取招商证券沪深股东账号列表（commonstock/getStockAccounts）。 */
export async function cmsQueryStockAccounts(
  config: Pick<CmsBrokerConfig, "cookie" | "fundAccount" | "userAgent">,
): Promise<{ shGdzh?: string; szGdzh?: string; updatedCookie: string }> {
  const cookie = config.cookie.trim();
  const res = await cmsHttpPost(
    `${CMS_COMMONSTOCK_BASE}/getStockAccounts`,
    buildCmsXtradeHeaders(cookie, {
      fundAccount: config.fundAccount,
      userAgent: config.userAgent,
      contentType: "application/json",
    }),
    JSON.stringify({ source: "INT_CORP_SECU", clientInfo: "NPCTRADE" }),
  );
  const updatedCookie = mergeCookieHeader(cookie, res.setCookies);
  const json = safeJson(res.body);
  if (res.status !== 200 || !isCmsOk(json) || !Array.isArray(json?.content)) {
    return { updatedCookie };
  }
  let shGdzh: string | undefined;
  let szGdzh: string | undefined;
  for (const item of json.content as Array<Record<string, unknown>>) {
    const ex = String(item.exchangeType ?? item.scdm ?? "");
    const acct = String(item.stockAccount ?? "").trim();
    if (!acct) continue;
    if (ex === "1" && !shGdzh) shGdzh = acct;
    if (ex === "2" && !szGdzh) szGdzh = acct;
  }
  return { shGdzh, szGdzh, updatedCookie };
}

/** 查询招商证券新版资金与持仓（t.cmschina.com gp_querycapitalandholding），并自动补全资金号/股东号。 */
export async function cmsQueryCapitalAndHolding(
  config: CmsBrokerConfig,
): Promise<CmsAccountSummary> {
  const cookie = config.cookie.trim();
  if (!cookie) return { ok: false, message: "请先登录并点击“读取登录 Cookie”" };
  const res = await cmsHttpPost(
    CMS_CAPITAL_HOLDING_URL,
    buildCmsXtradeHeaders(cookie, {
      fundAccount: config.fundAccount,
      userAgent: config.userAgent,
      contentType: "application/x-www-form-urlencoded",
    }),
    "",
  );
  const refreshedKeys = new Set<string>(extractSetCookieNames(res.setCookies));
  let updatedCookie = mergeCookieHeader(cookie, res.setCookies);
  if (res.status !== 200) {
    return {
      ok: false,
      message: `查询失败（HTTP ${res.status}）`,
      updatedCookie,
      refreshedCookieKeys: Array.from(refreshedKeys),
    };
  }
  const json = safeJson(res.body);
  if (!isCmsOk(json)) {
    const rawMsg = String(json?.message || json?.content || "Cookie 已失效或未登录");
    const snap = inspectCmsCookie(cookie);
    const missingTicket =
      /票据|cookie|登录/i.test(rawMsg) && !snap.hasCms1 && !snap.hasSso
        ? "（当前 Cookie 缺少 cms1/sso 票据，请点击“打开招商登录页”登录后再点“读取登录 Cookie”）"
        : "";
    return {
      ok: false,
      message: `${rawMsg}${missingTicket}`,
      updatedCookie,
      refreshedCookieKeys: Array.from(refreshedKeys),
      raw: json,
    };
  }
  const content = (json?.content ?? {}) as Record<string, unknown>;
  const zj = Array.isArray(content.zjlist)
    ? ((content.zjlist[0] ?? {}) as Record<string, unknown>)
    : ((content.zjlist ?? content) as Record<string, unknown>);
  const holdings = (
    Array.isArray(content.holding)
      ? content.holding
      : Array.isArray(content.gflist)
        ? content.gflist
        : []
  ) as Array<Record<string, unknown>>;

  const parseDecimal = (val: unknown): string | undefined => {
    if (val == null) return undefined;
    const cleaned = String(val).trim().replace(/,/g, "");
    if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
    return cleaned;
  };
  const pickDecimal = (obj: Record<string, unknown>, keys: string[]): string | undefined => {
    for (const k of keys) {
      const parsed = parseDecimal(obj[k]);
      if (parsed !== undefined) return parsed;
    }
    return undefined;
  };
  const sumHoldings = (keys: string[]): string | undefined => {
    if (!holdings.length) return "0.00";
    let sum = 0;
    let found = false;
    for (const row of holdings) {
      const parsed = pickDecimal(row, keys);
      if (parsed !== undefined) {
        sum += Number(parsed);
        found = true;
      }
    }
    return found ? sum.toFixed(2) : undefined;
  };

  const availableCash = pickDecimal(zj, ["ky", "kyzj", "enableBalance"]);
  const totalAsset = pickDecimal(zj, ["zc", "zzc", "assetBalance"]);
  const fundBalance = pickDecimal(zj, ["ye", "zjye", "currentBalance"]) ?? availableCash;
  const withdrawableCash = pickDecimal(zj, ["kq", "kqzj", "fetchBalance"]);
  const marketValue =
    pickDecimal(zj, ["sz", "zsz", "zqsz", "marketValue"]) ?? sumHoldings(["sz", "zxsz", "marketValue"]);
  const floatingProfit =
    pickDecimal(zj, ["fdyk", "yk", "zyke", "zsy", "profit"]) ?? sumHoldings(["fdyk", "yk", "profit"]);
  const dailyProfit =
    pickDecimal(zj, ["drckyk", "jryk", "dryk", "drsy", "dayProfit"]) ??
    sumHoldings(["jryk", "dryk", "drckyk"]);

  let floatingProfitPercent: string | undefined;
  if (marketValue !== undefined && floatingProfit !== undefined) {
    const cost = Number(marketValue) - Number(floatingProfit);
    if (Number.isFinite(cost) && cost > 0) {
      floatingProfitPercent = ((Number(floatingProfit) / cost) * 100).toFixed(2);
    }
  }
  let dailyProfitPercent: string | undefined;
  if (dailyProfit !== undefined && totalAsset !== undefined) {
    const prevAsset = Number(totalAsset) - Number(dailyProfit);
    if (Number.isFinite(prevAsset) && prevAsset > 0) {
      dailyProfitPercent = ((Number(dailyProfit) / prevAsset) * 100).toFixed(2);
    }
  }

  const fundAccount = content.khh != null ? String(content.khh).trim() : undefined;

  let shGdzh: string | undefined;
  let szGdzh: string | undefined;
  if (!config.shGdzh.trim() || !config.szGdzh.trim()) {
    try {
      const accts = await cmsQueryStockAccounts({
        cookie: updatedCookie,
        fundAccount: fundAccount || config.fundAccount,
        userAgent: config.userAgent,
      });
      updatedCookie = accts.updatedCookie;
      shGdzh = accts.shGdzh;
      szGdzh = accts.szGdzh;
    } catch {
      /* 股东号自动拉取失败不阻断资金持仓结果。 */
    }
  }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const accountSummary: CmsLiveSummarySnapshot = {
    totalAsset,
    availableCash,
    fundBalance,
    withdrawableCash,
    marketValue,
    floatingProfit,
    floatingProfitPercent,
    dailyProfit,
    dailyProfitPercent,
    holdingsCount: holdings.length,
    fundAccount: fundAccount || config.fundAccount.trim() || undefined,
    updatedAt: `${hh}:${mm}:${ss}`,
  };
  publishCmsConnectionStatus({ accountSummary });

  return {
    ok: true,
    availableCash,
    totalAsset,
    fundBalance,
    withdrawableCash,
    marketValue,
    floatingProfit,
    floatingProfitPercent,
    dailyProfit,
    dailyProfitPercent,
    holdingsCount: holdings.length,
    fundAccount,
    shGdzh,
    szGdzh,
    raw: content,
    message: `连接成功 · 可用资金 ${availableCash ?? "—"} · 总资产 ${totalAsset ?? "—"} · 持仓 ${holdings.length} 只`,
    updatedCookie,
    refreshedCookieKeys: Array.from(refreshedKeys),
  };
}

/** 查询招商证券今日成交（t.cmschina.com query-today-deal）。 */
export async function cmsQueryTodayDeals(config: CmsBrokerConfig): Promise<CmsDealsResult> {
  const cookie = config.cookie.trim();
  const fundAccount = config.fundAccount.trim();
  if (!cookie) return { ok: false, rows: [], message: "请先读取招商证券 Cookie" };
  if (!fundAccount) return { ok: false, rows: [], message: "请先填写资金账号（可点“测试连接”自动获取）" };
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const headers = buildCmsXtradeHeaders(cookie, {
    fundAccount,
    userAgent: config.userAgent,
    referer: "https://t.cmschina.com/pch5/trade/kstd/",
    contentType: "application/json",
  });
  const payload = JSON.stringify({
    requestNum: 400,
    beginDate: ymd,
    endDate: ymd,
    marketGroupType: "1",
    bussType: "A",
    fundAccount,
    positionString: "",
  });
  const res = await cmsHttpPost(
    "https://t.cmschina.com/app-ba/trade-query/query-today-deal",
    headers,
    payload,
  );
  const refreshedCookieKeys = extractSetCookieNames(res.setCookies);
  const updatedCookie = mergeCookieHeader(cookie, res.setCookies);
  if (res.status !== 200) {
    return {
      ok: false,
      rows: [],
      message: `查询今日成交失败（HTTP ${res.status}）`,
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const json = safeJson(res.body);
  if (!isCmsOk(json)) {
    return {
      ok: false,
      rows: [],
      message: String(json?.message || "今日成交查询失败，请检查 Cookie 与资金账号"),
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const content = (json?.content ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(content.rows) ? (content.rows as Array<Record<string, unknown>>) : [];
  return {
    ok: true,
    rows,
    message: `今日成交 ${rows.length} 笔`,
    updatedCookie,
    refreshedCookieKeys,
  };
}

/** 查询招商证券今日委托（t.cmschina.com query-today-entrust）。 */
export async function cmsQueryTodayEntrusts(config: CmsBrokerConfig): Promise<CmsDealsResult> {
  const cookie = config.cookie.trim();
  const fundAccount = config.fundAccount.trim();
  if (!cookie) return { ok: false, rows: [], message: "请先读取招商证券 Cookie" };
  if (!fundAccount) return { ok: false, rows: [], message: "请先填写资金账号（可先查资金持仓自动获取）" };
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const headers = buildCmsXtradeHeaders(cookie, {
    fundAccount,
    userAgent: config.userAgent,
    referer: "https://t.cmschina.com/pch5/trade/kstd/",
    contentType: "application/json",
  });
  const payload = JSON.stringify({
    requestNum: 400,
    beginDate: ymd,
    endDate: ymd,
    marketGroupType: "1",
    bussType: "A",
    fundAccount,
    positionString: "",
  });
  const res = await cmsHttpPost(
    "https://t.cmschina.com/app-ba/trade-query/query-today-entrust",
    headers,
    payload,
  );
  const refreshedCookieKeys = extractSetCookieNames(res.setCookies);
  const updatedCookie = mergeCookieHeader(cookie, res.setCookies);
  if (res.status !== 200) {
    return {
      ok: false,
      rows: [],
      message: `查询今日委托失败（HTTP ${res.status}）`,
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const json = safeJson(res.body);
  if (!isCmsOk(json)) {
    return {
      ok: false,
      rows: [],
      message: String(json?.message || "今日委托查询失败，请检查 Cookie 与资金账号"),
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const content = (json?.content ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(content.rows) ? (content.rows as Array<Record<string, unknown>>) : [];
  return {
    ok: true,
    rows,
    message: `今日委托 ${rows.length} 笔`,
    updatedCookie,
    refreshedCookieKeys,
  };
}

/** 查询招商证券当日可撤委托（t.cmschina.com gp_queryapplyforcancel）。 */
export async function cmsQueryCancelableOrders(config: CmsBrokerConfig): Promise<CmsDealsResult> {
  const cookie = config.cookie.trim();
  if (!cookie) return { ok: false, rows: [], message: "请先读取招商证券 Cookie" };
  const res = await cmsHttpPost(
    "https://t.cmschina.com/stock/common/stock/gp_queryapplyforcancel",
    buildCmsXtradeHeaders(cookie, {
      fundAccount: config.fundAccount,
      userAgent: config.userAgent,
      contentType: "application/x-www-form-urlencoded",
    }),
    "",
  );
  const refreshedCookieKeys = extractSetCookieNames(res.setCookies);
  const updatedCookie = mergeCookieHeader(cookie, res.setCookies);
  if (res.status !== 200) {
    return {
      ok: false,
      rows: [],
      message: `查询可撤委托失败（HTTP ${res.status}）`,
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const json = safeJson(res.body);
  if (!isCmsOk(json)) {
    return {
      ok: false,
      rows: [],
      message: String(json?.message || "查询可撤委托失败"),
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const content = json?.content;
  const rows = Array.isArray(content)
    ? (content as Array<Record<string, unknown>>)
    : Array.isArray((content as Record<string, unknown> | undefined)?.rows)
      ? (((content as Record<string, unknown>).rows) as Array<Record<string, unknown>>)
      : [];
  return {
    ok: true,
    rows,
    message: `可撤委托 ${rows.length} 笔`,
    updatedCookie,
    refreshedCookieKeys,
  };
}

/** 招商证券撤单（t.cmschina.com gp_cancel），撤单前自动补齐/刷新 cms_token 与精确 scdm。 */
export async function cmsCancelOrder(
  config: CmsBrokerConfig,
  params: { scdm: string | number; hth: string },
): Promise<CmsCancelResult> {
  if (!config.enabled) return { ok: false, message: "招商实盘连接未启用" };
  let cookie = config.cookie.trim();
  if (!cookie) return { ok: false, message: "缺少招商证券 Cookie，无法撤单" };
  const hth = params.hth.trim();
  let scdm = String(params.scdm ?? "").trim();
  if (!hth) return { ok: false, message: "请填写要撤销的合同号（hth）" };

  const refreshed = new Set<string>();
  const refreshCancelSession = async () => {
    const pre = await cmsHttpPost(
      "https://t.cmschina.com/stock/common/stock/gp_queryapplyforcancel",
      buildCmsXtradeHeaders(cookie, {
        fundAccount: config.fundAccount,
        userAgent: config.userAgent,
        contentType: "application/x-www-form-urlencoded",
      }),
      "",
    );
    extractSetCookieNames(pre.setCookies).forEach((k) => refreshed.add(k));
    cookie = mergeCookieHeader(cookie, pre.setCookies);
    const preJson = safeJson(pre.body);
    const rows = Array.isArray(preJson?.content)
      ? (preJson.content as Array<Record<string, unknown>>)
      : [];
    const matched = rows.find((r) => String(r.hth ?? r.entrustNo ?? "").trim() === hth);
    if (matched?.scdm != null && String(matched.scdm).trim()) {
      scdm = String(matched.scdm).trim();
    }
  };

  // 若尚无 cms_token 或未提供 scdm，先查询一次可撤委托换取最新 cms_token 与真实 scdm
  if (!parseCookieMap(cookie)["cms_token"] || !scdm) {
    try {
      await refreshCancelSession();
    } catch {
      /* 继续尝试撤单。 */
    }
  }
  if (!scdm) return { ok: false, message: "请选择市场代码（沪A=1 / 深A=2）" };

  const sendCancel = async () => {
    const jytoken = parseCookieMap(cookie)["cms_token"] || "";
    const body = JSON.stringify({ scdm, hth, jytoken });
    const res = await cmsHttpPost(
      "https://t.cmschina.com/stock/common/stock/gp_cancel",
      buildCmsXtradeHeaders(cookie, {
        fundAccount: config.fundAccount,
        userAgent: config.userAgent,
        contentType: "application/json",
      }),
      body,
    );
    extractSetCookieNames(res.setCookies).forEach((k) => refreshed.add(k));
    cookie = mergeCookieHeader(cookie, res.setCookies);
    return res;
  };

  let res = await sendCancel();
  let json = res.status === 200 ? safeJson(res.body) : null;
  // 若首次撤单因 jytoken 过期（如 c00036）失败，自动刷新一次可撤委托拿到新 cms_token 后重试
  if (res.status === 200 && !isCmsOk(json)) {
    const codeStr = json?.code != null ? String(json.code) : "";
    const msgStr = String(json?.message || "");
    if (codeStr === "c00036" || /token|令牌|失效|过期/i.test(msgStr)) {
      try {
        await refreshCancelSession();
        res = await sendCancel();
        json = res.status === 200 ? safeJson(res.body) : null;
      } catch {
        /* 保留原错误。 */
      }
    }
  }

  const refreshedCookieKeys = Array.from(refreshed);
  if (res.status !== 200) {
    return {
      ok: false,
      message: `撤单请求失败（HTTP ${res.status}）`,
      updatedCookie: cookie,
      refreshedCookieKeys,
    };
  }
  if (isCmsOk(json)) {
    return {
      ok: true,
      message: `撤单已提交 · 合同号 ${hth}（市场 ${scdm}）`,
      updatedCookie: cookie,
      refreshedCookieKeys,
    };
  }
  const errCode = json?.code != null ? String(json.code) : "";
  const errMsg = String(json?.message || json?.content || "撤单失败");
  return {
    ok: false,
    code: errCode || undefined,
    message: errCode ? `[${errCode}] ${errMsg}` : errMsg,
    updatedCookie: cookie,
    refreshedCookieKeys,
  };
}

/**
 * 新版下单前拟人前置请求链路（getStockInfo -> getMaxWtNew），
 * 校验标的并获取服务端精确 tdxMarket，同时串行合并 Set-Cookie。
 */
export async function simulateCmsBeforeOrder(
  config: Pick<CmsBrokerConfig, "fundAccount" | "userAgent">,
  params: {
    cookie: string;
    zqdm: string;
    scdm: 1 | 2;
    tdxMarket: "1" | "0";
    gdzh: string;
    wtjg: string;
    side: "buy" | "sell";
  },
  delayFn: (ms: number) => Promise<void> = sleep,
): Promise<{ cookie: string; tdxMarket: string; refreshedCookieKeys: string[] }> {
  let cookie = params.cookie;
  let tdxMarket: string = params.tdxMarket;
  const refreshed = new Set<string>();
  const headerOpts = {
    fundAccount: config.fundAccount,
    userAgent: config.userAgent,
    contentType: "application/json",
  };

  const step1 = await cmsHttpPost(
    `${CMS_COMMONSTOCK_BASE}/getStockInfo`,
    buildCmsXtradeHeaders(cookie, headerOpts),
    JSON.stringify({
      market: String(params.scdm),
      stockCode: params.zqdm,
      mmlb: params.side === "buy" ? "1" : "2",
      source: "INT_CORP_SECU",
      clientInfo: "NPCTRADE",
    }),
  );
  extractSetCookieNames(step1.setCookies).forEach((k) => refreshed.add(k));
  cookie = mergeCookieHeader(cookie, step1.setCookies);
  const infoJson = safeJson(step1.body);
  if (Array.isArray(infoJson?.content) && infoJson.content[0]) {
    const first = infoJson.content[0] as Record<string, unknown>;
    if (first.tdxMarket != null && String(first.tdxMarket) !== "") {
      tdxMarket = String(first.tdxMarket);
    }
  }
  await delayFn(humanDelayMs());

  const step2 = await cmsHttpPost(
    `${CMS_COMMONSTOCK_BASE}/getMaxWtNew`,
    buildCmsXtradeHeaders(cookie, headerOpts),
    JSON.stringify({
      tdxMarket,
      stockCode: params.zqdm,
      stockAccount: params.gdzh,
      mmbz: params.side === "buy" ? "0" : "1",
      entrustPrice: params.wtjg,
      wtlb: "0",
      checkRiskFlag: "1",
      source: "INT_CORP_SECU",
      clientInfo: "NPCTRADE",
    }),
  );
  extractSetCookieNames(step2.setCookies).forEach((k) => refreshed.add(k));
  cookie = mergeCookieHeader(cookie, step2.setCookies);
  await delayFn(humanDelayMs());

  return { cookie, tdxMarket, refreshedCookieKeys: Array.from(refreshed) };
}

/** 通过招商证券新版网页接口提交限价买入/卖出委托（commonstock/orderForWeb）。 */
export async function cmsPlaceOrder(
  config: CmsBrokerConfig,
  order: CmsOrderRequest,
  delayFn: (ms: number) => Promise<void> = sleep,
): Promise<CmsOrderResult> {
  if (!config.enabled) return { ok: false, message: "招商实盘连接未启用" };
  if (order.side === "buy" && !config.buyEnabled) {
    return { ok: false, message: "实盘买入开关未开启" };
  }
  if (order.side === "sell" && !config.sellEnabled) {
    return { ok: false, message: "实盘卖出开关未开启" };
  }
  let cookie = config.cookie.trim();
  if (!cookie) return { ok: false, message: "缺少招商证券 Cookie，无法下单" };
  const snap = inspectCmsCookie(cookie);
  if (!snap.hasCms1 && !snap.hasSso && !snap.hasCmsToken) {
    return { ok: false, message: "Cookie 中缺少 cms1/sso 票据，请重新登录后读取 Cookie" };
  }

  const { zqdm, scdm, tdxMarket: defaultTdxMarket, gdzh } = resolveCmsMarket(
    order.securityId,
    config,
  );
  const priceNum = Number(order.price);
  const qtyNum = Math.round(Number(order.quantity));
  if (!Number.isFinite(priceNum) || priceNum <= 0) {
    return { ok: false, message: `委托价格无效：${order.price}` };
  }
  if (!Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum % 100 !== 0) {
    return { ok: false, message: `委托数量须为 100 的正整数倍：${order.quantity}` };
  }
  const wtjg = priceNum.toFixed(2);
  let tdxMarket: string = defaultTdxMarket;
  const refreshedKeys = new Set<string>();

  if (config.simulateBeforeOrder !== false) {
    try {
      const pre = await simulateCmsBeforeOrder(
        config,
        { cookie, zqdm, scdm, tdxMarket: defaultTdxMarket, gdzh, wtjg, side: order.side },
        delayFn,
      );
      cookie = pre.cookie;
      tdxMarket = pre.tdxMarket;
      pre.refreshedCookieKeys.forEach((k) => refreshedKeys.add(k));
    } catch {
      /* 前置校验失败不阻断，继续以最新 Cookie 尝试正式委托。 */
    }
  }

  const payload = JSON.stringify({
    mmbz: order.side === "buy" ? "0" : "1",
    wtlb: "0",
    tdxMarket,
    entrustAmount: String(qtyNum),
    entrustPrice: wtjg,
    stockAccount: gdzh,
    stockCode: zqdm,
    contractId: "",
    source: "INT_CORP_SECU",
    clientInfo: "NPCTRADE",
  });
  const res = await cmsHttpPost(
    `${CMS_COMMONSTOCK_BASE}/orderForWeb`,
    buildCmsXtradeHeaders(cookie, {
      fundAccount: config.fundAccount,
      userAgent: config.userAgent,
      contentType: "application/json",
    }),
    payload,
  );
  extractSetCookieNames(res.setCookies).forEach((k) => refreshedKeys.add(k));
  const updatedCookie = mergeCookieHeader(cookie, res.setCookies);
  const refreshedCookieKeys = Array.from(refreshedKeys);
  if (res.status !== 200) {
    return {
      ok: false,
      message: `实盘委托失败（HTTP ${res.status}）`,
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const json = safeJson(res.body);
  const content = (json?.content ?? {}) as Record<string, unknown>;
  const entrustNo =
    content.entrustNo != null
      ? String(content.entrustNo)
      : content.hth != null
        ? String(content.hth)
        : undefined;
  if (isCmsOk(json) && entrustNo) {
    return {
      ok: true,
      entrustNo,
      message: `委托成功 · ${order.side === "buy" ? "买入" : "卖出"} ${zqdm} ${qtyNum}股 @ ${wtjg} · 合同号 ${entrustNo}`,
      updatedCookie,
      refreshedCookieKeys,
    };
  }
  const code = json?.code != null ? String(json.code) : undefined;
  const rawMsg = String(json?.message || "实盘委托被拒绝");
  const hint =
    code === "c00036"
      ? "（会话票据已过期，请重新刷新 Cookie）"
      : code === "c00037"
        ? "（当前账号无该板块交易权限）"
        : "";
  return {
    ok: false,
    code,
    message: `${rawMsg}${hint}`,
    updatedCookie,
    refreshedCookieKeys,
  };
}

/**
 * 解析招商证券图形验证码 OCR 文本：
 * - 兼容加减乘除算术题（如 "6 + 3 = ?"、"9-4"、"3×5"、"8÷2"）；
 * - 若 OCR 漏识别运算符仅给出两个数字，按 stocktrade 约定默认相加；
 * - 若非算术题则清理空白与等号后原样返回。
 */
export function solveCaptchaMath(rawText: string): string {
  // 截取等号左侧算式，避免等号右侧的 "?" 被 OCR 误认成 "7" 等数字
  const leftSide = rawText.split(/[=＝]/)[0] ?? rawText;
  const normalized = leftSide
    .replace(/[？?]/g, " ")
    .replace(/[＋]/g, "+")
    .replace(/[－—–]/g, "-")
    .replace(/[×xX＊]/g, "*")
    .replace(/[÷／]/g, "/");
  const expr = normalized.match(/(\d+)\s*([+\-*/])\s*(\d+)/);
  if (expr) {
    const a = Number(expr[1]);
    const op = expr[2];
    const b = Number(expr[3]);
    if (op === "+") return String(a + b);
    if (op === "-") return String(a - b);
    if (op === "*") return String(a * b);
    if (op === "/" && b !== 0) return String(Math.round(a / b));
  }
  const nums = normalized.match(/\d+/g);
  if (nums && nums.length >= 2) {
    return String(Number(nums[0]) + Number(nums[1]));
  }
  return normalized.replace(/\s+/g, "");
}

/**
 * 识别图形验证码并自动计算结果：
 * - 无需任何 API Key：默认直接使用本机免费离线 OCR（tesseract.js）；
 * - 若用户主动填写了百度 OCR Key，则优先走百度高精度 OCR，失败时自动回退本地离线 OCR。
 */
export async function recognizeCmsCaptcha(
  config: Pick<CmsBrokerConfig, "baiduOcrApiKey" | "baiduOcrSecretKey">,
  imageBase64: string,
): Promise<CmsCaptchaOcrResult> {
  if (!imageBase64.trim()) {
    throw new Error("请先粘贴或截取图形验证码图片");
  }
  const apiKey = config.baiduOcrApiKey.trim();
  const secretKey = config.baiduOcrSecretKey.trim();
  let rawText = "";

  if (apiKey && secretKey) {
    try {
      if (isTauri()) {
        const res = await invoke<{ words: string[]; rawText: string }>("cms_ocr_baidu", {
          request: { apiKey, secretKey, imageBase64 },
        });
        rawText = res.rawText;
      } else {
        const response = await fetch("/api/broker/baidu-ocr", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiKey, secretKey, imageBase64 }),
        });
        if (response.ok) {
          const json = (await response.json()) as { rawText?: string };
          rawText = json.rawText ?? "";
        }
      }
    } catch {
      /* 百度 OCR 失败时回退本机免费离线 OCR。 */
    }
  }

  if (!rawText && isTauri()) {
    // 桌面端：应用内置 ONNX 模型（public/captcha-ocr），无需 Python，也无需百度 Key
    const { recognizeCaptchaOnDevice } = await import("./captchaOnnxOcr");
    rawText = await recognizeCaptchaOnDevice(imageBase64);
  }

  if (!rawText) {
    if (isTauri()) {
      throw new Error("本机离线识别未得到结果，请重试或手动输入验证码");
    }
    const localRes = await fetch("/api/broker/local-ocr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageBase64 }),
    });
    const text = await localRes.text();
    if (!localRes.ok) {
      throw new Error(text || `本地离线 OCR 识别失败（HTTP ${localRes.status}）`);
    }
    const json = JSON.parse(text) as { rawText?: string };
    rawText = json.rawText ?? "";
  }

  const answer = solveCaptchaMath(rawText);
  writeCmsFileLog("OCR", `验证码识别完成`, `raw=${rawText} answer=${answer}`);
  if (!answer) {
    throw new Error(`OCR 未识别出有效验证码（原始文本：${rawText || "空"}）`);
  }
  return { rawText, answer };
}
