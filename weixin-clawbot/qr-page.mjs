/**
 * 本地二维码登录展示页服务器（仅绑定 127.0.0.1 临时端口）：
 * 在 Hob 本地部署时，为微信扫码登录提供高清 SVG 二维码、实时扫码状态与验证码输入框。
 */
import http from "node:http";
import { renderQrSvg } from "./qr-encode.mjs";

function escapeHtml(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function createQrPageServer({ getLoginState, submitVerifyCode }) {
  let server = null;
  let port = 0;

  async function ensureStarted() {
    if (server && port) return port;
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const token = url.searchParams.get("token") || "";
      const state = getLoginState(token);

      if (req.method === "GET" && url.pathname === "/qr/status") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(state ? {
          status: state.status,
          message: state.message,
          qrcodeUrl: state.qrcodeUrl,
          needVerifyCode: state.status === "need_verifycode",
        } : { status: "missing", message: "登录会话不存在或已过期" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/qr/verify") {
        let body = "";
        for await (const chunk of req) body += chunk;
        let code = "";
        try { code = String(JSON.parse(body).code || "").trim(); } catch { /* ignore */ }
        if (!code || !state) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "验证码或会话无效" }));
          return;
        }
        submitVerifyCode(token, code);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/qr") {
        if (!state) {
          res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body style='font-family:sans-serif;padding:32px'><h2>登录会话已失效</h2><p>请回到 Hob 插件页面重新点击「登录」。</p></body></html>");
          return;
        }
        let svg = "";
        try {
          svg = state.qrcodeUrl ? renderQrSvg(state.qrcodeUrl, { margin: 4, pixelSize: 6 }) : "";
        } catch {
          svg = "";
        }
        const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>微信 ClawBot 扫码绑定 · Hob</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f7f9; color: #18181b; display: grid; place-items: center; min-height: 100vh; }
    .card { background: #fff; border-radius: 16px; box-shadow: 0 10px 30px rgba(0,0,0,.08); padding: 28px 32px; max-width: 380px; width: calc(100% - 32px); text-align: center; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #52525b; margin: 0 0 18px; line-height: 1.5; }
    .qr { display: inline-flex; padding: 12px; border: 1px solid #e4e4e7; border-radius: 12px; background: #fff; margin-bottom: 16px; }
    .status { font-size: 14px; font-weight: 500; padding: 10px 12px; border-radius: 10px; background: #f4f4f5; margin-bottom: 12px; }
    .status.ok { background: #ecfdf3; color: #067647; }
    .status.err { background: #fef2f2; color: #b91c1c; }
    .link { font-size: 12px; color: #71717a; word-break: break-all; }
    .verify { display: none; gap: 8px; margin-top: 12px; }
    .verify.show { display: flex; }
    .verify input { flex: 1; padding: 8px 10px; border: 1px solid #d4d4d8; border-radius: 8px; font-size: 14px; }
    .verify button { padding: 8px 14px; border: 0; border-radius: 8px; background: #07c160; color: #fff; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>微信扫码连接 Hob 主助手</h1>
    <p>请使用手机微信扫描下方二维码并确认授权。</p>
    <div class="qr" id="qr">${svg || "<span>暂无二维码</span>"}</div>
    <div class="status" id="status">${escapeHtml(state.message || "等待扫码...")}</div>
    <form class="verify" id="verifyForm">
      <input id="codeInput" placeholder="输入手机微信显示的数字" autocomplete="one-time-code" />
      <button type="submit">提交</button>
    </form>
    <div class="link">备用链接：<a href="${escapeHtml(state.qrcodeUrl)}" target="_blank" rel="noreferrer">${escapeHtml(state.qrcodeUrl)}</a></div>
  </div>
  <script>
    const token = new URLSearchParams(location.search).get("token") || "";
    const statusEl = document.getElementById("status");
    const verifyForm = document.getElementById("verifyForm");
    const codeInput = document.getElementById("codeInput");
    let lastUrl = ${JSON.stringify(state.qrcodeUrl || "")};
    verifyForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const code = codeInput.value.trim();
      if (!code) return;
      await fetch("/qr/verify?token=" + encodeURIComponent(token), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      codeInput.value = "";
    });
    async function poll() {
      try {
        const res = await fetch("/qr/status?token=" + encodeURIComponent(token));
        const data = await res.json();
        statusEl.textContent = data.message || data.status;
        statusEl.className = "status" + (data.status === "confirmed" ? " ok" : (data.status === "expired" || data.status === "missing" || data.status === "error") ? " err" : "");
        verifyForm.classList.toggle("show", Boolean(data.needVerifyCode));
        if (data.qrcodeUrl && data.qrcodeUrl !== lastUrl) {
          location.reload();
          return;
        }
        if (data.status === "confirmed" || data.status === "missing") return;
      } catch {}
      setTimeout(poll, 1200);
    }
    setTimeout(poll, 1200);
  </script>
</body>
</html>`;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        port = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
    server.unref?.();
    return port;
  }

  async function buildQrUrl(token) {
    const p = await ensureStarted();
    return `http://127.0.0.1:${p}/qr?token=${encodeURIComponent(token)}`;
  }

  function close() {
    if (!server) return;
    const target = server;
    server = null;
    port = 0;
    target.close();
  }

  return { ensureStarted, buildQrUrl, close };
}
