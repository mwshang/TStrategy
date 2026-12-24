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

#[tauri::command]
pub async fn cms_open_login_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(CMS_LOGIN_WINDOW_LABEL) {
        bring_login_window_to_front(existing);
        return Ok(());
    }
    let url = Url::parse(CMS_LOGIN_URL).map_err(|e| format!("解析登录地址失败：{e}"))?;
    let nav_app = app.clone();
    let win = WebviewWindowBuilder::new(&app, CMS_LOGIN_WINDOW_LABEL, WebviewUrl::External(url))
        .title("招商证券网页登录（登录后回主窗口点“读取 Cookie”）")
        .user_agent(CHROME_WIN_UA)
        .initialization_script(ANTI_DETECT_INIT_SCRIPT)
        .on_navigation(move |target| {
            if target.host_str() == Some(CAPTCHA_BRIDGE_HOST) {
                handle_captcha_bridge(&nav_app, target);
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
          if (cfg.clickSms) {{
            const btn = Array.from(document.querySelectorAll('button')).find(
              (b) => isVisible(b) && (/获取验证码/.test(b.innerText || '') || b.className.includes('vcode-btn'))
            );
            if (btn && !btn.disabled) btn.click();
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
#[tauri::command]
pub async fn cms_fill_login_sms(app: AppHandle, code: String) -> Result<(), String> {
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
            inputs.find((i) => /短信|验证码/.test(i.placeholder || '') && !/计算结果/.test(i.placeholder || '') && i.maxLength === 6);
          if (!el) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          el.focus();
          if (setter) setter.call(el, {val_json});
          else el.value = {val_json};
          el.dispatchEvent(new Event('input', {{ bubbles: true }}));
          el.dispatchEvent(new Event('change', {{ bubbles: true }}));
        }})();
        "#
    );
    window
        .eval(&script)
        .map_err(|e| format!("向登录窗口填入短信验证码失败：{e}"))?;
    Ok(())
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

#[tauri::command]
pub async fn cms_request(request: CmsHttpRequest) -> Result<CmsHttpResponse, String> {
    let parsed_url = validate_cms_url(&request.url)?;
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
            HeaderValue::from_str(&request.body.len().to_string())
                .unwrap_or_else(|_| HeaderValue::from_static("0")),
        );
    }

    let req_builder = if request.method.eq_ignore_ascii_case("GET") {
        client.get(parsed_url)
    } else {
        client.post(parsed_url).body(request.body)
    };

    let response = req_builder
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("招商证券接口请求失败：{}", format_error_chain(&e)))?;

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

    Ok(CmsHttpResponse {
        status,
        body,
        set_cookies,
    })
}
