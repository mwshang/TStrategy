import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CDP_PORT = 9225;
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;
const CMS_LOGIN_URL = "https://t.cmschina.com/pch5/trade/ssologin/#/?t=jykstd";
const PROFILE_DIR = path.join(os.tmpdir(), "t-calculator-cms-chrome-profile");

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly?: boolean;
  secure?: boolean;
}

function findBrowserExecutable(): string | null {
  const localAppData = process.env.LOCALAPPDATA ?? "";
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(localAppData, "Google\\Chrome\\Application\\chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    path.join(localAppData, "Microsoft\\Edge\\Application\\msedge.exe"),
  ];
  for (const exe of candidates) {
    if (exe && fs.existsSync(exe)) return exe;
  }
  return null;
}

async function listCdpTargets(): Promise<CdpTarget[]> {
  try {
    const res = await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return [];
    const data = (await res.json()) as CdpTarget[];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function getBrowserUserAgent(): Promise<string> {
  try {
    const res = await fetch(`${CDP_BASE}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return "";
    const data = (await res.json()) as { "User-Agent"?: string };
    return String(data["User-Agent"] ?? "").replace(/HeadlessChrome/g, "Chrome");
  } catch {
    return "";
  }
}

async function cdpCall<T = Record<string, unknown>>(
  wsUrl: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error(`CDP 调用超时：${method}`));
    }, 10000);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: T;
          error?: { message?: string };
        };
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.close();
        if (msg.error) reject(new Error(msg.error.message || `CDP 错误：${method}`));
        else resolve((msg.result ?? {}) as T);
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("无法连接本机 Chrome/Edge 调试端口"));
    });
  });
}

function pickCmsTarget(targets: CdpTarget[]): CdpTarget | null {
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  return (
    pages.find((t) => /newone\.com\.cn|cmschina\.com/i.test(t.url)) ??
    pages[0] ??
    null
  );
}

/** 启动独立、无自动化特征的真实 Chrome / Edge 打开招商证券登录页，并自动等待填充账号与手机号。 */
export async function openCmsCdpBrowser(autoFill?: {
  account?: string;
  password?: string;
  phone?: string;
}): Promise<{
  launched: boolean;
  browser: string;
  url: string;
  autoFilled: string[];
}> {
  const existing = await listCdpTargets();
  const cmsTab = existing.find((t) => t.type === "page" && /cmschina\.com|newone\.com\.cn/i.test(t.url));
  let launched = false;
  let browser = "已运行的招商专用浏览器";
  let url = CMS_LOGIN_URL;

  if (cmsTab) {
    await fetch(`${CDP_BASE}/json/activate/${cmsTab.id}`, {
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
    url = cmsTab.url;
  } else if (existing.length > 0) {
    await fetch(`${CDP_BASE}/json/new?${encodeURIComponent(CMS_LOGIN_URL)}`, {
      method: "PUT",
      signal: AbortSignal.timeout(2000),
    }).catch(async () => {
      const target = pickCmsTarget(existing);
      if (target?.webSocketDebuggerUrl) {
        await cdpCall(target.webSocketDebuggerUrl, "Page.navigate", { url: CMS_LOGIN_URL });
      }
    });
  } else {
    const exe = findBrowserExecutable();
    if (!exe) {
      throw new Error("未找到本机 Chrome 或 Edge 浏览器，请手动在浏览器打开招商证券登录页");
    }
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    const child = spawn(
      exe,
      [
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${PROFILE_DIR}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        CMS_LOGIN_URL,
      ],
      { detached: true, stdio: "ignore" },
    );
    child.unref();

    let ready = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const targets = await listCdpTargets();
      if (targets.length > 0) {
        ready = true;
        break;
      }
    }
    if (!ready) {
      throw new Error("已尝试启动浏览器，但未检测到调试端口响应（请关闭残留招商专用窗口后重试）");
    }
    launched = true;
    browser = path.basename(exe);
  }

  // 自动等待登录页表单渲染完成后填充账号/手机号/密码（无需手动点按钮）
  let autoFilled: string[] = [];
  if (autoFill && (autoFill.account?.trim() || autoFill.phone?.trim() || autoFill.password)) {
    for (let i = 0; i < 16; i++) {
      try {
        const fillRes = await fillCmsLoginFormInCdp({
          account: autoFill.account,
          password: autoFill.password,
          phone: autoFill.phone,
          clickGetSms: false,
        });
        if (fillRes.filled.length > 0) {
          autoFilled = fillRes.filled;
          break;
        }
      } catch {
        /* 页面加载中，稍后重试。 */
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  return { launched, browser, url, autoFilled };
}

/** 读取包含 cms1 / sso / app-ba / ya 等票据的完整招商 Cookie（合并 .newone.com.cn 与 .cmschina.com）。 */
export async function readCmsCdpCookies(): Promise<{
  cookie: string;
  userAgent: string;
  currentUrl: string;
  hasCmsToken: boolean;
  hasCms1: boolean;
  hasSso: boolean;
  hasPlaySession: boolean;
  cookieNames: string[];
}> {
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error("未检测到招商专用浏览器，请先点击“打开招商登录页”并完成登录");
  }
  const res = await cdpCall<{ cookies?: CdpCookie[] }>(
    target.webSocketDebuggerUrl,
    "Network.getAllCookies",
  );
  const all = res.cookies ?? [];
  const relevant = all.filter((c) => {
    const d = c.domain.toLowerCase();
    return d.endsWith("newone.com.cn") || d.endsWith("cmschina.com");
  });
  if (relevant.length === 0) {
    throw new Error("未读取到招商证券域名 Cookie，请确认已在打开的独立浏览器中完成登录");
  }
  // 合并 .newone.com.cn 与 t.cmschina.com 票据，优先保留最新 t.cmschina.com 同名字段
  const ordered = [
    ...relevant.filter((c) => !c.domain.toLowerCase().includes("t.cmschina.com")),
    ...relevant.filter((c) => c.domain.toLowerCase().includes("t.cmschina.com")),
  ];
  const map = new Map<string, string>();
  for (const c of ordered) {
    if (c.name && c.value) map.set(c.name, c.value);
  }
  // 若票据落在 .newone.com.cn 而 t.cmschina.com 缺失，镜像写一份到 t.cmschina.com，防止新交易页报“票据获取异常”
  const tCmsNames = new Set(
    relevant
      .filter((c) => c.domain.toLowerCase().endsWith("cmschina.com"))
      .map((c) => c.name),
  );
  for (const key of ["cms1", "sso", "ya", "app-ba"]) {
    const val = map.get(key);
    if (val && !tCmsNames.has(key)) {
      await cdpCall(target.webSocketDebuggerUrl, "Network.setCookie", {
        name: key,
        value: val,
        domain: ".cmschina.com",
        path: "/",
      }).catch(() => {});
    }
  }
  const cookieNames = Array.from(map.keys());
  const cookie = Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  const userAgent = await getBrowserUserAgent();
  return {
    cookie,
    userAgent,
    currentUrl: target.url,
    hasCmsToken: map.has("cms_token"),
    hasCms1: map.has("cms1"),
    hasSso: map.has("sso"),
    hasPlaySession: map.has("PLAY_SESSION"),
    cookieNames,
  };
}

/** 模拟点击招商交易页侧栏标签保活，并重新读回全量 Cookie。 */
export async function keepAliveCmsCdpBrowser() {
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error("未检测到招商专用浏览器，请先打开招商登录页");
  }
  const expr = `
    (() => {
      const xpaths = [
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[1]/div[1]',
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[3]/div[1]',
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[2]/div[1]',
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[4]/div[1]'
      ];
      const pick = xpaths[Math.floor(Math.random() * xpaths.length)];
      const el = document.evaluate(pick, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (el && typeof el.click === 'function') { el.click(); return true; }
      return false;
    })()
  `;
  await cdpCall(target.webSocketDebuggerUrl, "Runtime.evaluate", {
    expression: expr,
    returnByValue: true,
  });
  await new Promise((r) => setTimeout(r, 500));
  return readCmsCdpCookies();
}

/** 把实盘接口响应的新 Set-Cookie 同步回 Chrome，避免旧 Cookie 心跳触发数据异常。 */
export async function syncCmsSetCookiesToCdp(setCookies: string[]): Promise<void> {
  if (!setCookies.length) return;
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) return;
  for (const raw of setCookies) {
    const parts = raw.split(";").map((s) => s.trim());
    const first = parts[0] ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    const domainPart = parts.find((p) => /^domain=/i.test(p));
    const domain = domainPart ? domainPart.slice(7).trim() : "t.cmschina.com";
    const pathPart = parts.find((p) => /^path=/i.test(p));
    const cookiePath = pathPart ? pathPart.slice(5).trim() : "/";
    const httpOnly = parts.some((p) => /^httponly$/i.test(p));
    const secure = parts.some((p) => /^secure$/i.test(p));
    await cdpCall(target.webSocketDebuggerUrl, "Network.setCookie", {
      name,
      value,
      domain,
      path: cookiePath,
      httpOnly,
      secure,
    }).catch(() => {});
  }
}

/** 直接从招商登录页截取 img.vcode-img 图片 Base64（无需手工截图）。 */
export async function captureCmsCaptchaFromCdp(): Promise<string> {
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error("未检测到招商专用浏览器，请先点击“打开招商登录页”");
  }
  const rectRes = await cdpCall<{ result?: { value?: string } }>(
    target.webSocketDebuggerUrl,
    "Runtime.evaluate",
    {
      expression: `
        (() => {
          const img = document.querySelector('img.vcode-img') || document.querySelector('img[src*="vcode"], img[src*="captcha"], img[alt*="验证"]');
          if (!img) return JSON.stringify({ error: '当前页面未找到图形验证码图片（img.vcode-img）' });
          img.scrollIntoView({ block: 'center' });
          const r = img.getBoundingClientRect();
          if (!r.width || !r.height) return JSON.stringify({ error: '验证码图片尺寸为 0，请确认页面已加载完成' });
          return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height });
        })()
      `,
      returnByValue: true,
    },
  );
  const parsed = JSON.parse(rectRes.result?.value || "{}") as {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    error?: string;
  };
  if (parsed.error || !parsed.width || !parsed.height) {
    throw new Error(parsed.error || "未能定位图形验证码位置");
  }
  const shot = await cdpCall<{ data?: string }>(
    target.webSocketDebuggerUrl,
    "Page.captureScreenshot",
    {
      format: "png",
      clip: {
        x: Math.max(0, parsed.x ?? 0),
        y: Math.max(0, parsed.y ?? 0),
        width: parsed.width,
        height: parsed.height,
        scale: 2,
      },
    },
  );
  if (!shot.data) throw new Error("截取验证码图片失败");
  return shot.data;
}

/** 从短信文本中安全提取 4~6 位数字验证码（避免误抓 11 位手机号或年份）。 */
export function extractSmsCodeFromText(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  if (/^\d{4,6}$/.test(text)) return text;
  const keywordMatch = text.match(/(?:验证码|校验码|动态码|动态密码|短信码)[^\d]{0,12}(\d{4,6})/);
  if (keywordMatch) return keywordMatch[1];
  const standalone = text.match(/(?<!\d)(\d{6})(?!\d)/) ?? text.match(/(?<!\d)(\d{4})(?!\d)/);
  return standalone ? standalone[1] : "";
}

/** 自动填充招商登录页的牛卡号/资金账号、交易密码、手机号，并可选自动点击“获取验证码”。 */
export async function fillCmsLoginFormInCdp(opts: {
  account?: string;
  password?: string;
  phone?: string;
  clickGetSms?: boolean;
}): Promise<{ filled: string[]; clickedSms: boolean }> {
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error("未检测到招商专用浏览器，请先点击“打开招商登录页”");
  }
  const payloadJson = JSON.stringify({
    account: (opts.account ?? "").trim(),
    password: opts.password ?? "",
    phone: (opts.phone ?? "").trim(),
    clickGetSms: Boolean(opts.clickGetSms),
  });
  const res = await cdpCall<{ result?: { value?: string } }>(
    target.webSocketDebuggerUrl,
    "Runtime.evaluate",
    {
      expression: `
        (() => {
          const cfg = ${payloadJson};
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          const setVal = (el, val) => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            el.focus();
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          };
          const findInput = (pred) => Array.from(document.querySelectorAll('input')).find((el) => isVisible(el) && pred(el));
          const filled = [];
          if (cfg.account) {
            const el = findInput((i) => /牛卡号|资金账号|账号/.test(i.placeholder || ''));
            if (el) { setVal(el, cfg.account); filled.push('账号'); }
          }
          if (cfg.password) {
            const el = findInput((i) => i.type === 'password' || /交易密码|密码/.test(i.placeholder || ''));
            if (el) { setVal(el, cfg.password); filled.push('密码'); }
          }
          if (cfg.phone) {
            const el = findInput((i) => /手机/.test(i.placeholder || '') || i.maxLength === 11);
            if (el) { setVal(el, cfg.phone); filled.push('手机号'); }
          }
          let clickedSms = false;
          if (cfg.clickGetSms) {
            const btn = Array.from(document.querySelectorAll('button')).find(
              (b) => isVisible(b) && (/获取验证码/.test(b.innerText || '') || b.className.includes('vcode-btn'))
            );
            if (btn && !btn.disabled) {
              btn.click();
              clickedSms = true;
            }
          }
          return JSON.stringify({ filled, clickedSms });
        })()
      `,
      returnByValue: true,
    },
  );
  const parsed = JSON.parse(res.result?.value || '{"filled":[],"clickedSms":false}') as {
    filled: string[];
    clickedSms: boolean;
  };
  return parsed;
}

/** 将提取出的手机短信验证码自动填入招商登录页当前可见的短信验证码输入框。 */
export async function fillCmsSmsCodeInCdp(rawCodeOrText: string): Promise<{ code: string; filled: boolean }> {
  const code = extractSmsCodeFromText(rawCodeOrText);
  if (!code) {
    throw new Error("未能从内容中提取出 4~6 位数字短信验证码");
  }
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) {
    return { code, filled: false };
  }
  const valJson = JSON.stringify(code);
  const res = await cdpCall<{ result?: { value?: boolean } }>(
    target.webSocketDebuggerUrl,
    "Runtime.evaluate",
    {
      expression: `
        (() => {
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          const inputs = Array.from(document.querySelectorAll('input')).filter(isVisible);
          const el =
            inputs.find((i) => (i.placeholder || '').trim() === '请输入验证码') ||
            inputs.find((i) => /短信|验证码/.test(i.placeholder || '') && !/计算结果/.test(i.placeholder || '') && i.maxLength === 6);
          if (!el) return false;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          el.focus();
          if (setter) setter.call(el, ${valJson});
          else el.value = ${valJson};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()
      `,
      returnByValue: true,
    },
  );
  return { code, filled: Boolean(res.result?.value) };
}

/** 将识别结果自动填入招商登录页图形验证码输入框。 */
export async function fillCmsCaptchaInCdp(code: string): Promise<boolean> {
  const targets = await listCdpTargets();
  const target = pickCmsTarget(targets);
  if (!target?.webSocketDebuggerUrl) return false;
  const valJson = JSON.stringify(code.trim());
  const res = await cdpCall<{ result?: { value?: boolean } }>(
    target.webSocketDebuggerUrl,
    "Runtime.evaluate",
    {
      expression: `
        (() => {
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          let el = Array.from(document.querySelectorAll('input')).find(
            (i) => isVisible(i) && /计算结果/.test(i.placeholder || '')
          );
          if (!el) {
            const xpath = '/html/body/div/div[2]/div/div/div[1]/div[2]/div[3]/div/div/div/input';
            el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          }
          if (!el) {
            el = document.querySelector('input[placeholder*="图形"], input[name*="vcode"], input[name*="captcha"]');
          }
          if (!el) return false;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          el.focus();
          if (setter) setter.call(el, ${valJson});
          else el.value = ${valJson};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()
      `,
      returnByValue: true,
    },
  );
  return Boolean(res.result?.value);
}
