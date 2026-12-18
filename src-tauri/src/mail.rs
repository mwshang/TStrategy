use lettre::{
    message::header::ContentType,
    transport::smtp::authentication::Credentials,
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendEmailRequest {
    pub smtp_host: String,
    pub smtp_port: u16,
    pub from: String,
    pub to: String,
    pub auth_code: String,
    pub subject: String,
    pub body: String,
}

#[tauri::command]
pub async fn send_trade_email(request: SendEmailRequest) -> Result<(), String> {
    let from = request
        .from
        .trim()
        .parse()
        .map_err(|_| "发件邮箱格式无效".to_string())?;
    let to = request
        .to
        .trim()
        .parse()
        .map_err(|_| "收件邮箱格式无效".to_string())?;
    let email = Message::builder()
        .from(from)
        .to(to)
        .subject(request.subject)
        .header(ContentType::TEXT_PLAIN)
        .body(request.body)
        .map_err(|e| format!("构造邮件失败：{e}"))?;

    let creds = Credentials::new(request.from.trim().to_string(), request.auth_code.trim().to_string());
    let host = request.smtp_host.trim();
    let mailer = if request.smtp_port == 465 {
        AsyncSmtpTransport::<Tokio1Executor>::relay(host)
            .map_err(|e| format!("连接 SMTP 失败：{e}"))?
            .port(request.smtp_port)
            .credentials(creds)
            .build()
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(host)
            .map_err(|e| format!("连接 SMTP 失败：{e}"))?
            .port(request.smtp_port)
            .credentials(creds)
            .build()
    };

    mailer
        .send(email)
        .await
        .map(|_| ())
        .map_err(|e| format!("发送邮件失败：{e}"))
}
