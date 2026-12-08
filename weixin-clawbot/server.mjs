/**
 * 微信官方 ClawBot（iLink 协议）Hob MCP 常驻服务入口：
 * - 暴露 hob/login 四个标准登录工具（支持插件页扫码绑定、轮询与退出）
 * - 暴露供 Hob 助手调用的微信状态与主动发送工具
 * - 启动后台双向桥接（微信长轮询 <-> Hob 主助手消息/审批/任务/文件 SSE）
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createIlinkClient, DEFAULT_ILINK_BASE_URL, DEFAULT_ILINK_CDN_BASE_URL } from "./ilink-client.mjs";
import { createHobClient } from "./hob-client.mjs";
import { createStateStore } from "./state-store.mjs";
import { createQrPageServer } from "./qr-page.mjs";
import { renderQrText } from "./qr-encode.mjs";
import { createWeixinBridge } from "./bridge.mjs";

const SERVER_INFO = { name: "weixin-clawbot", version: "1.0.0" };
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function errorToolResult(message) {
  return {
    content: [{ type: "text", text: String(message) }],
    isError: true,
  };
}

function structuredToolResult(structuredContent, text) {
  return {
    content: text ? [{ type: "text", text }] : [],
    structuredContent,
  };
}

function parseBoolEnv(value, fallback = true) {
  if (value === undefined || value === "") return fallback;
  return !/^(false|0|no|off)$/i.test(String(value).trim());
}

const LOGIN_TOOLS = [
  {
    name: "wechat_login_status",
    description: "Check WeChat ClawBot sign-in status.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] }, "hob/login": "status" },
  },
  {
    name: "wechat_login_start",
    description: "Start WeChat ClawBot QR code sign-in.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] }, "hob/login": "start" },
  },
  {
    name: "wechat_login_poll",
    description: "Poll WeChat ClawBot QR code sign-in status.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] }, "hob/login": "poll" },
  },
  {
    name: "wechat_login_logout",
    description: "Sign out from WeChat ClawBot.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] }, "hob/login": "logout" },
  },
];

const MODEL_TOOLS = [
  {
    name: "wechat_status",
    description: "查看微信 ClawBot 接入状态、绑定账号、Hob SSE 事件连接状态与待确认审批。",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "wechat_login_qr",
    description: "发起微信 ClawBot 扫码绑定并返回扫码页面链接与终端二维码，方便在对话中直接扫码登录。",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false },
  },
  {
    name: "wechat_send_message",
    description: "主动向已绑定的微信用户发送一条文本消息（用于定时汇报或主动提醒；普通对话回复会自动回传，无需重复调用）。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要发送的文本内容" },
        userId: { type: "string", description: "可选接收者 ilink_user_id；留空则发给默认绑定用户" },
      },
      required: ["text"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "wechat_send_file",
    description: "将 Hob 工作目录或产出文件路径对应的图片、视频或附件加密上传并发送给微信用户。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件在 Hob 中的路径（如任务产出文件或生成图片路径）" },
        caption: { type: "string", description: "可选附带的文本说明" },
        userId: { type: "string", description: "可选接收者 ilink_user_id；留空则发给默认绑定用户" },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: false },
  },
];

export function createWeixinServer(options = {}) {
  const env = options.env || process.env;
  const notify = options.notify || null;
  const dataDir = env.WEIXIN_PLUGIN_DATA || join(tmpdir(), "hob-weixin-clawbot-data");

  const config = {
    hobUrl: env.HOB_URL || "http://127.0.0.1:30148",
    hobPassword: env.HOB_PASSWORD || "",
    targetAssistantId: env.TARGET_ASSISTANT_ID || "hob",
    allowUserIds: env.ALLOW_USER_IDS || "",
    pushTargetUserId: env.PUSH_TARGET_USER_ID || "",
    notifyJobEvents: parseBoolEnv(env.NOTIFY_JOB_EVENTS, true),
    sendTyping: parseBoolEnv(env.SEND_TYPING, true),
    baseUrl: env.ILINK_BASE_URL || DEFAULT_ILINK_BASE_URL,
    cdnBaseUrl: env.ILINK_CDN_BASE_URL || DEFAULT_ILINK_CDN_BASE_URL,
    manualBotToken: env.BOT_TOKEN || "",
  };

  const store = options.store || createStateStore(dataDir);
  const ilink = options.ilink || createIlinkClient({ fetch: options.fetch });
  const hob = options.hob || createHobClient({
    baseUrl: config.hobUrl,
    password: config.hobPassword,
    fetch: options.fetch,
  });

  let bridge;
  const qrPage = options.qrPage !== undefined
    ? options.qrPage
    : createQrPageServer({
        getLoginState: (token) => bridge?.getQrSession(token),
        submitVerifyCode: (token, code) => bridge?.submitVerifyCode(token, code),
      });

  bridge = createWeixinBridge({
    config,
    store,
    ilink,
    hob,
    qrPage,
    onAuthChanged: () => {
      notify?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    },
  });

  if (options.autoStart !== false) {
    bridge.start();
  }

  function listTools() {
    return [...LOGIN_TOOLS, ...MODEL_TOOLS];
  }

  async function callTool(name, args = {}) {
    try {
      if (name === "wechat_login_status") {
        return structuredToolResult(bridge.getLoginStatus());
      }
      if (name === "wechat_login_start") {
        const session = await bridge.startQrLogin();
        return structuredToolResult({
          kind: "device_code",
          url: session.displayUrl || session.qrcodeUrl,
          userCode: "请打开网页并用微信扫码确认",
          expiresAt: session.expiresAt,
          interval: 2,
        });
      }
      if (name === "wechat_login_poll") {
        return structuredToolResult(bridge.pollQrLogin());
      }
      if (name === "wechat_login_logout") {
        await bridge.logout();
        return structuredToolResult({ ok: true });
      }
      if (name === "wechat_status") {
        const status = bridge.getStatus();
        return structuredToolResult(status, JSON.stringify(status, null, 2));
      }
      if (name === "wechat_login_qr") {
        const session = await bridge.startQrLogin();
        let asciiQr = "";
        try { asciiQr = renderQrText(session.qrcodeUrl, 1); } catch { /* ignore */ }
        const text = [
          "请用手机微信扫描二维码完成 ClawBot 绑定：",
          `扫码页面：${session.displayUrl || session.qrcodeUrl}`,
          `微信原始链接：${session.qrcodeUrl}`,
          asciiQr ? `\n\`\`\`\n${asciiQr}\n\`\`\`` : "",
        ].filter(Boolean).join("\n");
        return structuredToolResult({
          url: session.displayUrl || session.qrcodeUrl,
          qrcodeUrl: session.qrcodeUrl,
          expiresAt: session.expiresAt,
        }, text);
      }
      if (name === "wechat_send_message") {
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) return errorToolResult("text 不能为空");
        const userId = typeof args.userId === "string" ? args.userId.trim() : "";
        const res = await bridge.sendToWeixin(text, userId);
        return structuredToolResult({ ok: true, ...res }, "已发送到微信");
      }
      if (name === "wechat_send_file") {
        const filePath = typeof args.path === "string" ? args.path.trim() : "";
        if (!filePath) return errorToolResult("path 不能为空");
        const caption = typeof args.caption === "string" ? args.caption : "";
        const userId = typeof args.userId === "string" ? args.userId.trim() : "";
        const res = await bridge.sendFileToWeixin(filePath, caption, userId);
        return structuredToolResult({ ok: true, ...res }, `已发送文件到微信：${filePath}`);
      }
      return errorToolResult(`未知工具：${name}`);
    } catch (error) {
      return errorToolResult(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleMessage(message) {
    if (!message || typeof message !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;

    try {
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true } },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return null;
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: listTools() } };
      }
      if (method === "tools/call") {
        const name = params?.name;
        if (typeof name !== "string" || !name) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: tool name is required" },
          };
        }
        const result = await callTool(name, params?.arguments);
        return { jsonrpc: "2.0", id, result };
      }
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (error) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async function close() {
    await bridge.stop();
  }

  return { bridge, listTools, callTool, handleMessage, close };
}

export function startStdioServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const write = (message) => output.write(`${JSON.stringify(message)}\n`);
  const server = createWeixinServer({ ...options, notify: write });

  let buffer = "";
  let inFlight = 0;
  let ended = false;

  const maybeExit = () => {
    if (ended && inFlight === 0 && input === process.stdin) {
      void server.close().finally(() => process.exit(0));
    }
  };

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      write({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${error.message}` },
      });
      return;
    }

    inFlight++;
    void server.handleMessage(message).then((reply) => {
      if (reply) write(reply);
    }).catch((error) => {
      if (message?.id !== undefined) {
        write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }).finally(() => {
      inFlight--;
      maybeExit();
    });
  };

  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      processLine(line);
    }
  });
  input.on("end", () => {
    if (buffer.trim()) {
      processLine(buffer);
      buffer = "";
    }
    ended = true;
    maybeExit();
  });

  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startStdioServer();
}
