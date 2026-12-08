/**
 * Hob HTTP + SSE 客户端：
 * 负责登录认证、向目标助手发送消息/文件、提交审批答复、以及订阅 /api/events 实时事件流。
 */
import { basename } from "node:path";

export function createHobClient({ baseUrl, password, fetch: fetchImpl = globalThis.fetch }) {
  const normalizedBase = String(baseUrl || "http://127.0.0.1:30148").replace(/\/+$/, "");
  let cookie = "";
  let loginPromise = null;

  async function login() {
    if (loginPromise) return loginPromise;
    loginPromise = (async () => {
      if (!password) throw new Error("未配置 Hob 登录密码（HOB_PASSWORD）");
      const res = await fetchImpl(`${normalizedBase}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Hob 登录失败（HTTP ${res.status}）`);
      }
      const setCookie = res.headers.get("set-cookie") || "";
      const match = /(?:^|,\s*)(hob=[^;]+)/.exec(setCookie);
      if (!match) throw new Error("Hob 登录响应未返回 hob 会话 Cookie");
      cookie = match[1];
    })().finally(() => {
      loginPromise = null;
    });
    return loginPromise;
  }

  async function ensureCookie() {
    if (!cookie) await login();
    return cookie;
  }

  async function authedFetch(path, init = {}, retryAuth = true) {
    const currentCookie = await ensureCookie();
    const headers = {
      ...(init.headers || {}),
      Cookie: currentCookie,
    };
    const res = await fetchImpl(`${normalizedBase}${path}`, { ...init, headers });
    if (res.status === 401 && retryAuth) {
      cookie = "";
      await login();
      return authedFetch(path, init, false);
    }
    return res;
  }

  async function requestJson(path, init = {}) {
    const res = await authedFetch(path, {
      ...init,
      headers: {
        ...(init.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
      },
      signal: init.signal || AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Hob API 请求失败（${res.status} ${path}）`);
    return data;
  }

  async function getBootstrap() {
    return requestJson("/api/bootstrap");
  }

  async function getAssistantItems(assistantId = "hob", limit = 50) {
    return requestJson(`/api/assistants/${encodeURIComponent(assistantId)}/items?limit=${limit}`);
  }

  async function sendAssistantMessage(assistantId = "hob", payload = {}) {
    return requestJson(`/api/assistants/${encodeURIComponent(assistantId)}/messages`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async function stopAssistant(assistantId = "hob") {
    return requestJson(`/api/assistants/${encodeURIComponent(assistantId)}/stop`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  async function answerApproval(approvalId, body) {
    return requestJson(`/api/approvals/${encodeURIComponent(approvalId)}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async function answerCard(cardId, body) {
    return requestJson(`/api/cards/${encodeURIComponent(cardId)}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async function uploadFile(assistantId = "hob", buffer, filename = "file.bin", mime = "application/octet-stream") {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: mime }), basename(filename) || "file.bin");
    const res = await authedFetch(`/api/uploads?assistantId=${encodeURIComponent(assistantId)}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `上传文件到 Hob 失败（${res.status}）`);
    return data;
  }

  async function downloadFile(filePath) {
    const res = await authedFetch(`/api/files?path=${encodeURIComponent(filePath)}`, {
      method: "GET",
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `读取 Hob 文件失败（${res.status}）`);
    }
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") || "application/octet-stream",
    };
  }

  async function getFileMeta(filePath) {
    return requestJson(`/api/files/meta?path=${encodeURIComponent(filePath)}`);
  }

  /**
   * 订阅 Hob GET /api/events SSE 事件流；发生断线自动指数退避重连，直到 abortSignal 中止。
   */
  async function subscribeEvents({ onEvent, onConnected, onError, abortSignal }) {
    let attempt = 0;
    while (!abortSignal?.aborted) {
      try {
        const res = await authedFetch("/api/events", {
          method: "GET",
          headers: { Accept: "text/event-stream" },
          signal: abortSignal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE 连接失败（HTTP ${res.status}）`);
        }
        attempt = 0;
        onConnected?.();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let dataLines = [];

        const flushBlock = () => {
          if (!dataLines.length) return;
          const raw = dataLines.join("\n").trim();
          dataLines = [];
          if (!raw) return;
          try {
            const parsed = JSON.parse(raw);
            onEvent?.(parsed);
          } catch {
            /* ignore malformed SSE JSON */
          }
        };

        while (!abortSignal?.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).replace(/\r$/, "");
            buffer = buffer.slice(nl + 1);
            if (line === "") {
              flushBlock();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
        flushBlock();
      } catch (error) {
        if (abortSignal?.aborted) return;
        onError?.(error);
      }

      const delayMs = Math.min(1000 * 2 ** Math.min(attempt, 5), 30_000);
      attempt += 1;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
        abortSignal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }

  return {
    baseUrl: normalizedBase,
    login,
    getBootstrap,
    getAssistantItems,
    sendAssistantMessage,
    stopAssistant,
    answerApproval,
    answerCard,
    uploadFile,
    downloadFile,
    getFileMeta,
    subscribeEvents,
  };
}
