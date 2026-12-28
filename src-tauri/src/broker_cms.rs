use reqwest::header::{HeaderMap, HeaderName, HeaderValue, SET_COOKIE};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const CMS_LOGIN_WINDOW_LABEL: &str = "cms-login";
const CMS_LOGIN_URL: &str = "https://t.cmschina.com/pch5/trade/ssologin/#/?t=jykstd";
const CMS_COOKIE_ORIGIN: &str = "https://t.cmschina.com/";
/// 验证码回传用的虚拟域名：登录页内脚本通过 location.href 跳转到这里，Rust 在导航拦截中读取数据并取消跳转。
/// 这样不需要向外部登录页开放任何 IPC 命令，外部页面无法主动调用应用能力。
const CAPTCHA_BRIDGE_HOST: &str = "cms-bridge.invalid";
const CAPTCHA_EVENT: &str = "cms-login-captcha";
const LOGIN_ACTION_EVENT: &str = "cms-login-action";
const LOGIN_PROBE_EVENT: &str = "cms-login-probe";
/// 单张验证码图片的最大 data URL 长度（招商验证码约 20KB，留足余量并防滥用）
const CAPTCHA_MAX_BYTES: usize = 300 * 1024;
const CHROME_WIN_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 隐藏 WebView / 自动化特征，参考 stocktrade ui/loginview.py 反爬处理
const ANTI_DETECT_INIT_SCRIPT: &str = r#"
(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
    Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'], configurable: true });
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', { value: { runtime: {} }, configurable: true });
    }
    if (navigator.plugins && navigator.plugins.length === 0) {
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5], configurable: true });
    }
  } catch (_) {}
})();
"#;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CmsHttpRequest {
    pub url: String,
    pub method: String,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmsHttpResponse {
    pub status: u16,
    pub body: String,
    pub set_cookies: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaiduOcrRequest {
    pub api_key: String,
    pub secret_key: String,
    pub image_base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaiduOcrResponse {
    pub words: Vec<String>,
    pub raw_text: String,
}

fn validate_cms_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|_| "无效请求地址".to_string())?;
    if parsed.scheme() != "https" {
        return Err("仅允许 HTTPS 招商证券接口".into());
    }
    let host = parsed.host_str().unwrap_or("");
    if host != "xtrade.newone.com.cn" && host != "t.cmschina.com" {
        return Err(format!("不允许访问非招商证券域名：{host}"));
    }
    Ok(parsed)
}

/// 登录页内截取验证码：结果经 location.href 跳转到虚拟域名回传（见 handle_captcha_bridge）。
/// 严禁在页面尚未加载到招商域名或验证码图未就绪时改写 location.href，
/// 否则在 WebView2 初始导航阶段会直接中止 t.cmschina.com 的加载导致窗口一片空白。
const CAPTCHA_CAPTURE_SCRIPT: &str = r#"
(() => {
  if (document.readyState !== 'complete') return;
  if (!/(?:^|\.)(cmschina\.com|newone\.com\.cn)$/i.test(location.hostname || '')) return;
  const img = document.querySelector('img.vcode-img')
    || document.querySelector('img[src*="vcode"], img[src*="captcha"], img[alt*="验证码"]');
  if (!img || !img.complete || !img.naturalWidth) return;
  const send = (status, data) => {
    location.href = 'https://cms-bridge.invalid/?status=' + status + '&d=' + encodeURIComponent(data || '');
  };
  try {
    if (typeof img.src === 'string' && img.src.startsWith('data:image/')) {
      send('ok', img.src);
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    send('ok', canvas.toDataURL('image/png'));
  } catch (_) {
    send('tainted', '');
  }
})();
"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmsLoginCaptchaPayload {
    pub status: String,
    pub data_url: String,
}

/// 处理登录页发出的验证码回传跳转：读取参数、广播给主窗口，并由调用方取消该导航。
fn handle_captcha_bridge(app: &AppHandle, url: &Url) {
    let mut status = String::new();
    let mut data_url = String::new();
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "status" => status = value.into_owned(),
            "d" => data_url = value.into_owned(),
            _ => {}
        }
    }
    if data_url.len() > CAPTCHA_MAX_BYTES || (status == "ok" && !data_url.starts_with("data:image/")) {
        status = "invalid".into();
        data_url.clear();
    }
    let _ = app.emit(CAPTCHA_EVENT, CmsLoginCaptchaPayload { status, data_url });
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmsLoginActionPayload {
    pub clicked_sms: bool,
    pub sms_button_text: String,
}

fn handle_login_action_bridge(app: &AppHandle, url: &Url) {
    let mut clicked_sms = false;
    let mut sms_button_text = String::new();
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "clickedSms" => clicked_sms = value == "1" || value.eq_ignore_ascii_case("true"),
            "smsText" => sms_button_text = value.into_owned(),
            _ => {}
        }
    }
    let _ = app.emit(
        LOGIN_ACTION_EVENT,
        CmsLoginActionPayload {
            clicked_sms,
            sms_button_text,
        },
    );
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmsLoginProbePayload {
    pub still_login: bool,
    pub error_hint: String,
    pub page_text: String,
}

fn handle_login_probe_bridge(app: &AppHandle, url: &Url) {
    let mut still_login = false;
    let mut error_hint = String::new();
    let mut page_text = String::new();
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "stillLogin" => still_login = value == "1" || value.eq_ignore_ascii_case("true"),
            "errorHint" => error_hint = value.into_owned(),
            "pageText" => page_text = value.into_owned(),
            _ => {}
        }
    }
    let _ = app.emit(
        LOGIN_PROBE_EVENT,
        CmsLoginProbePayload {
            still_login,
            error_hint,
            page_text,
        },
    );
}

/// 将登录窗口可靠唤起到前台（短时置顶再取消，避免 09:00 后台自动登录时被系统防抢焦点拦截）。
fn bring_login_window_to_front(window: tauri::WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(450)).await;
        let _ = window.set_always_on_top(false);
    });
}

fn reload_login_page(window: &tauri::WebviewWindow) -> Result<(), String> {
    let url = Url::parse(CMS_LOGIN_URL).map_err(|e| format!("解析登录地址失败：{e}"))?;
    if window.navigate(url).is_ok() {
        return Ok(());
    }
    let href = serde_json::to_string(CMS_LOGIN_URL).unwrap_or_else(|_| "\"\"".into());
    window
        .eval(&format!(
            "try {{ location.replace({href}); }} catch (_) {{ location.href = {href}; }}"
        ))
        .map_err(|e| format!("重新加载招商登录页失败：{e}"))
}

async fn close_login_window_if_any(app: &AppHandle) {
    if let Some(existing) = app.get_webview_window(CMS_LOGIN_WINDOW_LABEL) {
        let _ = existing.close();
        for _ in 0..20 {
            if app.get_webview_window(CMS_LOGIN_WINDOW_LABEL).is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

#[tauri::command]
pub async fn cms_open_login_window(app: AppHandle) -> Result<(), String> {
    // 登录窗口若从昨天一直开着，页面通常已停在失效交易页或空白页。
    // 再次打开时必须关掉旧窗口并重新加载登录页，否则看不到登录表单，也无法发短信。
    if app.get_webview_window(CMS_LOGIN_WINDOW_LABEL).is_some() {
        close_login_window_if_any(&app).await;
        if let Some(existing) = app.get_webview_window(CMS_LOGIN_WINDOW_LABEL) {
            reload_login_page(&existing)?;
            bring_login_window_to_front(existing);
            return Ok(());
        }
    }
    let url = Url::parse(CMS_LOGIN_URL).map_err(|e| format!("解析登录地址失败：{e}"))?;
    let nav_app = app.clone();
    let win = WebviewWindowBuilder::new(&app, CMS_LOGIN_WINDOW_LABEL, WebviewUrl::External(url))
        .title("招商证券网页登录（登录后回主窗口点“读取 Cookie”）")
        .user_agent(CHROME_WIN_UA)
        .initialization_script(ANTI_DETECT_INIT_SCRIPT)
        .on_navigation(move |target| {
            if target.host_str() == Some(CAPTCHA_BRIDGE_HOST) {
                if target.path().contains("login-action") {
                    handle_login_action_bridge(&nav_app, target);
                } else if target.path().contains("login-probe") {
                    handle_login_probe_bridge(&nav_app, target);
                } else {
                    handle_captcha_bridge(&nav_app, target);
                }
                return false;
            }
            true
        })
        .inner_size(1160.0, 780.0)
        .center()
        .focused(true)
        .build()
        .map_err(|e| format!("打开招商登录窗口失败：{e}"))?;
    bring_login_window_to_front(win);
    Ok(())
}

/// 桌面版：回读登录页是否仍停在登录表单，以及是否出现验证码/短信校验失败提示。
#[tauri::command]
pub async fn cms_probe_login_page(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”".to_string())?;
    let script = r#"
    (() => {
      const text = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').slice(0, 1200);
      const stillLogin = !!document.querySelector('input[type="password"]')
        && /获取验证码|请输入验证码|计算结果|发送验证码|\d+s/.test(text);
      const errMatch = text.match(/(验证码|短信|图形码|校验码|动态码).{0,8}(错误|不正确|有误|失效|过期|失败)|(错误|不正确|有误).{0,6}(验证码|短信)/);
      const errorHint = errMatch ? errMatch[0] : '';
      location.href = 'https://cms-bridge.invalid/login-probe?stillLogin=' + (stillLogin ? '1' : '0')
        + '&errorHint=' + encodeURIComponent(errorHint)
        + '&pageText=' + encodeURIComponent(text);
    })();
    "#;
    window
        .eval(script)
        .map_err(|e| format!("读取登录页状态失败：{e}"))
}

/// 桌面版：让登录窗口截取当前图形验证码，结果以 `cms-login-captcha` 事件回传给主窗口。
#[tauri::command]
pub async fn cms_capture_login_captcha(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”".to_string())?;
    window
        .eval(CAPTCHA_CAPTURE_SCRIPT)
        .map_err(|e| format!("读取验证码失败：{e}"))
}

#[tauri::command]
pub async fn cms_extract_window_cookies(app: AppHandle) -> Result<String, String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”并完成登录".to_string())?;
    let mut merged = BTreeMap::<String, String>::new();

    // 优先使用 window.cookies() 读取 WebView 全量 Cookie（对齐 CDP Network.getAllCookies，避免漏掉子路径票据）
    if let Ok(all) = window.cookies() {
        let mut other = Vec::new();
        let mut t_cms = Vec::new();
        for c in all {
            let domain = c.domain().unwrap_or("").to_ascii_lowercase();
            if !(domain.ends_with("newone.com.cn") || domain.ends_with("cmschina.com")) {
                continue;
            }
            if domain.contains("t.cmschina.com") {
                t_cms.push(c);
            } else {
                other.push(c);
            }
        }
        for c in other.into_iter().chain(t_cms.into_iter()) {
            merged.insert(c.name().to_string(), c.value().to_string());
        }
    }

    // 兜底：若全量读取为空，再按关键域名与接口路径逐一读取
    if merged.is_empty() {
        for origin in [
            "https://newone.com.cn/",
            "https://xtrade.newone.com.cn/",
            "https://xtrade.newone.com.cn/trade/",
            "https://cmschina.com/",
            CMS_COOKIE_ORIGIN,
            "https://t.cmschina.com/pch5/trade/ssologin/",
            "https://t.cmschina.com/pch5/trade/kstd/",
            "https://t.cmschina.com/int_cmsweb_trd/web_capital_holding/stock/zcyk/cc/gp_querycapitalandholding",
            "https://t.cmschina.com/int_cmsweb_trd/web_common_trade/app-ba/commonstock",
        ] {
            if let Ok(url) = Url::parse(origin) {
                if let Ok(cookies) = window.cookies_for_url(url) {
                    for c in cookies {
                        merged.insert(c.name().to_string(), c.value().to_string());
                    }
                }
            }
        }
    }
    if merged.is_empty() {
        return Err("登录窗口尚未获取到招商证券 Cookie，请确认已在窗口中登录成功".into());
    }
    let joined = merged
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ");
    Ok(joined)
}

/// 在招商登录窗口中模拟点击交易侧栏标签，触发页面自然刷新 Cookie（参考 stocktrade _on_refresh_cookie）。
#[tauri::command]
pub async fn cms_keepalive_login_window(app: AppHandle) -> Result<String, String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先打开招商登录页".to_string())?;
    let script = r#"
    (() => {
      const xpaths = [
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[1]/div[1]',
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[3]/div[1]',
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[2]/div[1]',
        '/html/body/div[1]/div[1]/div[2]/div[1]/div[2]/div[4]/div[1]'
      ];
      const pick = xpaths[Math.floor(Math.random() * xpaths.length)];
      const el = document.evaluate(pick, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (el && typeof el.click === 'function') el.click();
    })();
    "#;
    let _ = window.eval(script);
    tokio::time::sleep(Duration::from_millis(450)).await;
    cms_extract_window_cookies(app).await
}

/// 将外部请求返回的新 Cookie 同步回登录窗口，避免浏览器旧 Cookie 冲突触发“数据异常”。
#[tauri::command]
pub async fn cms_sync_window_cookies(app: AppHandle, set_cookies: Vec<String>) -> Result<(), String> {
    let Some(window) = app.get_webview_window(CMS_LOGIN_WINDOW_LABEL) else {
        return Ok(());
    };
    for raw in set_cookies {
        let pair = raw.split(';').next().unwrap_or("").trim();
        if pair.is_empty() || !pair.contains('=') {
            continue;
        }
        let escaped = serde_json::to_string(&format!("{pair}; path=/")).unwrap_or_default();
        if !escaped.is_empty() {
            let _ = window.eval(&format!("try {{ document.cookie = {escaped}; }} catch (_) {{}}"));
        }
    }
    Ok(())
}

/// 将识别好的图形验证码直接填入招商登录窗口的验证码输入框（同时派发 input/change 事件）。
#[tauri::command]
pub async fn cms_fill_login_captcha(app: AppHandle, code: String) -> Result<(), String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”".to_string())?;
    let val_json = serde_json::to_string(code.trim()).map_err(|e| e.to_string())?;
    let script = format!(
        r#"
        (() => {{
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          let el = Array.from(document.querySelectorAll('input')).find(
            (i) => isVisible(i) && /计算结果/.test(i.placeholder || '')
          );
          if (!el) {{
            const xpath = '/html/body/div/div[2]/div/div/div[1]/div[2]/div[3]/div/div/div/input';
            el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          }}
          if (!el) {{
            el = document.querySelector('input[placeholder*="图形"], input[name*="vcode"], input[name*="captcha"]');
          }}
          if (el) {{
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            el.focus();
            if (setter) setter.call(el, {val_json});
            else el.value = {val_json};
            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            el.dispatchEvent(new Event('blur', {{ bubbles: true }}));
          }}
        }})();
        "#
    );
    window
        .eval(&script)
        .map_err(|e| format!("向登录窗口填入验证码失败：{e}"))?;
    Ok(())
}

/// 桌面版：向招商登录窗口自动填充牛卡号/资金账号、交易密码、手机号；可选点击“获取验证码”。
/// 逻辑与浏览器预览模式 scripts/cmsCdpBridge.ts 的 fillCmsLoginFormInCdp 保持一致。
#[tauri::command]
pub async fn cms_fill_login_form(
    app: AppHandle,
    account: String,
    password: String,
    phone: String,
    click_sms: bool,
) -> Result<(), String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”".to_string())?;
    let payload = serde_json::json!({
        "account": account.trim(),
        "password": password,
        "phone": phone.trim(),
        "clickSms": click_sms,
    });
    let cfg = payload.to_string();
    let script = format!(
        r#"
        (() => {{
          const cfg = {cfg};
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          const setVal = (el, val) => {{
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            el.focus();
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            el.dispatchEvent(new Event('blur', {{ bubbles: true }}));
          }};
          const findInput = (pred) => Array.from(document.querySelectorAll('input')).find((el) => isVisible(el) && pred(el));
          if (cfg.account) {{
            const el = findInput((i) => /牛卡号|资金账号|账号/.test(i.placeholder || ''));
            if (el) setVal(el, cfg.account);
          }}
          if (cfg.password) {{
            const el = findInput((i) => i.type === 'password' || /交易密码|密码/.test(i.placeholder || ''));
            if (el) setVal(el, cfg.password);
          }}
          if (cfg.phone) {{
            const el = findInput((i) => /手机/.test(i.placeholder || '') || i.maxLength === 11);
            if (el) setVal(el, cfg.phone);
          }}
          const report = (clickedSms, smsText) => {{
            location.href = 'https://cms-bridge.invalid/login-action?clickedSms=' + (clickedSms ? '1' : '0')
              + '&smsText=' + encodeURIComponent(smsText || '');
          }};
          if (cfg.clickSms) {{
            const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], .vcode-btn'));
            const readyBtn = nodes.find((b) => {{
              if (!isVisible(b) || b.disabled) return false;
              const txt = ((b.innerText || b.textContent || '')).replace(/\s+/g, '');
              const cls = typeof b.className === 'string' ? b.className : '';
              if (/^\d+s$/.test(txt) || /秒/.test(txt)) return false;
              return /^(获取验证码|发送验证码)$/.test(txt) || /vcode-btn|sms-btn|get-code/i.test(cls);
            }});
            const countdownBtn = nodes.find((b) => {{
              if (!isVisible(b)) return false;
              const txt = ((b.innerText || b.textContent || '')).replace(/\s+/g, '');
              return /^\d+s$/.test(txt) || /秒后重新|重新获取/.test(txt);
            }});
            if (countdownBtn) {{
              report(true, ((countdownBtn.innerText || countdownBtn.textContent || '')).replace(/\s+/g, ''));
              return;
            }}
            // 60 秒内已自动点过“获取验证码”则不再重复点击，避免重复发送短信
            if (window.__cmsSmsClickedAt && Date.now() - window.__cmsSmsClickedAt < 60000) {{
              report(true, 'recent');
              return;
            }}
            if (readyBtn && !readyBtn.disabled) {{
              const txt = ((readyBtn.innerText || readyBtn.textContent || '')).replace(/\s+/g, '');
              window.__cmsSmsClickedAt = Date.now();
              readyBtn.focus && readyBtn.focus();
              readyBtn.click();
              setTimeout(() => report(true, txt), 80);
              return;
            }}
            report(false, '');
            return;
          }}
        }})();
        "#
    );
    window
        .eval(&script)
        .map_err(|e| format!("向登录窗口自动填充账号/手机号失败：{e}"))?;
    Ok(())
}

/// 桌面版：将短信验证码填入登录窗口当前可见的短信输入框（逻辑与 fillCmsSmsCodeInCdp 一致）。
/// 当 `auto_submit = Some(true)` 时，填入后由主程序多次点击“登录”，避免登录页定时器被系统节流。
#[tauri::command]
pub async fn cms_fill_login_sms(
    app: AppHandle,
    code: String,
    auto_submit: Option<bool>,
) -> Result<(), String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”".to_string())?;
    let val_json = serde_json::to_string(code.trim()).map_err(|e| e.to_string())?;
    let script = format!(
        r#"
        (() => {{
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          const inputs = Array.from(document.querySelectorAll('input')).filter(isVisible);
          const el =
            inputs.find((i) => (i.placeholder || '').trim() === '请输入验证码') ||
            inputs.find((i) => /短信验证码/.test(i.placeholder || '')) ||
            inputs.find((i) => /短信|验证码/.test(i.placeholder || '') && !/计算结果|图形/.test(i.placeholder || ''));
          if (!el) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          el.focus();
          if (setter) setter.call(el, {val_json});
          else el.value = {val_json};
          el.dispatchEvent(new Event('input', {{ bubbles: true }}));
          el.dispatchEvent(new Event('change', {{ bubbles: true }}));
          el.dispatchEvent(new Event('blur', {{ bubbles: true }}));
        }})();
        "#
    );
    window
        .eval(&script)
        .map_err(|e| format!("向登录窗口填入短信验证码失败：{e}"))?;
    if auto_submit.unwrap_or(false) {
        let click_script = r#"
        (() => {
          const isVisible = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          // 发送短信后页面可能重新渲染清空密码，密码为空时先不点登录，等待主程序补填后下一轮再点
          const pwd = Array.from(document.querySelectorAll('input')).find(
            (i) => isVisible(i) && (i.type === 'password' || /交易密码|密码/.test(i.placeholder || ''))
          );
          if (pwd && !pwd.value) return;
          const candidates = Array.from(
            document.querySelectorAll('button, input[type="submit"], input[type="button"], a, [role="button"]')
          ).filter((node) => {
            if (!isVisible(node) || node.disabled) return false;
            if (node.getAttribute('aria-disabled') === 'true') return false;
            const cls = typeof node.className === 'string' ? node.className : '';
            if (/disabled/i.test(cls)) return false;
            const txt = ((node.value || node.innerText || node.textContent || '')).replace(/\s+/g, '');
            return /^(登录|立即登录|安全登录|确认登录)$/.test(txt) || /login[-_]?btn|submit[-_]?btn|btn[-_]?login/i.test(cls);
          });
          // 5 秒内已自动点过“登录”则不再重复点击，避免重复提交登录请求
          if (window.__cmsLoginClickedAt && Date.now() - window.__cmsLoginClickedAt < 5000) return;
          const target = candidates.find((n) => n.tagName === 'BUTTON' || n.tagName === 'INPUT') || candidates[0];
          if (target) {
            window.__cmsLoginClickedAt = Date.now();
            target.focus && target.focus();
            target.click();
            return;
          }
          const sms = Array.from(document.querySelectorAll('input')).find((i) => isVisible(i) && /验证码/.test(i.placeholder || '') && !/计算结果|图形/.test(i.placeholder || ''));
          if (sms) {
            sms.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
            sms.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
          }
        })();
        "#;
        for i in 0..6 {
            tokio::time::sleep(Duration::from_millis(if i == 0 { 250 } else { 400 })).await;
            window
                .eval(click_script)
                .map_err(|e| format!("向登录窗口点击登录失败：{e}"))?;
        }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmsMacSmsCode {
    pub rowid: i64,
    pub code: String,
    pub received_at: i64,
    pub text: String,
}

#[cfg(any(target_os = "macos", test))]
fn decode_hex_to_lossy_utf8(hex: &str) -> String {
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i + 1 < bytes.len() {
        let hi = (bytes[i] as char).to_digit(16);
        let lo = (bytes[i + 1] as char).to_digit(16);
        if let (Some(h), Some(l)) = (hi, lo) {
            out.push(((h << 4) | l) as u8);
        }
        i += 2;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 从招商证券短信中提取 6 位数字验证码（如 `【招商证券】287071（验证码，请勿泄露）...95565`）。
#[cfg(any(target_os = "macos", test))]
fn extract_cms_sms_code(text: &str) -> Option<String> {
    if !(text.contains("招商") || text.contains("95565")) || !text.contains("验证码") {
        return None;
    }
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i - start == 6 {
                return Some(text[start..i].to_string());
            }
        } else {
            i += 1;
        }
    }
    None
}

/// macOS 专用：只读查询本机 `~/Library/Messages/chat.db` 中 `since_unix_sec` 之后收到的招商证券 6 位短信验证码。
/// 非 macOS 平台直接返回 `Ok(None)`，不影响 Windows 版本。
#[tauri::command]
pub async fn cms_read_macos_sms_code(since_unix_sec: i64) -> Result<Option<CmsMacSmsCode>, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = since_unix_sec;
        Ok(None)
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| "无法获取当前用户主目录".to_string())?;
        let db_path = format!("{home}/Library/Messages/chat.db");
        if !std::path::Path::new(&db_path).exists() {
            return Ok(None);
        }
        let sql = "SELECT ROWID, date, COALESCE(replace(replace(text, char(10), ' '), char(9), ' '), ''), COALESCE(hex(attributedBody), '') FROM message WHERE is_from_me = 0 ORDER BY ROWID DESC LIMIT 20;";
        let output = std::process::Command::new("/usr/bin/sqlite3")
            .args(["-readonly", "-separator", "\t", &db_path, sql])
            .output()
            .map_err(|e| format!("调用 sqlite3 读取 Mac 信息失败：{e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("authorization denied")
                || stderr.contains("unable to open")
                || stderr.contains("Operation not permitted")
                || stderr.contains("not permitted")
            {
                return Err(
                    "无法读取 Mac 信息数据库，请在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中勾选 TStock 后重启应用"
                        .into(),
                );
            }
            return Err(format!("读取 Mac 信息数据库失败：{}", stderr.trim()));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 3 {
                continue;
            }
            let Ok(rowid) = parts[0].trim().parse::<i64>() else {
                continue;
            };
            let Ok(raw_date) = parts[1].trim().parse::<i64>() else {
                continue;
            };
            // Apple Core Data 时间戳起点为 2001-01-01 00:00:00 UTC (978307200)，macOS High Sierra+ 为纳秒级
            let msg_unix = if raw_date > 1_000_000_000_000 {
                raw_date / 1_000_000_000 + 978_307_200
            } else {
                raw_date + 978_307_200
            };
            if msg_unix < since_unix_sec {
                continue;
            }
            let raw_text = parts[2].trim();
            let body = if !raw_text.is_empty() {
                raw_text.to_string()
            } else if let Some(hex_body) = parts.get(3) {
                decode_hex_to_lossy_utf8(hex_body.trim())
            } else {
                String::new()
            };
            if let Some(code) = extract_cms_sms_code(&body) {
                return Ok(Some(CmsMacSmsCode {
                    rowid,
                    code,
                    received_at: msg_unix,
                    text: body,
                }));
            }
        }
        Ok(None)
    }
}

/// macOS 专用：打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」面板。
#[tauri::command]
pub async fn cms_open_macos_fda_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
            .spawn()
            .map_err(|e| format!("打开完全磁盘访问权限设置失败：{e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub async fn cms_ocr_baidu(request: BaiduOcrRequest) -> Result<BaiduOcrResponse, String> {
    let api_key = request.api_key.trim();
    let secret_key = request.secret_key.trim();
    if api_key.is_empty() || secret_key.is_empty() {
        return Err("请填写百度 OCR API Key 和 Secret Key".into());
    }
    let image = request
        .image_base64
        .trim()
        .split_once(",")
        .map(|(_, b64)| b64)
        .unwrap_or(request.image_base64.trim());
    if image.is_empty() {
        return Err("验证码图片内容为空".into());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .connect_timeout(Duration::from_secs(6))
        .build()
        .map_err(|e| format!("初始化 OCR HTTP 客户端失败：{e}"))?;

    let token_resp: serde_json::Value = client
        .post("https://aip.baidubce.com/oauth/2.0/token")
        .query(&[
            ("grant_type", "client_credentials"),
            ("client_id", api_key),
            ("client_secret", secret_key),
        ])
        .send()
        .await
        .map_err(|e| format!("获取百度 OCR Token 失败：{e}"))?
        .json()
        .await
        .map_err(|e| format!("解析百度 OCR Token 响应失败：{e}"))?;

    let access_token = token_resp
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            format!(
                "百度 OCR 鉴权失败：{}",
                token_resp
                    .get("error_description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("请检查 API Key / Secret Key")
            )
        })?;

    let ocr_resp: serde_json::Value = client
        .post("https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic")
        .query(&[("access_token", access_token)])
        .form(&[("image", image)])
        .send()
        .await
        .map_err(|e| format!("调用百度高精度 OCR 失败：{e}"))?
        .json()
        .await
        .map_err(|e| format!("解析百度 OCR 结果失败：{e}"))?;

    if let Some(err_msg) = ocr_resp.get("error_msg").and_then(|v| v.as_str()) {
        return Err(format!("百度 OCR 返回错误：{err_msg}"));
    }

    let words = ocr_resp
        .get("words_result")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("words").and_then(|w| w.as_str()).map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let raw_text = words.join(" ");
    Ok(BaiduOcrResponse { words, raw_text })
}

fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut out = err.to_string();
    let mut cur = err.source();
    while let Some(src) = cur {
        out.push_str(" -> ");
        out.push_str(&src.to_string());
        cur = src.source();
    }
    out
}

fn resolve_log_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_log_dir()
        .or_else(|_| app.path().app_data_dir().map(|d| d.join("logs")))
        .map_err(|e| format!("无法获取日志目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建日志目录失败：{e}"))?;
    Ok(dir)
}

fn write_cms_log_line(
    app: &AppHandle,
    level: &str,
    category: &str,
    message: &str,
    detail: Option<&str>,
) -> Result<(), String> {
    use std::io::Write;
    let dir = resolve_log_dir(app)?;
    let now = chrono::Local::now();
    let file_path = dir.join(format!("cms-live-{}.log", now.format("%Y-%m-%d")));
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .map_err(|e| format!("打开日志文件失败：{e}"))?;
    let ts = now.format("%Y-%m-%d %H:%M:%S%.3f");
    let clean_msg = message.replace('\r', " ").replace('\n', " ");
    match detail.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(d) => {
            let clean_detail = d.replace('\r', " ").replace('\n', " ");
            writeln!(file, "[{ts}] [{level}] [{category}] {clean_msg} | {clean_detail}")
        }
        None => writeln!(file, "[{ts}] [{level}] [{category}] {clean_msg}"),
    }
    .map_err(|e| format!("写入日志文件失败：{e}"))
}

#[tauri::command]
pub async fn cms_append_log(
    app: AppHandle,
    level: String,
    category: String,
    message: String,
    detail: Option<String>,
) -> Result<(), String> {
    let lvl = if level.trim().is_empty() { "INFO" } else { level.trim() };
    let cat = if category.trim().is_empty() { "CMS" } else { category.trim() };
    write_cms_log_line(&app, lvl, cat, &message, detail.as_deref())
}

#[tauri::command]
pub async fn cms_get_log_dir(app: AppHandle) -> Result<String, String> {
    let dir = resolve_log_dir(&app)?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn cms_open_log_dir(app: AppHandle) -> Result<String, String> {
    let dir = resolve_log_dir(&app)?;
    let path_str = dir.to_string_lossy().into_owned();
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(&dir).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer").arg(&dir).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(&dir).spawn();
    }
    Ok(path_str)
}

#[tauri::command]
pub async fn cms_request(app: AppHandle, request: CmsHttpRequest) -> Result<CmsHttpResponse, String> {
    let started = std::time::Instant::now();
    let parsed_url = validate_cms_url(&request.url)?;
    let url_path = parsed_url.path().to_string();
    let method_upper = request.method.to_ascii_uppercase();
    let body_len = request.body.len();
    // t.cmschina.com 仅支持 TLS 1.2 且对 rustls 握手存在兼容性问题，实盘接口改用系统原生 TLS（Windows Schannel / macOS Security.framework）+ HTTP/1.1
    let client = reqwest::Client::builder()
        .use_native_tls()
        .http1_only()
        .timeout(Duration::from_secs(12))
        .connect_timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("初始化实盘 HTTP 客户端失败：{}", format_error_chain(&e)))?;

    let mut headers = HeaderMap::new();
    for (k, v) in &request.headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
    }
    // 招商网关遇到缺少 Content-Length 的空体 POST 会直接关闭连接（返回 0 字节），此处显式补齐字节长度
    if !request.method.eq_ignore_ascii_case("GET") {
        headers.insert(
            reqwest::header::CONTENT_LENGTH,
            HeaderValue::from_str(&body_len.to_string())
                .unwrap_or_else(|_| HeaderValue::from_static("0")),
        );
    }

    let req_builder = if request.method.eq_ignore_ascii_case("GET") {
        client.get(parsed_url)
    } else {
        client.post(parsed_url).body(request.body)
    };

    let response = match req_builder.headers(headers).send().await {
        Ok(resp) => resp,
        Err(e) => {
            let chain = format_error_chain(&e);
            let _ = write_cms_log_line(
                &app,
                "ERROR",
                "HTTP",
                &format!("{method_upper} {url_path} 失败 ({}ms)", started.elapsed().as_millis()),
                Some(&chain),
            );
            return Err(format!("招商证券接口请求失败：{chain}"));
        }
    };

    let status = response.status().as_u16();
    let set_cookies = response
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(|s| s.to_string()))
        .collect::<Vec<_>>();
    let body = response
        .text()
        .await
        .map_err(|e| format!("读取招商证券响应失败：{e}"))?;

    let _ = write_cms_log_line(
        &app,
        if status >= 400 { "WARN" } else { "INFO" },
        "HTTP",
        &format!(
            "{method_upper} {url_path} -> HTTP {status} ({}ms, req={}B, resp={}B, setCookie={})",
            started.elapsed().as_millis(),
            body_len,
            body.len(),
            set_cookies.len()
        ),
        None,
    );

    Ok(CmsHttpResponse {
        status,
        body,
        set_cookies,
    })
}
