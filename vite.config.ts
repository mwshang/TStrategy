import { defineConfig, type Plugin } from "vitest/config";
import vue from "@vitejs/plugin-vue";

/**
 * Browser previews may be isolated from external hosts. Route kline requests
 * through the dev server (same origin) so the UI works without CORS/network
 * exceptions; production Tauri builds still fetch the upstream directly.
 */
function klineDevProxy(): Plugin {
  const periods = new Set(["1", "5", "15", "30", "60", "day"]);
  return {
    name: "kline-dev-proxy",
    configureServer(server) {
      server.middlewares.use("/api/kline", async (req, res) => {
        const url = new URL(req.url ?? "", "http://localhost");
        const symbol = url.searchParams.get("symbol") ?? "";
        const period = url.searchParams.get("period") ?? "5";
        const send = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(JSON.stringify(body));
        };
        if (!/^(sh|sz)\d{6}$/.test(symbol) || !periods.has(period)) {
          send(400, { code: 1, msg: "无效的证券代码或周期" });
          return;
        }
        const upstream =
          period === "day"
            ? `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,320,qfq`
            : `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${symbol},m${period},,320`;
        try {
          const response = await fetch(upstream);
          if (!response.ok) {
            send(502, { code: 1, msg: `上游返回 HTTP ${response.status}` });
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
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
