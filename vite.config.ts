import { defineConfig, type Plugin } from "vitest/config";
import vue from "@vitejs/plugin-vue";
import {
  isKlinePeriod,
  klineUpstreamUrl,
  sourceSupportsPeriod,
  type KlinePeriod,
  type KlineSource,
} from "./src/klineSources";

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
          !sourceSupportsPeriod(rawSource as KlineSource, period as KlinePeriod)
        ) {
          send(400, { code: 1, msg: "无效的证券代码、周期或数据源" });
          return;
        }
        const source = rawSource as KlineSource;
        const upstream = klineUpstreamUrl(
          source,
          symbol.slice(0, 2),
          symbol.slice(2),
          period as KlinePeriod,
        );
        try {
          const response = await fetch(upstream);
          if (!response.ok) {
            send(502, { code: 1, msg: `上游返回 HTTP ${response.status}` });
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(await response.text());
        } catch (e) {
          send(502, { code: 1, msg: e instanceof Error ? e.message : String(e) });
        }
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
