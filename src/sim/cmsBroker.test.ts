import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCmsXtradeHeaders,
  cmsCancelOrder,
  cmsPlaceOrder,
  cmsQueryCapitalAndHolding,
  cmsQueryCancelableOrders,
  defaultCmsBrokerConfig,
  extractCmsToken,
  extractSetCookieNames,
  extractSmsVerificationCode,
  formatBrokerHeaderBadge,
  getCmsConnectionStatus,
  mergeCookieHeader,
  recognizeCmsCaptcha,
  resolveCmsMarket,
  solveCaptchaMath,
} from "./cmsBroker";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cmsBroker cookie, headers & market helpers", () => {
  it("extracts cms1 ticket and merges Set-Cookie updates", () => {
    const base = "foo=1; cms1=old_ticket; bar=2";
    expect(extractCmsToken(base)).toBe("old_ticket");
    const merged = mergeCookieHeader(base, [
      "cms1=new_ticket; Path=/; HttpOnly",
      "app-ba=abc123; Path=/",
    ]);
    expect(extractCmsToken(merged)).toBe("new_ticket");
    expect(merged).toContain("app-ba=abc123");
    expect(merged).toContain("foo=1");
  });

  it("includes matching sec-ch-ua, cms-sso-act and cms1 token in t.cmschina.com headers", () => {
    const headers = buildCmsXtradeHeaders("cms1=my_ticket_123; sso=abc", {
      fundAccount: "0012345678",
      userAgent: "Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36",
    });
    expect(headers["cms-sso-act"]).toBe("0012345678");
    expect(headers["cms-sso-token"]).toBe("my_ticket_123");
    expect(headers["sec-ch-ua"]).toContain('v="159"');
    expect(headers["Origin"]).toBe("https://t.cmschina.com");
  });

  it("maps sh/sz securityId to scdm, tdxMarket (SH=1, SZ=0) and gdzh", () => {
    const cfg = { shGdzh: "A123456789", szGdzh: "0123456789" };
    expect(resolveCmsMarket("sh600519", cfg)).toEqual({
      zqdm: "600519",
      scdm: 1,
      tdxMarket: "1",
      gdzh: "A123456789",
    });
    expect(resolveCmsMarket("sz000001", cfg)).toEqual({
      zqdm: "000001",
      scdm: 2,
      tdxMarket: "0",
      gdzh: "0123456789",
    });
    expect(() => resolveCmsMarket("sh600519", { shGdzh: "", szGdzh: "0123" })).toThrow(
      "请先填写上海股东账号",
    );
  });

  it("solves arithmetic captcha strings for +, -, *, / and fallback sum", () => {
    expect(solveCaptchaMath("6 + 7 = ?")).toBe("13");
    expect(solveCaptchaMath("6+7=7?")).toBe("13");
    expect(solveCaptchaMath("9 - 4 =")).toBe("5");
    expect(solveCaptchaMath("3 × 8 = ?")).toBe("24");
    expect(solveCaptchaMath("12 ÷ 3 = ?")).toBe("4");
    expect(solveCaptchaMath("5 9")).toBe("14");
    expect(solveCaptchaMath("AB3K")).toBe("AB3K");
  });

  it("recognizes captcha via free local OCR without any Baidu API keys", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ rawText: "6+7=7?" }), { status: 200 }),
    );
    const res = await recognizeCmsCaptcha(
      { baiduOcrApiKey: "", baiduOcrSecretKey: "" },
      "data:image/png;base64,AAAA",
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/broker/local-ocr",
      expect.objectContaining({ method: "POST" }),
    );
    expect(res).toEqual({ rawText: "6+7=7?", answer: "13" });
  });

  it("extracts 4-6 digit SMS verification codes without mistaking phone numbers", () => {
    expect(
      extractSmsVerificationCode("【招商证券】您尾号13800138000的登录验证码为582914，5分钟内有效。"),
    ).toBe("582914");
    expect(extractSmsVerificationCode("动态密码：394812（请勿泄露）")).toBe("394812");
    expect(extractSmsVerificationCode("619205")).toBe("619205");
    expect(extractSetCookieNames(["app-ba=v1; Path=/", "cms1=v2; HttpOnly"])).toEqual([
      "app-ba",
      "cms1",
    ]);
    expect(
      formatBrokerHeaderBadge(false, {
        enabled: false,
        connected: false,
        brokerName: "招商证券",
        fundAccount: "",
      }),
    ).toBe("浏览器预览 · 不连接券商账户");
    expect(
      formatBrokerHeaderBadge(false, {
        enabled: true,
        connected: true,
        brokerName: "招商证券",
        fundAccount: "0070623255",
      }),
    ).toBe("浏览器预览 · 招商证券(3255) 已连接券商账户");
    expect(
      formatBrokerHeaderBadge(false, {
        enabled: true,
        connected: false,
        brokerName: "招商证券",
        fundAccount: "",
      }),
    ).toBe("浏览器预览 · 招商证券 待连接");
  });
});

describe("cmsBroker order & account requests (t.cmschina.com)", () => {
  it("enforces switches and quantity checks before sending network requests", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const cfg = {
      ...defaultCmsBrokerConfig(),
      enabled: false,
      shGdzh: "A111",
      cookie: "cms1=tok1; sso=s1",
    };
    const r1 = await cmsPlaceOrder(cfg, {
      side: "buy",
      securityId: "sh600519",
      price: "100.5",
      quantity: "100",
    });
    expect(r1.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const r2 = await cmsPlaceOrder(
      { ...cfg, enabled: true, buyEnabled: false },
      { side: "buy", securityId: "sh600519", price: "100.5", quantity: "100" },
    );
    expect(r2.ok).toBe(false);
    expect(r2.message).toContain("买入开关");

    const r3 = await cmsPlaceOrder(
      { ...cfg, enabled: true },
      { side: "buy", securityId: "sh600519", price: "100.5", quantity: "150" },
    );
    expect(r3.ok).toBe(false);
    expect(r3.message).toContain("100 的正整数倍");
  });

  it("runs getStockInfo -> getMaxWtNew -> orderForWeb and parses entrustNo", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({ code: "0", content: [{ stockCode: "000001", tdxMarket: "0" }] }),
            setCookies: ["app-ba=s1; Path=/"],
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({ code: "0", content: { enableAmount: "1000" } }),
            setCookies: ["app-ba=s2; Path=/"],
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({
              code: "0",
              content: { entrustNo: "889900" },
            }),
            setCookies: ["app-ba=s3; Path=/"],
          }),
          { status: 200 },
        ),
      );
    const cfg = {
      ...defaultCmsBrokerConfig(),
      enabled: true,
      simulateBeforeOrder: true,
      fundAccount: "0012345678",
      szGdzh: "0111222333",
      cookie: "cms1=ticket1; sso=sso1",
    };
    const res = await cmsPlaceOrder(
      cfg,
      {
        side: "sell",
        securityId: "sz000001",
        price: "12.345",
        quantity: "200",
      },
      async () => {},
    );
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const finalReq = JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body ?? "{}")) as {
      url?: string;
      body?: string;
    };
    expect(finalReq.url).toContain("/commonstock/orderForWeb");
    const orderPayload = JSON.parse(finalReq.body || "{}") as Record<string, string>;
    expect(orderPayload.mmbz).toBe("1");
    expect(orderPayload.tdxMarket).toBe("0");
    expect(orderPayload.entrustAmount).toBe("200");
    expect(orderPayload.entrustPrice).toBe("12.35");
    expect(orderPayload.stockAccount).toBe("0111222333");
    expect(orderPayload.stockCode).toBe("000001");
    expect(res.ok).toBe(true);
    expect(res.entrustNo).toBe("889900");
    expect(res.updatedCookie).toContain("app-ba=s3");
    expect(res.refreshedCookieKeys).toEqual(["app-ba"]);
  });

  it("queries new capital/holding and auto-fills fundAccount & sh/sz gdzh", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({
              success: true,
              code: "000000",
              content: {
                khh: "0099887766",
                zjlist: [{ ky: "50000.00", zc: "120000.00", ye: "52000.00", kq: "48000.00" }],
                holding: [{ zqdm: "600519", sz: "70000.00", fdyk: "5000.00" }],
              },
            }),
            setCookies: [],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({
              code: "0",
              content: [
                { exchangeType: "1", stockAccount: "A111111111" },
                { exchangeType: "2", stockAccount: "0222222222" },
              ],
            }),
            setCookies: [],
          }),
          { status: 200 },
        ),
      );
    const res = await cmsQueryCapitalAndHolding({
      ...defaultCmsBrokerConfig(),
      cookie: "cms1=tok1; sso=s1",
    });
    expect(res.ok).toBe(true);
    expect(res.availableCash).toBe("50000.00");
    expect(res.totalAsset).toBe("120000.00");
    expect(res.fundBalance).toBe("52000.00");
    expect(res.withdrawableCash).toBe("48000.00");
    expect(res.marketValue).toBe("70000.00");
    expect(res.floatingProfit).toBe("5000.00");
    expect(res.floatingProfitPercent).toBe("7.69");
    expect(res.holdingsCount).toBe(1);
    expect(res.fundAccount).toBe("0099887766");
    expect(res.shGdzh).toBe("A111111111");
    expect(res.szGdzh).toBe("0222222222");
    expect(getCmsConnectionStatus().accountSummary?.totalAsset).toBe("120000.00");
    expect(getCmsConnectionStatus().accountSummary?.marketValue).toBe("70000.00");
  });

  it("queries cancelable orders and cancels by scdm + hth", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({
              success: true,
              content: [{ hth: "667788", scdm: "1", zqdm: "600519", wtsl: "100" }],
            }),
            setCookies: [],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 200,
            body: JSON.stringify({ success: true, code: "000000", message: "撤单已提交" }),
            setCookies: ["app-ba=cancel_ck; Path=/"],
          }),
          { status: 200 },
        ),
      );
    const cfg = {
      ...defaultCmsBrokerConfig(),
      enabled: true,
      cookie: "cms1=t1; sso=s1; cms_token=jy1",
    };
    const list = await cmsQueryCancelableOrders(cfg);
    expect(list.ok).toBe(true);
    expect(list.rows).toHaveLength(1);
    const cancel = await cmsCancelOrder(cfg, { scdm: "1", hth: "667788" });
    const cancelReq = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body ?? "{}")) as {
      headers?: Record<string, string>;
      body?: string;
    };
    expect(cancelReq.headers?.["Content-Type"]).toBe("application/json");
    expect(JSON.parse(cancelReq.body || "{}")).toEqual({
      scdm: "1",
      hth: "667788",
      jytoken: "jy1",
    });
    expect(cancel.ok).toBe(true);
    expect(cancel.updatedCookie).toContain("app-ba=cancel_ck");
    expect(cancel.refreshedCookieKeys).toEqual(["app-ba"]);
  });
});
