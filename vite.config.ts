import { defineConfig, type Plugin } from "vitest/config";
import vue from "@vitejs/plugin-vue";
import {
  isKlinePeriod,
  klineReferer,
  klineUpstreamUrls,
  sourceSupportsPeriod,
  type KlinePeriod,
  type KlineSource,
} from "./src/klineSources";

const KLINE_HEADERS = {
  Accept: "*/*",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
};

async function fetchUpstream(url: string, referer: string): Promise<string> {
  let last = "上游请求失败";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      const response = await fetch(url, {
        headers: { ...KLINE_HEADERS, Referer: referer },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        last = `上游返回 HTTP ${response.status}`;
        continue;
      }
      const text = await response.text();
      if (!text.trim()) {
        last = "上游响应为空";
        continue;
      }
      return text;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(last);
}

/**
 * Browser previews may be isolated from external hosts. Route kline requests
 * through the dev server (same origin) so the UI works without CORS/network
 * exceptions; production Tauri builds still fetch the upstream directly.
 */
function klineDevProxy(): Plugin {
  const sources = ["eastmoney", "sina", "tencent"];
  return {
    name: "kline-dev-proxy",
    configureServer(server) {
      server.middlewares.use("/api/kline", async (req, res) => {
        const url = new URL(req.url ?? "", "http://localhost");
        const symbol = url.searchParams.get("symbol") ?? "";
        const period = url.searchParams.get("period") ?? "5";
        const rawSource = url.searchParams.get("source") ?? "tencent";
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit == null || rawLimit === "" ? undefined : Number(rawLimit);
        const send = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify(body));
        };
        if (
          !/^(sh|sz)\d{6}$/.test(symbol) ||
          !isKlinePeriod(period) ||
          !sources.includes(rawSource) ||
          !sourceSupportsPeriod(rawSource as KlineSource, period as KlinePeriod) ||
          (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > 10000))
        ) {
          send(400, { code: 1, msg: "无效的证券代码、周期或数据源" });
          return;
        }
        const source = rawSource as KlineSource;
        const upstreams = klineUpstreamUrls(
          source,
          symbol.slice(0, 2),
          symbol.slice(2),
          period as KlinePeriod,
          limit,
        );
        const errors: string[] = [];
        for (const upstream of upstreams) {
          try {
            const text = await fetchUpstream(upstream, klineReferer(source));
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end(text);
            return;
          } catch (e) {
            errors.push(e instanceof Error ? e.message : String(e));
          }
        }
        send(502, { code: 1, msg: errors.join(" / ") || "上游请求失败" });
      });
    },
  };
}

export default defineConfig({
  plugins: [vue(), klineDevProxy()],
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  clearScreen: false,
  test: { environment: "jsdom", include: ["src/**/*.test.ts"] },
});
