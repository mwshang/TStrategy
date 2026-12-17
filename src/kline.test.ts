import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearKlineFetchCache,
  fetchKline,
  fetchKlineWithSource,
  isKlinePeriod,
  klinePeriodLabel,
  klineRequestUrls,
  lastSessionComplete,
  latestSession,
  parseMinuteKline,
  sessionEndIndices,
  splitByTradingDay,
} from "./kline";
import {
  klineSourceOrder,
  klineUpstreamUrl,
  klineUpstreamUrls,
  parseKlinePayload,
  sourceSupportsPeriod,
} from "./klineSources";

const symbol = "sh600519";

beforeEach(() => clearKlineFetchCache());

describe("K线周期", () => {
  it("识别全部支持的周期", () => {
    for (const p of ["1", "5", "15", "30", "60", "day"])
      expect(isKlinePeriod(p)).toBe(true);
    expect(isKlinePeriod("3")).toBe(false);
    expect(isKlinePeriod("week")).toBe(false);
  });

  it("周期标签可读", () => {
    expect(klinePeriodLabel("5")).toBe("5分钟");
    expect(klinePeriodLabel("day")).toBe("日线");
  });

  it("解析腾讯真实结构的5分钟K线为收盘价序列", () => {
    const payload = {
      code: 0,
      data: {
        [symbol]: {
          qt: {},
          prec: "1542",
          m5: [
            ["202612141105", "1549.53", "1547.23", "1549.88", "1546.0", "476.0", {}, "0.38"],
            ["202612141110", "1546.24", "1547.55", "1548.72", "1546.0", "276.0", {}, "0.22"],
          ],
        },
      },
    };
    const points = parseMinuteKline(payload, symbol, "5");
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ time: "2026/12/14 11:05", price: "1547.23", high: "1549.88", low: "1546" });
    expect(points[1]).toMatchObject({ time: "2026/12/14 11:10", price: "1547.55", high: "1548.72", low: "1546" });
    expect(Number(points[1].volume)).toBeGreaterThan(Number(points[0].volume));
    expect(points[1].amount).not.toBe("0.00");
  });

  it("日线用 qfqday 字段并格式化日期", () => {
    const payload = {
      code: 0,
      data: {
        [symbol]: {
          qfqday: [
            ["2026-12-11", "1540", "1545", "1550", "1538", "1000"],
            ["2026-12-14", "1545", "1548.7", "1549.89", "1533.01", "16749"],
          ],
        },
      },
    };
    const points = parseMinuteKline(payload, symbol, "day");
    expect(points[0]).toMatchObject({ time: "2026/12/11", price: "1545" });
    expect(points[1].price).toBe("1548.7");
  });

  it("多日序列按交易日分组，取最近一日且成交量每日重置", () => {
    const payload = {
      code: 0,
      data: {
        [symbol]: {
          m5: [
            ["202612131405", "10", "10.1", "10.2", "9.9", "100"],
            ["202612131410", "10.1", "10.2", "10.3", "10", "200"],
            ["202612141005", "10.5", "10.6", "10.7", "10.4", "150"],
            ["202612141010", "10.6", "10.5", "10.8", "10.3", "250"],
          ],
        },
      },
    };
    const all = parseMinuteKline(payload, symbol, "5");
    const sessions = splitByTradingDay(all);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toHaveLength(2);
    expect(sessions[1]).toHaveLength(2);
    expect(Number(sessions[1][0].volume)).toBe(150);
    const latest = latestSession(all);
    expect(latest[0].time).toBe("2026/12/14 10:05");
    expect(latest).toHaveLength(2);
  });

  it("服务异常、空数据、脏数据都会抛出可读错误", () => {
    expect(() => parseMinuteKline({ code: -1 }, symbol, "5")).toThrow("行情服务返回异常");
    expect(() => parseMinuteKline({ code: 0, data: {} }, symbol, "5")).toThrow("暂无K线数据");
    expect(() =>
      parseMinuteKline({ code: 0, data: { [symbol]: { m5: [] } } }, symbol, "5"),
    ).toThrow("暂无K线数据");
    expect(() =>
      parseMinuteKline(
        { code: 0, data: { [symbol]: { m5: [["bad", "x", "y", "z", "w", "q"]] } } },
        symbol,
        "5",
      ),
    ).toThrow("格式异常");
  });

  it("三个数据源的周期能力互补", () => {
    expect(sourceSupportsPeriod("eastmoney", "1")).toBe(false);
    expect(sourceSupportsPeriod("eastmoney", "15")).toBe(true);
    expect(sourceSupportsPeriod("sina", "day")).toBe(false);
    expect(sourceSupportsPeriod("sina", "1")).toBe(true);
    expect(sourceSupportsPeriod("tencent", "day")).toBe(true);
  });

  it("东方财富K线按真实返回结构解析，成交额用接口原值", () => {
    const text = JSON.stringify({
      rc: 0,
      data: {
        klines: [
          "2026-12-14 10:45,10,10.2,10.3,10.1,100,102000.00,1,1,0.2,0",
          "2026-12-14 11:00,10.2,10.4,10.5,10.1,200,208000.00,1,1,0.2,0",
        ],
      },
    });
    const points = parseKlinePayload("eastmoney", text, symbol, "15");
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ time: "2026/12/14 10:45", price: "10.2", high: "10.3", low: "10.1", open: "10", barVolume: "100", barAmount: "102000.00", volume: "100", amount: "102000.00" });
    expect(points[1]).toMatchObject({ price: "10.4", open: "10.2", barVolume: "200", volume: "300", amount: "310000.00" });
  });

  it("新浪JSONP按文本解析，成交量从股换算为手", () => {
    const text =
      "/*<script>location.href='//sina.com';</script>*/\n" +
      'var _x=([{"day":"2026-12-14 10:45:00","open":"10","high":"10.3",' +
      '"low":"10.1","close":"10.2","volume":"10000","amount":"102000"}]);';
    const points = parseKlinePayload("sina", text, symbol, "15");
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ time: "2026/12/14 10:45", price: "10.2", high: "10.3", low: "10.1", volume: "100", amount: "102000.00" });
    const plain = parseKlinePayload(
      "sina",
      '[{"day":"2026-12-14 10:45:00","open":"10","high":"10.3","low":"10.1","close":"10.2","volume":"10000","amount":"102000"}]',
      symbol,
      "15",
    );
    expect(plain[0]).toMatchObject({ time: "2026/12/14 10:45", price: "10.2", volume: "100" });
  });

  it("生成各源上游地址并按环境排列同源代理", () => {
    expect(klineUpstreamUrl("tencent", "sh", "600519", "5")).toContain("m5,,800");
    expect(klineUpstreamUrl("tencent", "sh", "600519", "day")).toContain(
      "https://ifzq.gtimg.cn/appstock/app/fqkline/get",
    );
    expect(klineUpstreamUrl("tencent", "sh", "600519", "day")).toContain(",day,,,800,qfq");
    expect(klineUpstreamUrls("tencent", "sh", "600519", "day")[1]).toContain("web.ifzq.gtimg.cn");
    expect(klineUpstreamUrl("eastmoney", "sh", "600519", "15")).toContain("klt=15&fqt=1&secid=1.600519");
    expect(klineUpstreamUrl("eastmoney", "sh", "600519", "15")).toContain("lmt=100000");
    expect(klineUpstreamUrl("eastmoney", "sz", "000001", "5")).toContain("secid=0.000001");
    expect(klineUpstreamUrl("sina", "sh", "600519", "1")).toContain("datalen=1970");
    expect(klineUpstreamUrls("sina", "sh", "600519", "1")).toHaveLength(1);
    expect(klineUpstreamUrl("sina", "sh", "600519", "15")).toContain("money.finance.sina.com.cn");
    expect(klineUpstreamUrl("sina", "sh", "600519", "15")).toContain("datalen=10000");
    expect(klineUpstreamUrls("sina", "sh", "600519", "15")[1]).toContain("datalen=1970");
    expect(klineSourceOrder("sina")).toEqual(["sina", "eastmoney", "tencent"]);
    expect(klineSourceOrder("auto")).toEqual(["eastmoney", "sina", "tencent"]);
    expect(klineRequestUrls("tencent", "sh", "600519", "5", true)).toEqual([
      "/api/kline?source=tencent&symbol=sh600519&period=5",
      ...klineUpstreamUrls("tencent", "sh", "600519", "5"),
    ]);
    expect(klineUpstreamUrl("eastmoney", "sh", "600519", "15", 1000)).toContain("lmt=1000");
    expect(klineUpstreamUrl("tencent", "sh", "600519", "5", 1000)).toContain("m5,,800");
    expect(klineRequestUrls("tencent", "sh", "600519", "5", true, 1)[0]).toContain("limit=1");
    expect(klineRequestUrls("sina", "sh", "600519", "5", false)).toEqual(
      klineUpstreamUrls("sina", "sh", "600519", "5"),
    );
  });

  it("单源某个地址失败时自动尝试下一个", async () => {
    const payload = {
      code: 0,
      data: { [symbol]: { m5: [["202612141405", "10", "10.2", "10.3", "10.1", "100"]] } },
    };
    const calls: string[] = [];
    const fakeFetch = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.startsWith("/api/")) throw new TypeError("Failed to fetch");
      return { ok: true, text: async () => JSON.stringify(payload) } as Response;
    });
    vi.stubGlobal("fetch", fakeFetch);
    try {
      vi.stubEnv("DEV", true);
      const points = await fetchKline("sh", "600519", "5", { sources: ["tencent"] });
      expect(points).toHaveLength(1);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("/api/kline");
      expect(calls[1]).toContain("ifzq.gtimg.cn");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("腾讯失败时自动切换到新浪，并报告实际数据源", async () => {
    const sinaText =
      'var _x=([{"day":"2026-12-14 10:45:00","open":"10","high":"10.3",' +
      '"low":"10.1","close":"10.2","volume":"10000","amount":"102000"}]);';
    const calls: string[] = [];
    const fakeFetch = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("push2his") || url.includes("ifzq") || url.includes("money.finance.sina.com.cn"))
        throw new TypeError("Failed to fetch");
      return { ok: true, text: async () => sinaText } as Response;
    });
    vi.stubGlobal("fetch", fakeFetch);
    try {
      vi.stubEnv("DEV", false);
      const result = await fetchKlineWithSource("sh", "600519", "5");
      expect(result.source).toBe("sina");
      expect(result.points).toHaveLength(1);
      expect(calls[0]).toContain("push2his.eastmoney.com");
      expect(calls[1]).toContain("money.finance.sina.com.cn");
      expect(calls[2]).toContain("quotes.sina.cn");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("报告完整数据范围与实际使用的最后交易日", async () => {
    const rows = [
      { day: "2026-12-11 10:45:00", close: "10", volume: "10000", amount: "100000" },
      { day: "2026-12-11 11:00:00", close: "10.1", volume: "12000", amount: "121200" },
      { day: "2026-12-14 09:45:00", close: "10.2", volume: "9000", amount: "91800" },
      { day: "2026-12-14 10:00:00", close: "10.3", volume: "8000", amount: "82400" },
    ];
    const text = `var _x=(${JSON.stringify(rows)});`;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => text }) as Response));
    try {
      vi.stubEnv("DEV", false);
      const result = await fetchKlineWithSource("sh", "600519", "5");
      expect(result.window.totalBars).toBe(4);
      expect(result.window.sessions).toBe(2);
      expect(result.window.usedBars).toBe(2);
      expect(result.window.from).toContain("12/11");
      expect(result.window.usedFrom).toContain("12/14");
      expect(result.window.seedTime).toContain("12/11");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("计算各交易日末根的全局索引", () => {
    expect(
      sessionEndIndices([
        { time: "12/11 14:45", price: "10" },
        { time: "12/11 15:00", price: "10.1" },
        { time: "12/14 09:45", price: "10.2" },
        { time: "12/14 10:00", price: "10.3" },
        { time: "12/14 10:15", price: "10.4" },
      ]),
    ).toEqual([1, 4]);
  });

  it("allSessions 模式返回全部交易日并给出每日收盘边界", async () => {
    const rows = [
      { day: "2026-12-11 10:45:00", close: "10", volume: "10000", amount: "100000" },
      { day: "2026-12-11 11:00:00", close: "10.1", volume: "12000", amount: "121200" },
      { day: "2026-12-14 09:45:00", close: "10.2", volume: "9000", amount: "91800" },
      { day: "2026-12-14 10:00:00", close: "10.3", volume: "8000", amount: "82400" },
    ];
    const text = `var _x=(${JSON.stringify(rows)});`;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => text }) as Response));
    try {
      vi.stubEnv("DEV", false);
      const result = await fetchKlineWithSource("sh", "600519", "5", { allSessions: true });
      expect(result.points).toHaveLength(4);
      expect(result.window.usedBars).toBe(4);
      expect(result.window.usedSessions).toBe(2);
      expect(result.window.sessionEnds).toEqual([1]);
      expect(result.window.usedFrom).toContain("12/11");
      expect(result.window.usedTo).toContain("12/14");
      expect(result.window.lastSessionComplete).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("第一次按设定长度取回，之后只取最新一根并合并", async () => {
    const first = [
      { day: "2026-12-14 09:45:00", open: "10", high: "10.1", low: "9.9", close: "10", volume: "10000", amount: "100000" },
      { day: "2026-12-14 10:00:00", open: "10", high: "10.2", low: "10", close: "10.1", volume: "8000", amount: "80800" },
    ];
    const latest = [
      { day: "2026-12-14 10:00:00", open: "10", high: "10.3", low: "10", close: "10.2", volume: "9000", amount: "91800" },
    ];
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        const rows = /(?:datalen|limit)=1(?:&|$)/.test(url) ? latest : first;
        return { ok: true, text: async () => `var _x=(${JSON.stringify(rows)});` } as Response;
      }),
    );
    try {
      vi.stubEnv("DEV", false);
      const initial = await fetchKlineWithSource("sh", "600519", "5", {
        allSessions: true,
        sources: ["sina"],
        limit: 1000,
      });
      expect(initial.points).toHaveLength(2);
      expect(calls[0]).toContain("datalen=1000");
      const refreshed = await fetchKlineWithSource("sh", "600519", "5", {
        allSessions: true,
        sources: ["sina"],
        limit: 1000,
      });
      expect(calls.at(-1)).toContain("datalen=1");
      expect(refreshed.points).toHaveLength(2);
      expect(refreshed.points[1]).toMatchObject({ price: "10.2", high: "10.3", barVolume: "90" });
      expect(refreshed.points[1].volume).toBe("190");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("当日已收盘（末根15:00）才算完整交易日，盘中数据视为未收盘", () => {
    const intraday = [
      { time: "12/14 09:45", price: "10" },
      { time: "12/14 10:00", price: "10.1" },
      { time: "12/14 10:15", price: "10.2" },
    ];
    expect(lastSessionComplete(intraday, "15")).toBe(false);
    expect(lastSessionComplete([{ time: "12/14", price: "10" }], "day")).toBe(true);
    const times = [
      "09:45", "10:00", "10:15", "10:30", "10:45", "11:00", "11:15", "11:30",
      "13:15", "13:30", "13:45", "14:00", "14:15", "14:30", "14:45", "15:00",
    ];
    const full = times.map((t) => ({ time: `12/14 ${t}`, price: "10" }));
    expect(full).toHaveLength(16);
    expect(lastSessionComplete(full, "15")).toBe(true);
  });
});
