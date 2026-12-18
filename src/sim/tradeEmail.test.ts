import { beforeEach, describe, expect, it } from "vitest";
import {
  defaultTradeEmailConfig,
  formatOpenTradeEmail,
  loadTradeEmailConfig,
  openTradeEmailKey,
  saveTradeEmailConfig,
  sendTradeEmail,
} from "./tradeEmail";

describe("tradeEmail", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("默认使用 163 SMTP 且配置可持久化保存与读取", () => {
    expect(loadTradeEmailConfig()).toMatchObject({
      enabled: false,
      smtpHost: "smtp.163.com",
      smtpPort: 465,
    });
    saveTradeEmailConfig({
      enabled: true,
      smtpHost: "smtp.163.com",
      smtpPort: 465,
      from: "demo@163.com",
      to: "target@163.com",
      authCode: "secret-code",
    });
    expect(loadTradeEmailConfig()).toEqual({
      enabled: true,
      smtpHost: "smtp.163.com",
      smtpPort: 465,
      from: "demo@163.com",
      to: "target@163.com",
      authCode: "secret-code",
    });
  });

  it("格式化开仓邮件包含证券、开仓价、止盈价、止损价与开仓理由", () => {
    const mail = formatOpenTradeEmail({
      securityId: "sh600519",
      securityName: "贵州茅台",
      periodLabel: "15分钟",
      type: "forward",
      quantity: "100",
      openTime: "2026/12/18 09:42",
      openPrice: "1450.00",
      takeProfitPrice: "1479.00",
      stopLossPrice: "1435.50",
      reason: "组[涨跌幅 1.5]·正T买入",
    });
    expect(mail.subject).toContain("贵州茅台");
    expect(mail.subject).toContain("正T买入");
    expect(mail.subject).toContain("1450.00");
    expect(mail.body).toContain("开仓价：1450.00");
    expect(mail.body).toContain("止盈价：1479.00");
    expect(mail.body).toContain("止损价：1435.50");
    expect(mail.body).toContain("K线周期：15分钟");
  });

  it("去重键按证券、周期、方向、时间与开仓价区分，缺少发件人或授权码时拒绝发送", async () => {
    const k1 = openTradeEmailKey("sh600519", "15", "2026/12/18 09:42", "1450.00", "forward");
    const k2 = openTradeEmailKey("sh600519", "15", "2026/12/18 09:42", "1450.00", "reverse");
    expect(k1).not.toBe(k2);
    await expect(sendTradeEmail(defaultTradeEmailConfig(), "test", "body")).rejects.toThrow("发件邮箱");
  });
});
