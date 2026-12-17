use std::time::Duration;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const MAX_BODY: usize = 2 * 1024 * 1024;
const SINA_JSONP_LIMIT: u32 = 1970;
const SINA_JSON_LIMIT: u32 = 10000;
const TENCENT_KLINE_LIMIT: u32 = 800;
const EASTMONEY_KLINE_LIMIT: u32 = 100000;

fn supported(source: &str, period: &str) -> bool {
    match source {
        "eastmoney" => matches!(period, "5" | "15" | "30" | "60" | "day"),
        "sina" => matches!(period, "1" | "5" | "15" | "30" | "60"),
        "tencent" => matches!(period, "1" | "5" | "15" | "30" | "60" | "day"),
        _ => false,
    }
}

fn referer(source: &str) -> &'static str {
    match source {
        "eastmoney" => "https://quote.eastmoney.com/",
        "sina" => "https://finance.sina.com.cn/",
        _ => "https://gu.qq.com/",
    }
}

fn source_bar_limit(source: &str, period: &str, limit: Option<u32>) -> u32 {
    let cap = match source {
        "tencent" => TENCENT_KLINE_LIMIT,
        "sina" if period == "1" => SINA_JSONP_LIMIT,
        "sina" => SINA_JSON_LIMIT,
        _ => EASTMONEY_KLINE_LIMIT,
    };
    match limit {
        Some(value) if value > 0 => value.min(cap),
        _ => cap,
    }
}

fn upstream_urls(
    source: &str,
    market: &str,
    code: &str,
    period: &str,
    limit: Option<u32>,
) -> Result<Vec<String>, String> {
    if !supported(source, period) {
        return Err("该数据源不支持当前周期".into());
    }
    let symbol = format!("{market}{code}");
    if source == "eastmoney" {
        let secid = if market == "sh" { "1" } else { "0" };
        let klt = if period == "day" { "101" } else { period };
        let bars = source_bar_limit(source, period, limit);
        return Ok(vec![format!(
            "https://push2his.eastmoney.com/api/qt/stock/kline/get?fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ut=7eea3edcaed734bea9cbfc24409ed989&klt={klt}&fqt=1&secid={secid}.{code}&beg=0&end=20500000&lmt={bars}"
        )]);
    }
    if source == "sina" {
        let bars = source_bar_limit(source, period, limit);
        let jsonp_limit = bars.min(SINA_JSONP_LIMIT);
        let jsonp = format!(
            "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20tke{period}=/CN_MarketDataService.getKLineData?symbol={symbol}&scale={period}&ma=no&datalen={jsonp_limit}"
        );
        if period == "1" {
            return Ok(vec![jsonp]);
        }
        return Ok(vec![
            format!(
                "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol={symbol}&scale={period}&ma=no&datalen={bars}"
            ),
            jsonp,
        ]);
    }
    let bars = source_bar_limit(source, period, limit);
    if period == "day" {
        Ok(vec![
            format!(
                "https://ifzq.gtimg.cn/appstock/app/fqkline/get?param={symbol},day,,,{bars},qfq"
            ),
            format!(
                "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={symbol},day,,,{bars},qfq"
            ),
        ])
    } else {
        Ok(vec![format!(
            "https://ifzq.gtimg.cn/appstock/app/kline/mkline?param={symbol},m{period},,{bars}"
        )])
    }
}

async fn read_body(response: &mut reqwest::Response) -> Result<String, String> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取K线数据失败")? {
        if data.len() + chunk.len() > MAX_BODY {
            return Err("K线响应过大".into());
        }
        data.extend_from_slice(&chunk);
    }
    String::from_utf8(data).map_err(|_| "K线文字编码异常".into())
}

async fn fetch_url(client: &reqwest::Client, url: &str, referer: &str) -> Result<String, String> {
    let mut last = "网络请求失败".to_string();
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let sent = client
            .get(url)
            .header("Referer", referer)
            .header("Accept", "*/*")
            .header("User-Agent", BROWSER_UA)
            .timeout(Duration::from_secs(8))
            .send()
            .await;
        let mut response = match sent {
            Ok(response) => response,
            Err(error) => {
                last = if error.is_timeout() {
                    "等待数据超时".into()
                } else {
                    "网络连接失败".into()
                };
                continue;
            }
        };
        if !response.status().is_success() {
            last = format!("HTTP {}", response.status().as_u16());
            continue;
        }
        match read_body(&mut response).await {
            Ok(text) if !text.trim().is_empty() => return Ok(text),
            Ok(_) => last = "响应为空".into(),
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// Fetch one source's raw K-line payload. The webview cannot read Sina because
/// that host omits CORS headers; the native client is not subject to that limit.
#[tauri::command]
pub async fn fetch_kline(
    client: tauri::State<'_, reqwest::Client>,
    source: String,
    market: String,
    code: String,
    period: String,
    limit: Option<u32>,
) -> Result<String, String> {
    if !crate::valid_symbol(&market, &code) {
        return Err("证券代码无效".into());
    }
    if let Some(value) = limit {
        if value < 1 || value > 10000 {
            return Err("K线长度无效".into());
        }
    }
    let urls = upstream_urls(&source, &market, &code, &period, limit)?;
    let mut errors = Vec::new();
    for url in urls {
        match fetch_url(&client, &url, referer(&source)).await {
            Ok(text) => return Ok(text),
            Err(error) => errors.push(error),
        }
    }
    Err(errors.join(" / ").if_empty("K线获取失败"))
}

trait IfEmpty {
    fn if_empty(self, fallback: &str) -> String;
}

impl IfEmpty for String {
    fn if_empty(self, fallback: &str) -> String {
        if self.is_empty() {
            fallback.to_string()
        } else {
            self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{supported, upstream_urls};

    #[test]
    fn builds_validated_upstream_urls() {
        assert!(supported("sina", "15"));
        assert!(!supported("sina", "day"));
        assert!(!supported("eastmoney", "1"));
        let sina = upstream_urls("sina", "sh", "600519", "15", None).unwrap();
        assert!(sina[0].contains("money.finance.sina.com.cn"));
        assert!(sina[0].contains("datalen=10000"));
        assert!(sina[1].contains("quotes.sina.cn"));
        assert!(sina[1].contains("datalen=1970"));
        let sina_minute = upstream_urls("sina", "sh", "600519", "1", None).unwrap();
        assert_eq!(sina_minute.len(), 1);
        assert!(sina_minute[0].contains("datalen=1970"));
        let east = upstream_urls("eastmoney", "sz", "000001", "day", None).unwrap();
        assert!(east[0].contains("klt=101"));
        assert!(east[0].contains("lmt=100000"));
        assert!(east[0].contains("secid=0.000001"));
        let tencent = upstream_urls("tencent", "sh", "600519", "5", None).unwrap();
        assert!(tencent[0].contains("m5,,800"));
        let daily = upstream_urls("tencent", "sh", "600519", "day", None).unwrap();
        assert!(daily[0].starts_with("https://ifzq.gtimg.cn/"));
        assert!(daily[0].contains(",day,,,800,qfq"));
        assert!(daily[1].contains("web.ifzq.gtimg.cn"));
        assert!(upstream_urls("eastmoney", "sh", "600519", "1", None).is_err());
        let latest = upstream_urls("tencent", "sh", "600519", "5", Some(1)).unwrap();
        assert!(latest[0].contains("m5,,1"));
    }
}
