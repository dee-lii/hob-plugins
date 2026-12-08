/**
 * 微信官方 ClawBot（iLink 协议）Hob MCP 常驻服务入口：
 * - 暴露 hob/login 四个标准登录工具（支持插件页扫码绑定、轮询与退出）
 * - 暴露 wechat_login_qr 与卡片回调工具，直接在 Hob 对话流内渲染高清 PNG 二维码卡片（Docker/远程部署免开外部端口）
 * - 暴露供 Hob 助手调用的微信状态与主动发送工具
 * - 启动后台双向桥接（微信长轮询 <-> Hob 主助手消息/审批/任务/文件 SSE）
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createIlinkClient, DEFAULT_ILINK_BASE_URL, DEFAULT_ILINK_CDN_BASE_URL } from "./ilink-client.mjs";
import { createHobClient } from "./hob-client.mjs";
import { createStateStore } from "./state-store.mjs";
import { renderQrPngDataUri, renderQrText } from "./qr-encode.mjs";
import { createWeixinBridge } from "./bridge.mjs";

const SERVER_INFO = { name: "weixin-clawbot", version: "1.1.0" };
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function errorToolResult(message) {
  return {
    content: [{ type: "text", text: String(message) }],
    isError: true,
  };
}

function structuredToolResult(structuredContent, text, meta) {
  return {
    content: text ? [{ type: "text", text }] : [],
    structuredContent,
    ...(meta ? { _meta: meta } : {}),
  };
}

function parseBoolEnv(value, fallback = true) {
  if (value === undefined || value === "") return fallback;
  return !/^(false|0|no|off)$/i.test(String(value).trim());
}

function buildQrCard(session) {
  const pngSrc = renderQrPngDataUri(session.qrcodeUrl, { margin: 4, pixelSize: 8 });
  const elements = [
    { tag: "img", src: pngSrc, alt: "微信 ClawBot 扫码二维码" },
    { tag: "markdown", content: `请使用**手机微信**扫描上方二维码并点击确认。\n当前状态：${session.message || "等待扫码..."}` },
  ];
  if (session.status === "need_verifycode") {
    elements.push({
      tag: "form",
      name: "verify_form",
      elements: [
        { tag: "input", name: "verify_code", label: "手机显示的数字验证码", placeholder: "输入验证码后点提交", required: true },
        { tag: "button", text: "提交验证码", type: "primary_filled", form_action_type: "submit", behaviors: [{ type: "callback", value: { op: "verify", token: session.token } }] },
      ],
    });
  }
  elements.push({
    tag: "column_set",
    columns: [
      {
        weight: 1,
        elements: [{ tag: "button", text: "我已扫码，检查状态", type: "primary_filled", behaviors: [{ type: "callback", value: { op: "poll" } }] }],
      },
      {
        weight: 1,
        elements: [{ tag: "button", text: "刷新二维码", type: "default", behaviors: [{ type: "callback", value: { op: "refresh" } }] }],
      },
    ],
  });
  return {
    schema: "2.0",
    config: {
      callback_tool: "wechat_login_card_action",
      summary: { content: "微信 ClawBot 扫码绑定二维码" },
    },
    header: { title: { tag: "plain_text", content: "微信 ClawBot 扫码绑定" } },
    body: { elements },
  };
}

function buildConnectedCard(status) {
  return {
    schema: "2.0",
    config: {
      summary: { content: status.detail || "已绑定微信 ClawBot" },
    },
    header: { title: { tag: "plain_text", content: "微信 ClawBot 已连接" } },
    body: {
      elements: [
        { tag: "div", icon: "check", text: status.detail || "微信扫码绑定成功，现在可以直接在微信给主助手发消息。" },
      ],
    },
  };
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
  {
    name: "wechat_login_card_action",
    description: "Handle button callbacks from the WeChat QR login card.",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        action: { type: "object" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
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
    description: "发起微信 ClawBot 扫码绑定，并在对话中直接展示可扫描的二维码卡片。",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "是否强制刷新新二维码" },
      },
    },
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
    syncAllAssistants: parseBoolEnv(env.SYNC_ALL_ASSISTANTS, false),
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

  const bridge = createWeixinBridge({
    config,
    store,
    ilink,
    hob,
    qrPage: null,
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
          url: session.qrcodeUrl,
          userCode: "在主助手发「登录微信」可直接显示二维码",
          expiresAt: session.expiresAt,
          interval: 2,
        });
      }
      if (name === "wechat_login_poll") {
        const res = bridge.pollQrLogin();
        return structuredToolResult({
          state: res.state,
          ...(res.message ? { message: res.message } : {}),
        });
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
        const session = await bridge.startQrLogin({ force: args.refresh === true });
        const card = buildQrCard(session);
        let asciiQr = "";
        try { asciiQr = renderQrText(session.qrcodeUrl, 1); } catch { /* ignore */ }
        return structuredToolResult(
          {
            url: session.qrcodeUrl,
            expiresAt: session.expiresAt,
          },
          [
            "已在上方卡片展示微信扫码登录二维码，请使用手机微信扫一扫并确认授权。",
            `备用微信链接：${session.qrcodeUrl}`,
            asciiQr ? `\n\`\`\`\n${asciiQr}\n\`\`\`` : "",
          ].filter(Boolean).join("\n"),
          { "hob/card": card },
        );
      }
      if (name === "wechat_login_card_action") {
        const action = args.action && typeof args.action === "object" ? args.action : {};
        const op = action.value?.op || action.op;
        if (op === "verify") {
          const code = String(action.form_value?.verify_code || "").trim();
          const token = String(action.value?.token || "");
          if (!code) {
            return {
              content: [],
              _meta: { "hob/errors": { verify_code: "请输入手机微信上显示的数字验证码" } },
            };
          }
          bridge.submitVerifyCode(token, code);
          const session = bridge.getQrSession(token);
          return {
            content: [],
            _meta: {
              ...(session ? { "hob/card": buildQrCard(session) } : {}),
              "hob/toast": { type: "info", content: "验证码已提交，请在手机确认或稍后点检查状态" },
            },
          };
        }
        if (op === "refresh") {
          const session = await bridge.startQrLogin({ force: true });
          return {
            content: [],
            _meta: {
              "hob/card": buildQrCard(session),
              "hob/toast": { type: "info", content: "二维码已刷新" },
            },
          };
        }
        const poll = bridge.pollQrLogin();
        if (poll.state === "done") {
          const st = bridge.getLoginStatus();
          return {
            content: [{ type: "text", text: "微信 ClawBot 扫码绑定成功！" }],
            _meta: {
              "hob/card": buildConnectedCard(st),
              "hob/toast": { type: "success", content: "微信 ClawBot 绑定成功" },
            },
          };
        }
        if (poll.state === "error") {
          const session = await bridge.startQrLogin({ force: true });
          return {
            content: [],
            _meta: {
              "hob/card": buildQrCard(session),
              "hob/toast": { type: "warning", content: `${poll.message || "原二维码已失效"}，已为你自动刷新` },
            },
          };
        }
        const activeSession = await bridge.startQrLogin();
        return {
          content: [],
          _meta: {
            "hob/card": buildQrCard(activeSession),
            "hob/toast": { type: "info", content: activeSession.message || "正在等待手机扫码确认..." },
          },
        };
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
