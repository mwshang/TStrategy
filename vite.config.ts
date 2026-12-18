import tls from "node:tls";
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

async function sendSmtpTls(opts: {
  smtpHost: string;
  smtpPort: number;
  from: string;
  to: string;
  authCode: string;
  subject: string;
  body: string;
}): Promise<void> {
  const socket = tls.connect({
    host: opts.smtpHost,
    port: opts.smtpPort,
    servername: opts.smtpHost,
  });
  socket.setTimeout(10000);
  let buffer = "";
  const readResp = (): Promise<string> =>
    new Promise((resolve, reject) => {
      const cleanup = () => {
        socket.off("data", onData);
        socket.off("error", onErr);
        socket.off("timeout", onTimeout);
        socket.off("close", onClose);
      };
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split(/\r?\n/);
        for (let i = 0; i < lines.length - 1; i++) {
          if (/^\d{3} /.test(lines[i])) {
            const out = lines.slice(0, i + 1).join("\n");
            buffer = lines.slice(i + 1).join("\n");
            cleanup();
            resolve(out);
            return;
          }
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onTimeout = () => {
        cleanup();
        reject(new Error("SMTP 连接超时"));
      };
      const onClose = () => {
        cleanup();
        reject(new Error("SMTP 连接意外关闭"));
      };
      socket.on("data", onData);
      socket.on("error", onErr);
      socket.on("timeout", onTimeout);
      socket.on("close", onClose);
    });
  const cmd = async (line: string, okPrefix: string) => {
    socket.write(`${line}\r\n`);
    const resp = await readResp();
    if (!resp.startsWith(okPrefix)) {
      throw new Error(`SMTP 响应异常：${resp.trim()}`);
    }
    return resp;
  };
  try {
    const greet = await readResp();
    if (!greet.startsWith("220")) throw new Error(`SMTP 欢迎响应异常：${greet.trim()}`);
    await cmd("EHLO t-calculator.local", "250");
    await cmd("AUTH LOGIN", "334");
    await cmd(Buffer.from(opts.from, "utf8").toString("base64"), "334");
    await cmd(Buffer.from(opts.authCode, "utf8").toString("base64"), "235");
    await cmd(`MAIL FROM:<${opts.from}>`, "250");
    await cmd(`RCPT TO:<${opts.to}>`, "250");
    await cmd("DATA", "354");
    const encodedSubject = `=?UTF-8?B?${Buffer.from(opts.subject, "utf8").toString("base64")}?=`;
    const encodedBody = Buffer.from(opts.body, "utf8").toString("base64");
    const mime = [
      `From: <${opts.from}>`,
      `To: <${opts.to}>`,
      `Subject: ${encodedSubject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      encodedBody,
      ".",
    ].join("\r\n");
    await cmd(mime, "250");
    try {
      await cmd("QUIT", "221");
    } catch {
      /* 忽略退出阶段错误 */
    }
  } finally {
    socket.end();
  }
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
      server.middlewares.use("/api/send-email", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            smtpHost?: string;
            smtpPort?: number;
            from?: string;
            to?: string;
            authCode?: string;
            subject?: string;
            body?: string;
          };
          const from = String(body.from ?? "").trim();
          const to = String(body.to ?? from).trim();
          const authCode = String(body.authCode ?? "").trim();
          const smtpHost = String(body.smtpHost ?? "smtp.163.com").trim();
          const smtpPort = Number(body.smtpPort) || 465;
          if (!from || !to || !authCode) {
            res.statusCode = 400;
            res.end("请填写发件邮箱与授权码");
            return;
          }
          await sendSmtpTls({
            smtpHost,
            smtpPort,
            from,
            to,
            authCode,
            subject: String(body.subject ?? "[T刻] 通知"),
            body: String(body.body ?? ""),
          });
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end(e instanceof Error ? e.message : String(e));
        }
      });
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
