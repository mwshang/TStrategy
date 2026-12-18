import { invoke, isTauri } from "@tauri-apps/api/core";

export interface TradeEmailConfig {
  enabled: boolean;
  smtpHost: string;
  smtpPort: number;
  from: string;
  to: string;
  authCode: string;
}

export interface OpenTradeEmailPayload {
  securityId: string;
  securityName: string;
  periodLabel: string;
  type: "forward" | "reverse";
  quantity: string;
  openTime: string;
  openPrice: string;
  takeProfitPrice: string | null;
  stopLossPrice: string | null;
  reason: string;
}

const EMAIL_CONFIG_KEY = "t-calculator.autotrade.email.v1";

export function defaultTradeEmailConfig(): TradeEmailConfig {
  return {
    enabled: false,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    from: "",
    to: "",
    authCode: "",
  };
}

export function loadTradeEmailConfig(): TradeEmailConfig {
  const base = defaultTradeEmailConfig();
  try {
    const raw = localStorage.getItem(EMAIL_CONFIG_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<TradeEmailConfig>;
    return {
      enabled: Boolean(parsed.enabled),
      smtpHost:
        typeof parsed.smtpHost === "string" && parsed.smtpHost.trim()
          ? parsed.smtpHost.trim()
          : base.smtpHost,
      smtpPort:
        typeof parsed.smtpPort === "number" && Number.isFinite(parsed.smtpPort) && parsed.smtpPort > 0
          ? Math.round(parsed.smtpPort)
          : base.smtpPort,
      from: typeof parsed.from === "string" ? parsed.from.trim() : "",
      to: typeof parsed.to === "string" ? parsed.to.trim() : "",
      authCode: typeof parsed.authCode === "string" ? parsed.authCode.trim() : "",
    };
  } catch {
    return base;
  }
}

export function saveTradeEmailConfig(config: TradeEmailConfig): void {
  try {
    localStorage.setItem(EMAIL_CONFIG_KEY, JSON.stringify(config));
  } catch {
    /* 本机存储不可用时静默跳过。 */
  }
}

export function formatOpenTradeEmail(payload: OpenTradeEmailPayload): {
  subject: string;
  body: string;
} {
  const dir = payload.type === "forward" ? "正T买入" : "反T卖出";
  const subject = `[T刻实时开仓] ${payload.securityName}(${payload.securityId}) ${dir} ${payload.openPrice}`;
  const lines = [
    `证券：${payload.securityName} (${payload.securityId})`,
    `K线周期：${payload.periodLabel}`,
    `方向：${dir}`,
    `开仓时间：${payload.openTime}`,
    `开仓价：${payload.openPrice}`,
    `数量：${payload.quantity}`,
    `止盈价：${payload.takeProfitPrice || "未设置"}`,
    `止损价：${payload.stopLossPrice || "未设置"}`,
    `开仓理由：${payload.reason || "—"}`,
  ];
  return { subject, body: lines.join("\n") };
}

export function openTradeEmailKey(
  securityId: string,
  period: string,
  openTime: string,
  openPrice: string,
  type: "forward" | "reverse",
): string {
  return `${securityId}|${period}|${type}|${openTime}|${openPrice}`;
}

export async function sendTradeEmail(
  config: TradeEmailConfig,
  subject: string,
  body: string,
): Promise<void> {
  const from = config.from.trim();
  const to = (config.to.trim() || from).trim();
  const authCode = config.authCode.trim();
  const smtpHost = config.smtpHost.trim() || "smtp.163.com";
  const smtpPort = Number(config.smtpPort) || 465;
  if (!from) throw new Error("请先填写发件邮箱");
  if (!authCode) throw new Error("请先填写邮箱授权码");
  const request = { smtpHost, smtpPort, from, to, authCode, subject, body };
  if (isTauri()) {
    await invoke("send_trade_email", { request });
    return;
  }
  const response = await fetch("/api/send-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(text || `邮件发送失败（HTTP ${response.status}）`);
  }
}
