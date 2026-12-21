use reqwest::header::{HeaderMap, HeaderName, HeaderValue, SET_COOKIE};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const CMS_LOGIN_WINDOW_LABEL: &str = "cms-login";
const CMS_LOGIN_URL: &str = "https://t.cmschina.com/pch5/trade/ssologin/#/?t=jykstd";
const CMS_COOKIE_ORIGIN: &str = "https://t.cmschina.com/";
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

#[tauri::command]
pub async fn cms_open_login_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(CMS_LOGIN_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let url = Url::parse(CMS_LOGIN_URL).map_err(|e| format!("解析登录地址失败：{e}"))?;
    WebviewWindowBuilder::new(&app, CMS_LOGIN_WINDOW_LABEL, WebviewUrl::External(url))
        .title("招商证券网页登录（登录后回主窗口点“读取 Cookie”）")
        .user_agent(CHROME_WIN_UA)
        .initialization_script(ANTI_DETECT_INIT_SCRIPT)
        .inner_size(1160.0, 780.0)
        .center()
        .build()
        .map_err(|e| format!("打开招商登录窗口失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn cms_extract_window_cookies(app: AppHandle) -> Result<String, String> {
    let window = app
        .get_webview_window(CMS_LOGIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到招商登录窗口，请先点击“打开招商登录页”并完成登录".to_string())?;
    let mut merged = BTreeMap::<String, String>::new();
    for origin in [
        "https://newone.com.cn/",
        CMS_COOKIE_ORIGIN,
        "https://t.cmschina.com/",
    ] {
        if let Ok(url) = Url::parse(origin) {
            if let Ok(cookies) = window.cookies_for_url(url) {
                for c in cookies {
                    merged.insert(c.name().to_string(), c.value().to_string());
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
          const xpath = '/html/body/div/div[2]/div/div/div[1]/div[2]/div[3]/div/div/div/input';
          let el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          if (!el) {{
            el = document.querySelector('input[placeholder*="验证码"], input[name*="vcode"], input[name*="captcha"]');
          }}
          if (el) {{
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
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

#[tauri::command]
pub async fn cms_request(request: CmsHttpRequest) -> Result<CmsHttpResponse, String> {
    let parsed_url = validate_cms_url(&request.url)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .connect_timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("初始化实盘 HTTP 客户端失败：{e}"))?;

    let mut headers = HeaderMap::new();
    for (k, v) in &request.headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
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
        .map_err(|e| format!("招商证券接口请求失败：{e}"))?;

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
