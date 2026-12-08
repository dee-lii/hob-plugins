/**
 * 微信官方 ClawBot <-> Hob 多助手双向桥接核心：
 * - 支持多微信 ClawBot 账号并发长轮询（每个账号可独立绑定默认助手）
 * - 支持单微信 Bot 内通过 /assistants、/use、@助手名、/watch 路由任意 Hob 助手
 * - 支持二维码扫码绑定、一次性配对码（pairing）、白名单（allowlist）权限控制
 * - 支持外链图片自动转微信原生图片、300ms 分片防限流、代码块安全切片
 * - 支持 typing_ticket 10 分钟缓存刷新、审批暂停自动取消 typing、svr_id 引用还原
 */
import { randomBytes, randomUUID } from "node:crypto";
import { basename, extname } from "node:path";
import {
  DEFAULT_BOT_TYPE,
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_BASE_URL,
  MessageItemType,
  MessageType,
  STALE_TOKEN_ERRCODE,
  TypingStatus,
  UploadMediaType,
} from "./ilink-client.mjs";
import {
  extractMarkdownImages,
  formatApprovalMessage,
  formatJobMessage,
  formatWeixinMarkdown,
  parseAssistantMention,
  parseWeixinApprovalReply,
  resolveAssistantMatch,
  splitWeixinText,
} from "./markdown-format.mjs";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".m4v", ".webm"]);
const TYPING_TICKET_TTL_MS = 10 * 60_000;
const CHUNK_DELAY_MS = 300;
const MAX_REMOTE_IMAGE_BYTES = 15 * 1024 * 1024;

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
};

function parseAllowList(raw) {
  return String(raw || "")
    .split(/[,\n\r]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function inferMediaFromItem(item) {
  if (item.type === MessageItemType.IMAGE && item.image_item) {
    const img = item.image_item;
    const aesKeyBase64 = img.aeskey
      ? Buffer.from(img.aeskey, "hex").toString("base64")
      : img.media?.aes_key;
    return {
      kind: "image",
      filename: `wechat-image-${item.msg_id || Date.now()}.jpg`,
      mime: "image/jpeg",
      encryptedQueryParam: img.media?.encrypt_query_param,
      fullUrl: img.media?.full_url,
      aesKeyBase64,
    };
  }
  if (item.type === MessageItemType.FILE && item.file_item) {
    const file = item.file_item;
    const name = file.file_name || `wechat-file-${item.msg_id || Date.now()}.bin`;
    const ext = extname(name).toLowerCase();
    return {
      kind: "file",
      filename: name,
      mime: MIME_BY_EXT[ext] || "application/octet-stream",
      encryptedQueryParam: file.media?.encrypt_query_param,
      fullUrl: file.media?.full_url,
      aesKeyBase64: file.media?.aes_key,
    };
  }
  if (item.type === MessageItemType.VIDEO && item.video_item) {
    const video = item.video_item;
    return {
      kind: "video",
      filename: `wechat-video-${item.msg_id || Date.now()}.mp4`,
      mime: "video/mp4",
      encryptedQueryParam: video.media?.encrypt_query_param,
      fullUrl: video.media?.full_url,
      aesKeyBase64: video.media?.aes_key,
    };
  }
  if (item.type === MessageItemType.VOICE && item.voice_item) {
    const voice = item.voice_item;
    return {
      kind: "voice",
      transcript: voice.text || "",
      filename: `wechat-voice-${item.msg_id || Date.now()}.silk`,
      mime: "audio/silk",
      encryptedQueryParam: voice.media?.encrypt_query_param,
      fullUrl: voice.media?.full_url,
      aesKeyBase64: voice.media?.aes_key,
    };
  }
  return null;
}

export function createWeixinBridge({
  config,
  store,
  ilink,
  hob,
  fetch: fetchImpl = globalThis.fetch,
  log = (...args) => console.error("[weixin-clawbot]", ...args),
  onAuthChanged,
}) {
  const defaultAssistantId = (config.targetAssistantId || "hob").trim() || "hob";
  const syncAllAssistants = config.syncAllAssistants === true;
  const cdnBaseUrl = (config.cdnBaseUrl || DEFAULT_ILINK_CDN_BASE_URL).trim();
  const defaultBaseUrl = (config.baseUrl || DEFAULT_ILINK_BASE_URL).trim();
  const configuredAllowIds = parseAllowList(config.allowUserIds);
  const configuredPushTarget = (config.pushTargetUserId || "").trim();
  const dmPolicy = ["owner", "pairing", "allowlist"].includes(config.dmPolicy) ? config.dmPolicy : "owner";
  const notifyJobEvents = config.notifyJobEvents !== false;
  const sendTypingEnabled = config.sendTyping !== false;

  const chunkDelayMs = typeof config.chunkDelayMs === "number" ? config.chunkDelayMs : CHUNK_DELAY_MS;

  // 多账号加载与手动 BOT_TOKEN 兼容
  let accounts = store.loadAccounts();
  if (accounts.length === 0 && config.manualBotToken?.trim()) {
    const seeded = store.upsertAccount({
      accountId: "manual-bot",
      botToken: config.manualBotToken.trim(),
      baseUrl: defaultBaseUrl,
      boundUserId: configuredAllowIds[0] || configuredPushTarget || "",
      defaultAssistantId,
      syncBuf: "",
      contextTokens: {},
    });
    accounts = [seeded];
  }

  const persisted = store.loadBridgeState();
  const sentItemIds = new Set(persisted.sentItemIds);
  const pushedApprovalIds = new Set(persisted.pushedApprovalIds);
  const pushedJobStates = new Map(Object.entries(persisted.pushedJobStates || {}));
  let lastActiveUserId = persisted.lastActiveUserId || "";
  let lastActiveAccountId = persisted.lastActiveAccountId || "";
  const activeAssistantByAccount = { ...(persisted.activeAssistantByAccount || {}) };
  const pairedUsersByAccount = { ...(persisted.pairedUsersByAccount || {}) };
  const watchedAssistants = new Set([
    defaultAssistantId,
    ...accounts.map((a) => a.defaultAssistantId || defaultAssistantId),
    ...Object.values(activeAssistantByAccount),
    ...(persisted.watchedAssistantIds || []),
  ]);

  const assistantsCache = new Map();
  const seededAssistants = new Set();
  const seenInboundMsgIds = new Set();
  const pendingApprovals = new Map();
  const typingTicketCache = new Map();
  const lastTypingSentAt = new Map();

  let bridgeAbort = null;
  let hobConnected = false;
  let hobLastError = "";
  const accountRuntimeStatus = new Map();
  const accountControllers = new Map();

  // 进行中的扫码登录状态与一次性配对码
  let activeQr = null;
  let pairingCodeState = null;

  function persistBridgeState() {
    store.saveBridgeState({
      sentItemIds: [...sentItemIds],
      pushedApprovalIds: [...pushedApprovalIds],
      pushedJobStates: Object.fromEntries(pushedJobStates),
      lastActiveUserId,
      lastActiveAccountId,
      activeAssistantByAccount,
      watchedAssistantIds: [...watchedAssistants],
      pairedUsersByAccount,
    });
  }

  function reloadAccounts() {
    accounts = store.loadAccounts();
    return accounts;
  }

  function findAccount(accountId) {
    return accounts.find((a) => a.accountId === accountId);
  }

  function primaryAccount() {
    return (lastActiveAccountId && findAccount(lastActiveAccountId)) || accounts[0] || null;
  }

  function activeAssistantForAccount(account) {
    if (!account) return defaultAssistantId;
    return activeAssistantByAccount[account.accountId] || account.defaultAssistantId || defaultAssistantId;
  }

  function assistantDisplayName(assistantId) {
    return assistantsCache.get(assistantId)?.name || assistantId;
  }

  function isAssistantWatched(assistantId) {
    return syncAllAssistants || watchedAssistants.has(assistantId);
  }

  function shouldShowAssistantPrefix(assistantId) {
    return syncAllAssistants || watchedAssistants.size > 1 || accounts.length > 1 || assistantId !== defaultAssistantId;
  }

  function approvalCardLabel(assistantId) {
    return shouldShowAssistantPrefix(assistantId) ? assistantDisplayName(assistantId) : "Hob";
  }

  function rememberSentItem(id) {
    if (!id) return;
    sentItemIds.add(id);
    if (sentItemIds.size > 600) {
      const oldest = sentItemIds.values().next().value;
      sentItemIds.delete(oldest);
    }
    persistBridgeState();
  }

  function generatePairingCode() {
    const code = randomBytes(3).toString("hex").toUpperCase();
    pairingCodeState = {
      code,
      expiresAtMs: Date.now() + 10 * 60_000,
    };
    return {
      code,
      expiresAt: new Date(pairingCodeState.expiresAtMs).toISOString(),
    };
  }

  function getActivePairingCode() {
    if (pairingCodeState && Date.now() < pairingCodeState.expiresAtMs) {
      return {
        code: pairingCodeState.code,
        expiresAt: new Date(pairingCodeState.expiresAtMs).toISOString(),
      };
    }
    return null;
  }

  // 若手动填了 BOT_TOKEN 但没有任何白名单/绑定用户，自动生成一个初始配对码并打印到日志
  if (accounts.some((a) => !a.boundUserId) && configuredAllowIds.length === 0) {
    const p = generatePairingCode();
    log(`检测到存在未绑定用户的微信账号，请在微信发送 /pair ${p.code} 完成配对（10 分钟内有效）`);
  }

  function isUserAllowed(account, userId) {
    if (!userId) return false;
    if (configuredAllowIds.length > 0) {
      if (configuredAllowIds.includes(userId)) return true;
      if (dmPolicy === "allowlist") return false;
    }
    if (account.boundUserId && account.boundUserId === userId) return true;
    const paired = pairedUsersByAccount[account.accountId] || [];
    if (paired.includes(userId)) return true;
    return false;
  }

  function resolveRecipientForAccount(account) {
    if (!account) return "";
    const tokens = account.contextTokens || {};
    if (configuredPushTarget && tokens[configuredPushTarget]) return configuredPushTarget;
    if (account.accountId === lastActiveAccountId && lastActiveUserId && tokens[lastActiveUserId]) return lastActiveUserId;
    if (account.boundUserId && tokens[account.boundUserId]) return account.boundUserId;
    const paired = pairedUsersByAccount[account.accountId] || [];
    for (const uid of paired) {
      if (tokens[uid]) return uid;
    }
    if (configuredPushTarget) return configuredPushTarget;
    if (account.boundUserId) return account.boundUserId;
    return Object.keys(tokens)[0] || configuredAllowIds[0] || "";
  }

  function resolveAccountsForAssistant(assistantId) {
    const direct = accounts.filter((acc) => activeAssistantForAccount(acc) === assistantId);
    if (direct.length > 0) return direct;
    const primary = primaryAccount();
    return primary ? [primary] : [];
  }

  function getContextToken(account, userId) {
    return account?.contextTokens?.[userId];
  }

  function saveAccountContextToken(accountId, userId, contextToken) {
    if (!userId || !contextToken) return;
    const updated = store.upsertAccount({
      accountId,
      contextTokens: { [userId]: contextToken },
    });
    reloadAccounts();
    return updated;
  }

  async function refreshAssistantsList() {
    const bootstrap = await hob.getBootstrap();
    if (Array.isArray(bootstrap?.assistants)) {
      assistantsCache.clear();
      for (const a of bootstrap.assistants) {
        if (a?.id) assistantsCache.set(a.id, a);
      }
    }
    return [...assistantsCache.values()];
  }

  async function ensureSeededAssistant(assistantId) {
    if (seededAssistants.has(assistantId)) return;
    seededAssistants.add(assistantId);
    const itemsPage = await hob.getAssistantItems(assistantId, 30).catch(() => null);
    if (Array.isArray(itemsPage?.items)) {
      let changed = false;
      for (const item of itemsPage.items) {
        if (item?.id && !sentItemIds.has(item.id)) {
          sentItemIds.add(item.id);
          changed = true;
        }
      }
      if (changed) persistBridgeState();
    }
  }

  async function sendTextToAccount(account, userId, text, { recordQuote = true } = {}) {
    if (!account?.botToken) throw new Error("微信 ClawBot 尚未登录");
    if (!userId) throw new Error("尚未确定接收消息的微信用户，请先从微信给 ClawBot 发一条消息");
    const contextToken = getContextToken(account, userId);
    const baseUrl = (account.baseUrl || defaultBaseUrl).trim();
    const chunks = splitWeixinText(text);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0 && chunkDelayMs > 0) await sleep(chunkDelayMs, bridgeAbort?.signal);
      const resp = await ilink.sendText({
        baseUrl,
        token: account.botToken,
        toUserId: userId,
        text: chunks[i],
        contextToken,
      });
      if (recordQuote && resp?.message_id) {
        store.saveQuoteEntry(resp.message_id, chunks[i]);
      }
    }
    return { chunks: chunks.length };
  }

  async function sendMediaBufferToAccount(account, userId, buffer, filename, caption = "") {
    if (!account?.botToken) throw new Error("微信 ClawBot 尚未登录");
    if (!userId) throw new Error("尚未确定接收文件的微信用户");
    const contextToken = getContextToken(account, userId);
    const baseUrl = (account.baseUrl || defaultBaseUrl).trim();
    const ext = extname(filename || "").toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const isVideo = VIDEO_EXTS.has(ext);
    const mediaType = isImage ? UploadMediaType.IMAGE : isVideo ? UploadMediaType.VIDEO : UploadMediaType.FILE;

    const uploaded = await ilink.uploadCdnMedia({
      buffer,
      toUserId: userId,
      mediaType,
      baseUrl,
      cdnBaseUrl,
      token: account.botToken,
    });

    if (caption?.trim()) {
      await ilink.sendText({
        baseUrl,
        token: account.botToken,
        toUserId: userId,
        text: caption.trim(),
        contextToken,
      });
    }

    const mediaRef = {
      encrypt_query_param: uploaded.downloadEncryptedQueryParam,
      aes_key: uploaded.aesKeyBase64,
      encrypt_type: 1,
    };

    const item = isImage
      ? { type: MessageItemType.IMAGE, image_item: { media: mediaRef, mid_size: uploaded.fileSizeCiphertext } }
      : isVideo
        ? { type: MessageItemType.VIDEO, video_item: { media: mediaRef, video_size: uploaded.fileSizeCiphertext } }
        : {
            type: MessageItemType.FILE,
            file_item: {
              media: mediaRef,
              file_name: basename(filename || "file.bin"),
              len: String(uploaded.fileSize),
            },
          };

    const resp = await ilink.sendMessage({
      baseUrl,
      token: account.botToken,
      toUserId: userId,
      contextToken,
      items: [item],
    });
    if (resp?.message_id) {
      store.saveQuoteEntry(resp.message_id, `[${isImage ? "图片" : isVideo ? "视频" : "文件"} ${basename(filename || "file")}]`);
    }
  }

  async function sendExternalImageUrlToAccount(account, userId, imageUrl) {
    const res = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType && !contentType.startsWith("image/")) {
      throw new Error(`非图片类型：${contentType}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error(`图片大小超出限制（${buf.length} bytes）`);
    }
    const ext = contentType.includes("png") ? ".png"
      : contentType.includes("webp") ? ".webp"
        : contentType.includes("gif") ? ".gif"
          : ".jpg";
    await sendMediaBufferToAccount(account, userId, buf, `remote-image${ext}`);
  }

  async function maybeSendTyping(account, userId, status) {
    if (!sendTypingEnabled || !account?.botToken || !userId) return;
    const cacheKey = `${account.accountId}:${userId}`;
    if (status === TypingStatus.TYPING) {
      const prevAt = lastTypingSentAt.get(cacheKey) || 0;
      if (Date.now() - prevAt < 12_000) return;
    }
    try {
      const baseUrl = (account.baseUrl || defaultBaseUrl).trim();
      let cached = typingTicketCache.get(cacheKey);
      if (!cached || Date.now() >= cached.expiresAt) {
        const cfg = await ilink.getConfig({
          baseUrl,
          token: account.botToken,
          ilinkUserId: userId,
          contextToken: getContextToken(account, userId),
        });
        if (cfg?.typing_ticket) {
          cached = { ticket: cfg.typing_ticket, expiresAt: Date.now() + TYPING_TICKET_TTL_MS };
          typingTicketCache.set(cacheKey, cached);
        }
      }
      if (!cached?.ticket) return;
      await ilink.sendTyping({
        baseUrl,
        token: account.botToken,
        ilinkUserId: userId,
        typingTicket: cached.ticket,
        status,
      });
      if (status === TypingStatus.TYPING) lastTypingSentAt.set(cacheKey, Date.now());
    } catch {
      typingTicketCache.delete(cacheKey);
    }
  }

  function resolveRefQuoteText(refMsg) {
    if (!refMsg || typeof refMsg !== "object") return "";
    if (typeof refMsg.title === "string" && refMsg.title.trim()) return refMsg.title.trim();
    if (typeof refMsg.message_item?.text_item?.text === "string" && refMsg.message_item.text_item.text.trim()) {
      return refMsg.message_item.text_item.text.trim();
    }
    if (refMsg.svr_id) {
      const cached = store.getQuoteEntry(String(refMsg.svr_id));
      if (cached) return cached;
    }
    return "";
  }

  async function handleInboundWeixinMessage(account, msg) {
    if (!msg || (msg.message_type !== undefined && msg.message_type !== MessageType.USER)) return;
    const dedupeKey = `${account.accountId}:${msg.message_id || msg.client_id || ""}`;
    if (msg.message_id || msg.client_id) {
      if (seenInboundMsgIds.has(dedupeKey)) return;
      seenInboundMsgIds.add(dedupeKey);
      if (seenInboundMsgIds.size > 1000) {
        seenInboundMsgIds.delete(seenInboundMsgIds.values().next().value);
      }
    }

    const fromUserId = msg.from_user_id || "";
    if (!fromUserId) return;

    const baseUrl = (account.baseUrl || defaultBaseUrl).trim();
    if (msg.context_token) {
      account = saveAccountContextToken(account.accountId, fromUserId, msg.context_token) || account;
    }

    // 处理未授权用户的 /pair <配对码> 配对请求
    if (!isUserAllowed(account, fromUserId)) {
      const firstText = (msg.item_list || [])
        .find((i) => i.type === MessageItemType.TEXT)?.text_item?.text?.trim() || "";
      const pairMatch = /^\/pair\s+([A-Za-z0-9]+)$/i.exec(firstText);
      const activePair = getActivePairingCode();
      if (pairMatch && activePair && pairMatch[1].toUpperCase() === activePair.code) {
        pairingCodeState = null;
        const list = pairedUsersByAccount[account.accountId] || [];
        if (!list.includes(fromUserId)) list.push(fromUserId);
        pairedUsersByAccount[account.accountId] = list;
        if (!account.boundUserId) {
          account = store.upsertAccount({ accountId: account.accountId, boundUserId: fromUserId });
          reloadAccounts();
        }
        persistBridgeState();
        await sendTextToAccount(account, fromUserId, "✅ 配对成功！现在可以直接在这里给 Hob 助手发消息了。");
        return;
      }

      log(`拦截未授权微信用户消息: account=${account.accountId} user=${fromUserId}`);
      if (msg.context_token) {
        const denyMsg = dmPolicy === "pairing" || !account.boundUserId
          ? "当前尚未授权你的微信号。请在 Hob 中查看配对码后发送：/pair <6位配对码>"
          : "当前 Hob 仅对已绑定的微信账号开放访问。";
        await ilink.sendText({
          baseUrl,
          token: account.botToken,
          toUserId: fromUserId,
          text: denyMsg,
          contextToken: msg.context_token,
        }).catch(() => {});
      }
      return;
    }

    lastActiveUserId = fromUserId;
    lastActiveAccountId = account.accountId;
    persistBridgeState();

    const textParts = [];
    const pendingMediaItems = [];
    for (const item of msg.item_list || []) {
      if (item.type === MessageItemType.TEXT && item.text_item?.text) {
        let line = item.text_item.text;
        const quoted = resolveRefQuoteText(item.ref_msg);
        if (quoted) {
          line = `[引用：${quoted}]\n${line}`;
        }
        textParts.push(line);
        continue;
      }

      const media = inferMediaFromItem(item);
      if (!media) continue;
      if (media.kind === "voice" && media.transcript) {
        textParts.push(`[语音转文字] ${media.transcript}`);
      }
      if (media.encryptedQueryParam || media.fullUrl) {
        pendingMediaItems.push(media);
      }
    }

    const rawText = textParts.join("\n").trim();
    if (msg.message_id && rawText) {
      store.saveQuoteEntry(msg.message_id, rawText);
    }
    if (!rawText && pendingMediaItems.length === 0) return;

    const currentAssistant = activeAssistantForAccount(account);

    // 多助手与会话管理指令（无附件时生效）
    if (pendingMediaItems.length === 0) {
      if (/^\/help\b/i.test(rawText)) {
        await sendTextToAccount(account, fromUserId, [
          "【Hob 微信助手指令】",
          `- 当前机器人默认助手：${assistantDisplayName(currentAssistant)} (${currentAssistant})`,
          "- 直接发送文字、图片或文件即可对话当前默认助手",
          "- /assistants（或 /list）：查看所有助手及当前状态",
          "- /use <助手名或id>：切换当前微信机器人默认助手",
          "- @助手名 <内容>：单条消息定向发给指定助手（支持带图片/文件）",
          "- /watch <助手> / /unwatch <助手>：开启或取消某个助手的消息推送",
          "- 遇到待确认审批时，直接回复 A / B / C 或 同意 / 拒绝（多条待批可用 #<id> A）",
          "- /stop [助手]：停止当前（或指定）助手回合",
          "- /status：查看连接、绑定的多账号与待确认审批状态",
        ].join("\n"));
        return;
      }

      if (/^\/(?:assistants|list)\b/i.test(rawText)) {
        const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
        if (!list.length) {
          await sendTextToAccount(account, fromUserId, "未获取到助手列表，请确认 Hob 已连接。");
          return;
        }
        const visible = list.filter((a) => !a.hidden);
        const hidden = list.filter((a) => a.hidden);
        const formatRow = (a) => {
          const marks = [
            a.id === currentAssistant ? "当前默认" : null,
            isAssistantWatched(a.id) ? "同步中" : null,
          ].filter(Boolean);
          return `- ${a.name} (${a.id})${a.duty ? ` · ${a.duty}` : ""}${marks.length ? ` [${marks.join(" / ")}]` : ""}`;
        };
        const lines = [
          `【Hob 助手列表】（当前默认：${assistantDisplayName(currentAssistant)}）`,
          ...visible.map(formatRow),
          ...(hidden.length ? ["", "收起的助手：", ...hidden.map(formatRow)] : []),
          "",
          "发送「/use 助手名」切换默认助手，或「@助手名 内容」单次点名。",
        ];
        await sendTextToAccount(account, fromUserId, lines.join("\n"));
        return;
      }

      const useMatch = /^\/(?:use|switch)\s+(.+)$/i.exec(rawText);
      if (useMatch) {
        const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
        const resolved = resolveAssistantMatch(useMatch[1], list);
        if (!resolved.ok) {
          const hint = resolved.matches.length > 1
            ? `匹配到多个助手：${resolved.matches.map((a) => `${a.name}(${a.id})`).join("、")}，请指定更精确的名字或 ID。`
            : `未找到助手「${useMatch[1].trim()}」，发送 /assistants 查看全部可用助手。`;
          await sendTextToAccount(account, fromUserId, `⚠️ ${hint}`);
          return;
        }
        activeAssistantByAccount[account.accountId] = resolved.assistant.id;
        watchedAssistants.add(resolved.assistant.id);
        persistBridgeState();
        await ensureSeededAssistant(resolved.assistant.id);
        await sendTextToAccount(account, fromUserId, `✅ 默认对话助手已切换为：${resolved.assistant.name}（${resolved.assistant.id}）`);
        return;
      }

      const watchMatch = /^\/(watch|unwatch)\s+(.+)$/i.exec(rawText);
      if (watchMatch) {
        const isWatch = watchMatch[1].toLowerCase() === "watch";
        const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
        const resolved = resolveAssistantMatch(watchMatch[2], list);
        if (!resolved.ok) {
          await sendTextToAccount(account, fromUserId, `⚠️ 未能唯一匹配助手「${watchMatch[2].trim()}」，发送 /assistants 查看列表。`);
          return;
        }
        if (isWatch) {
          watchedAssistants.add(resolved.assistant.id);
          await ensureSeededAssistant(resolved.assistant.id);
          persistBridgeState();
          await sendTextToAccount(account, fromUserId, `🔔 已开启「${resolved.assistant.name}」的微信消息同步。`);
        } else {
          watchedAssistants.delete(resolved.assistant.id);
          persistBridgeState();
          await sendTextToAccount(account, fromUserId, `🔕 已关闭「${resolved.assistant.name}」的微信消息同步。`);
        }
        return;
      }

      const stopMatch = /^\/stop(?:\s+(.+))?$/i.exec(rawText);
      if (stopMatch) {
        let stopTarget = currentAssistant;
        if (stopMatch[1]?.trim()) {
          const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
          const resolved = resolveAssistantMatch(stopMatch[1], list);
          if (!resolved.ok) {
            await sendTextToAccount(account, fromUserId, `⚠️ 未找到要停止的助手「${stopMatch[1].trim()}」。`);
            return;
          }
          stopTarget = resolved.assistant.id;
        }
        await hob.stopAssistant(stopTarget);
        await sendTextToAccount(account, fromUserId, `⏹️ 已向「${assistantDisplayName(stopTarget)}」发送停止指令。`);
        return;
      }

      if (/^\/status\b/i.test(rawText)) {
        const pendingList = [...pendingApprovals.values()];
        await sendTextToAccount(account, fromUserId, [
          `Hob 连接：${hobConnected ? "已连接" : `未连接（${hobLastError || "连接中"}）`}`,
          `已绑定微信账号：${accounts.length} 个`,
          ...accounts.map((a) => `- ${a.accountId} -> 默认助手 ${assistantDisplayName(activeAssistantForAccount(a))} (${activeAssistantForAccount(a)})`),
          `同步模式：${syncAllAssistants ? "全部助手" : [...watchedAssistants].map((id) => `${assistantDisplayName(id)}(${id})`).join("、")}`,
          `待确认审批：${pendingList.length} 条`,
          ...pendingList.map((ap) => `- #${ap.id} [${assistantDisplayName(ap.assistantId)}] ${ap.title}`),
        ].join("\n"));
        return;
      }

      const approvalParsed = parseWeixinApprovalReply(rawText, [...pendingApprovals.values()]);
      if (approvalParsed) {
        if (approvalParsed.error) {
          await sendTextToAccount(account, fromUserId, `⚠️ ${approvalParsed.error}`);
          return;
        }
        try {
          await hob.answerApproval(approvalParsed.approval.id, approvalParsed.body);
          pendingApprovals.delete(approvalParsed.approval.id);
          const chosenLabel = approvalParsed.body.key
            ? `${approvalParsed.body.key}. ${approvalParsed.approval.options?.find((o) => o.key === approvalParsed.body.key)?.label || ""}`
            : approvalParsed.body.text || "已提交多题回答";
          await sendTextToAccount(account, fromUserId, `✅ 已确认「${approvalParsed.approval.title}」：${chosenLabel}`);
        } catch (error) {
          await sendTextToAccount(account, fromUserId, `❌ 提交审批失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }
    }

    // 解析 "@助手名 内容"
    let sendTargetId = currentAssistant;
    let finalText = rawText;
    if (rawText.startsWith("@")) {
      if (assistantsCache.size === 0) await refreshAssistantsList().catch(() => []);
      const mention = parseAssistantMention(rawText, [...assistantsCache.values()]);
      if (mention?.ambiguous) {
        await sendTextToAccount(account, fromUserId, `⚠️ @${mention.query} 匹配到多个助手：${mention.ambiguous.map((a) => `${a.name}(${a.id})`).join("、")}，请写全名或 ID。`);
        return;
      }
      if (mention?.assistant) {
        sendTargetId = mention.assistant.id;
        finalText = mention.body;
        if (!finalText && pendingMediaItems.length === 0) {
          await sendTextToAccount(account, fromUserId, `请在 @${mention.assistant.name} 后输入要发送的内容。`);
          return;
        }
      }
    }

    if (!watchedAssistants.has(sendTargetId)) {
      watchedAssistants.add(sendTargetId);
      persistBridgeState();
      await ensureSeededAssistant(sendTargetId);
    }

    const uploadedPaths = [];
    const failedNotes = [];
    for (const media of pendingMediaItems) {
      try {
        const buf = await ilink.downloadCdnMedia({
          encryptedQueryParam: media.encryptedQueryParam,
          fullUrl: media.fullUrl,
          aesKeyBase64: media.aesKeyBase64,
          cdnBaseUrl,
        });
        const uploaded = await hob.uploadFile(sendTargetId, buf, media.filename, media.mime);
        if (uploaded?.files?.length) uploadedPaths.push(...uploaded.files);
        else if (uploaded?.file?.path) uploadedPaths.push(uploaded.file.path);
      } catch (error) {
        log(`下载/上传微信媒体失败: ${error instanceof Error ? error.message : String(error)}`);
        failedNotes.push(`[收到${media.kind === "image" ? "图片" : "文件"} ${media.filename}，但下载失败：${error instanceof Error ? error.message : String(error)}]`);
      }
    }
    const combinedText = [finalText, ...failedNotes].filter(Boolean).join("\n").trim();
    if (!combinedText && uploadedPaths.length === 0) return;

    try {
      void maybeSendTyping(account, fromUserId, TypingStatus.TYPING);
      const sent = await hob.sendAssistantMessage(sendTargetId, {
        text: combinedText,
        ...(uploadedPaths.length ? { files: uploadedPaths } : {}),
      });
      if (sent?.item?.id) rememberSentItem(sent.item.id);
    } catch (error) {
      await maybeSendTyping(account, fromUserId, TypingStatus.CANCEL);
      await sendTextToAccount(account, fromUserId, `❌ 发送给「${assistantDisplayName(sendTargetId)}」失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function broadcastToAssistantAccounts(assistantId, handler) {
    const targets = resolveAccountsForAssistant(assistantId);
    for (const account of targets) {
      const recipient = resolveRecipientForAccount(account);
      if (!recipient) continue;
      await handler(account, recipient).catch((error) => {
        log(`推送到微信账号 ${account.accountId} 失败: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  async function handleHobEvent(event) {
    if (!event || typeof event !== "object") return;

    if (event.type === "assistant" && event.assistant?.id) {
      assistantsCache.set(event.assistant.id, event.assistant);
      return;
    }

    if (event.type === "assistant_removed" && event.id) {
      assistantsCache.delete(event.id);
      watchedAssistants.delete(event.id);
      for (const [accId, aid] of Object.entries(activeAssistantByAccount)) {
        if (aid === event.id) delete activeAssistantByAccount[accId];
      }
      persistBridgeState();
      return;
    }

    if (event.type === "router-activity" && isAssistantWatched(event.assistantId) && !event.topicId) {
      if (event.activity) {
        await broadcastToAssistantAccounts(event.assistantId, (acc, recipient) => (
          maybeSendTyping(acc, recipient, TypingStatus.TYPING)
        ));
      }
      return;
    }

    if (event.type === "approval" && event.approval) {
      const approval = event.approval;
      if (!isAssistantWatched(approval.assistantId) || approval.topicId || approval.groupId) return;
      if (approval.status !== "pending") {
        pendingApprovals.delete(approval.id);
        return;
      }
      pendingApprovals.set(approval.id, approval);
      if (pushedApprovalIds.has(approval.id)) return;
      pushedApprovalIds.add(approval.id);
      persistBridgeState();

      await broadcastToAssistantAccounts(approval.assistantId, async (acc, recipient) => {
        await maybeSendTyping(acc, recipient, TypingStatus.CANCEL);
        await sendTextToAccount(acc, recipient, formatApprovalMessage(approval, approvalCardLabel(approval.assistantId)));
      });
      return;
    }

    if (event.type === "job" && event.job) {
      const job = event.job;
      if (!isAssistantWatched(job.assistantId) || job.topicId || job.groupId) return;
      if (!notifyJobEvents) return;
      const prefix = shouldShowAssistantPrefix(job.assistantId) ? assistantDisplayName(job.assistantId) : "";
      const prevStatus = pushedJobStates.get(job.id);
      if (prevStatus === job.status) return;
      if (job.status === "running" && prevStatus === undefined) {
        pushedJobStates.set(job.id, "running");
        persistBridgeState();
        await broadcastToAssistantAccounts(job.assistantId, (acc, recipient) => (
          sendTextToAccount(acc, recipient, formatJobMessage(job, "running", prefix))
        ));
        return;
      }
      if (["done", "stuck", "failed", "stopped"].includes(job.status)) {
        pushedJobStates.set(job.id, job.status);
        persistBridgeState();
        await broadcastToAssistantAccounts(job.assistantId, (acc, recipient) => (
          sendTextToAccount(acc, recipient, formatJobMessage(job, "ended", prefix))
        ));
      }
      return;
    }

    if (event.type === "item" && isAssistantWatched(event.assistantId) && !event.topicId && event.item) {
      const item = event.item;
      if (sentItemIds.has(item.id)) return;

      const prefix = shouldShowAssistantPrefix(event.assistantId) ? `【${assistantDisplayName(event.assistantId)}】\n` : "";
      const mediaCaption = shouldShowAssistantPrefix(event.assistantId) ? `【${assistantDisplayName(event.assistantId)}】` : "";

      if (item.kind === "assistant") {
        if (item.streaming) return;
        const { text: withoutImages, imageUrls } = extractMarkdownImages(item.text || "");
        const clean = formatWeixinMarkdown(withoutImages);
        if (!clean && imageUrls.length === 0) return;
        rememberSentItem(item.id);
        await broadcastToAssistantAccounts(event.assistantId, async (acc, recipient) => {
          await maybeSendTyping(acc, recipient, TypingStatus.CANCEL);
          const fallbackUrls = [];
          for (const imgUrl of imageUrls) {
            try {
              await sendExternalImageUrlToAccount(acc, recipient, imgUrl);
            } catch (error) {
              log(`外链图片转微信原生图片失败 (${imgUrl}): ${error instanceof Error ? error.message : String(error)}`);
              fallbackUrls.push(imgUrl);
            }
          }
          const finalBody = [
            clean,
            ...fallbackUrls.map((u) => `图片链接：${u}`),
          ].filter(Boolean).join("\n\n");
          if (finalBody) {
            await sendTextToAccount(acc, recipient, `${prefix}${finalBody}`);
          }
        });
        return;
      }

      if (item.kind === "image" && item.status === "done" && item.path) {
        rememberSentItem(item.id);
        try {
          const { buffer } = await hob.downloadFile(item.path);
          await broadcastToAssistantAccounts(event.assistantId, (acc, recipient) => (
            sendMediaBufferToAccount(acc, recipient, buffer, basename(item.path), mediaCaption)
          ));
        } catch (error) {
          log(`转发 Hob 图片到微信失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      if (item.kind === "file" && item.path) {
        rememberSentItem(item.id);
        try {
          const { buffer } = await hob.downloadFile(item.path);
          await broadcastToAssistantAccounts(event.assistantId, (acc, recipient) => (
            sendMediaBufferToAccount(acc, recipient, buffer, item.name || basename(item.path), mediaCaption)
          ));
        } catch (error) {
          log(`转发 Hob 文件到微信失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      if (item.kind === "note" && item.files?.length) {
        rememberSentItem(item.id);
        for (const filePath of item.files) {
          try {
            const { buffer } = await hob.downloadFile(filePath);
            await broadcastToAssistantAccounts(event.assistantId, (acc, recipient) => (
              sendMediaBufferToAccount(acc, recipient, buffer, basename(filePath), mediaCaption)
            ));
          } catch {
            /* ignore single attachment failure */
          }
        }
      }
    }
  }

  async function seedInitialHobState() {
    const bootstrap = await hob.getBootstrap().catch(() => null);
    if (Array.isArray(bootstrap?.assistants)) {
      assistantsCache.clear();
      for (const a of bootstrap.assistants) {
        if (a?.id) assistantsCache.set(a.id, a);
      }
    }
    const targets = syncAllAssistants
      ? [...assistantsCache.keys()]
      : [...watchedAssistants];
    await Promise.all(targets.map((id) => ensureSeededAssistant(id)));
    if (Array.isArray(bootstrap?.approvals)) {
      for (const approval of bootstrap.approvals) {
        if (isAssistantWatched(approval.assistantId) && !approval.topicId && !approval.groupId && approval.status === "pending") {
          pendingApprovals.set(approval.id, approval);
        }
      }
    }
  }

  async function runAccountLoop(accountId, signal) {
    const status = { polling: true, lastError: "", pausedUntil: 0 };
    accountRuntimeStatus.set(accountId, status);
    let timeoutMs = 35_000;
    let consecutiveFailures = 0;
    let startedNotified = false;

    while (!signal.aborted) {
      const account = findAccount(accountId);
      if (!account?.botToken) break;
      const baseUrl = (account.baseUrl || defaultBaseUrl).trim();
      if (!startedNotified) {
        startedNotified = true;
        await ilink.notifyStart({ baseUrl, token: account.botToken }).catch(() => {});
      }

      try {
        const resp = await ilink.getUpdates({
          baseUrl,
          token: account.botToken,
          getUpdatesBuf: account.syncBuf || "",
          timeoutMs,
          abortSignal: signal,
        });
        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          timeoutMs = resp.longpolling_timeout_ms;
        }
        const isApiError = (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
        if (isApiError) {
          if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
            status.lastError = "微信登录凭据已过期（-14），请重新扫码登录";
            status.pausedUntil = Date.now() + 60 * 60_000;
            await sleep(60_000, signal);
            continue;
          }
          consecutiveFailures += 1;
          status.lastError = `getUpdates 错误 ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg || ""}`.trim();
          await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal);
          if (consecutiveFailures >= 3) consecutiveFailures = 0;
          continue;
        }

        consecutiveFailures = 0;
        status.lastError = "";
        status.pausedUntil = 0;
        if (resp.get_updates_buf) {
          store.upsertAccount({ accountId, syncBuf: resp.get_updates_buf });
          reloadAccounts();
        }
        for (const msg of resp.msgs || []) {
          const latest = findAccount(accountId) || account;
          await handleInboundWeixinMessage(latest, msg);
        }
      } catch (error) {
        if (signal.aborted) break;
        consecutiveFailures += 1;
        status.lastError = error instanceof Error ? error.message : String(error);
        await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal);
        if (consecutiveFailures >= 3) consecutiveFailures = 0;
      }
    }
    status.polling = false;
  }

  function ensureAccountLoop(accountId) {
    if (!bridgeAbort || bridgeAbort.signal.aborted) return;
    if (accountControllers.has(accountId)) return;
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort();
    bridgeAbort.signal.addEventListener("abort", onParentAbort, { once: true });
    accountControllers.set(accountId, ctrl);
    void runAccountLoop(accountId, ctrl.signal).finally(() => {
      bridgeAbort?.signal.removeEventListener("abort", onParentAbort);
      if (accountControllers.get(accountId) === ctrl) accountControllers.delete(accountId);
    });
  }

  function stopAccountLoop(accountId) {
    const ctrl = accountControllers.get(accountId);
    if (ctrl) {
      ctrl.abort();
      accountControllers.delete(accountId);
    }
    accountRuntimeStatus.delete(accountId);
  }

  async function runHobLoop(signal) {
    if (!config.hobPassword) {
      hobLastError = "未填写 Hob 登录密码（HOB_PASSWORD）";
      return;
    }
    await hob.subscribeEvents({
      abortSignal: signal,
      onConnected: () => {
        hobConnected = true;
        hobLastError = "";
        void seedInitialHobState();
      },
      onError: (error) => {
        hobConnected = false;
        hobLastError = error instanceof Error ? error.message : String(error);
      },
      onEvent: (event) => {
        void handleHobEvent(event);
      },
    });
    hobConnected = false;
  }

  function start() {
    if (bridgeAbort) return;
    bridgeAbort = new AbortController();
    void runHobLoop(bridgeAbort.signal);
    for (const acc of accounts) {
      ensureAccountLoop(acc.accountId);
    }
  }

  async function stop() {
    if (!bridgeAbort) return;
    const ctrl = bridgeAbort;
    bridgeAbort = null;
    ctrl.abort();
    for (const acc of accounts) {
      if (acc.botToken) {
        await ilink.notifyStop({ baseUrl: (acc.baseUrl || defaultBaseUrl).trim(), token: acc.botToken }).catch(() => {});
      }
    }
    accountControllers.clear();
  }

  // -------------------------------------------------------------------------
  // 二维码扫码登录状态机（支持绑定多个微信账号到不同默认助手）
  // -------------------------------------------------------------------------
  async function runQrBackgroundPoller(session) {
    let refreshCount = 1;
    while (!session.done && Date.now() < session.expiresAtMs && !bridgeAbort?.signal.aborted) {
      try {
        const res = await ilink.pollQRStatus({
          baseUrl: session.pollBaseUrl,
          qrcode: session.qrcode,
          verifyCode: session.pendingVerifyCode,
          timeoutMs: 35_000,
          abortSignal: session.abortController.signal,
        });
        if (session.done) return;

        switch (res.status) {
          case "wait":
            session.status = "wait";
            session.message = "等待手机微信扫码...";
            break;
          case "scaned":
            session.pendingVerifyCode = undefined;
            session.status = "scaned";
            session.message = "已扫码，请在手机微信点击确认登录";
            break;
          case "scaned_but_redirect":
            if (res.redirect_host) session.pollBaseUrl = `https://${res.redirect_host}`;
            session.status = "scaned";
            session.message = "已扫码，正在校验区域网关...";
            break;
          case "need_verifycode":
            session.status = "need_verifycode";
            session.message = "请在下方输入手机微信显示的数字验证码";
            break;
          case "binded_redirect":
            if (accounts.length > 0) {
              session.status = "confirmed";
              session.pollState = "done";
              session.message = "已绑定当前微信 ClawBot";
              session.done = true;
              return;
            }
            session.status = "error";
            session.pollState = "error";
            session.message = "该 Bot 已绑定过其他客户端，请先在微信端解绑或重新扫码";
            session.done = true;
            return;
          case "expired":
          case "verify_code_blocked":
            session.pendingVerifyCode = undefined;
            refreshCount += 1;
            if (refreshCount > 3) {
              session.status = "expired";
              session.pollState = "error";
              session.message = "二维码多次失效，请重新发起登录";
              session.done = true;
              return;
            }
            {
              const refreshed = await ilink.fetchQRCode({
                baseUrl: defaultBaseUrl,
                botType: DEFAULT_BOT_TYPE,
                localTokenList: accounts.map((a) => a.botToken).slice(-10),
              });
              session.qrcode = refreshed.qrcode;
              session.qrcodeUrl = refreshed.qrcode_img_content;
              session.pollBaseUrl = defaultBaseUrl;
              session.status = "wait";
              session.message = "二维码已刷新，请重新扫码";
            }
            break;
          case "confirmed":
            if (!res.ilink_bot_id || !res.bot_token) {
              session.status = "error";
              session.pollState = "error";
              session.message = "登录失败：服务器未返回 bot_token 或 ilink_bot_id";
              session.done = true;
              return;
            }
            {
              const targetAid = session.bindAssistantId || defaultAssistantId;
              const saved = store.upsertAccount({
                accountId: res.ilink_bot_id,
                botToken: res.bot_token,
                baseUrl: res.baseurl || defaultBaseUrl,
                boundUserId: res.ilink_user_id || "",
                defaultAssistantId: targetAid,
                syncBuf: "",
                contextTokens: {},
              });
              reloadAccounts();
              watchedAssistants.add(targetAid);
              if (saved.boundUserId) {
                lastActiveUserId = saved.boundUserId;
              }
              lastActiveAccountId = saved.accountId;
              persistBridgeState();
              ensureAccountLoop(saved.accountId);
              void ensureSeededAssistant(targetAid);

              session.boundAccountId = saved.accountId;
              session.status = "confirmed";
              session.pollState = "done";
              session.message = `微信扫码绑定成功！（${saved.accountId} -> ${assistantDisplayName(targetAid)}）`;
              session.done = true;
              onAuthChanged?.();
            }
            return;
        }
      } catch (error) {
        if (session.done || session.abortController.signal.aborted) return;
        session.message = `等待扫码中（网络重试：${error instanceof Error ? error.message : String(error)}）`;
        await sleep(1500, session.abortController.signal);
      }
    }
    if (!session.done) {
      session.status = "expired";
      session.pollState = "error";
      session.message = "登录二维码已超时，请重新发起";
      session.done = true;
    }
  }

  async function startQrLogin({ force = false, assistantId = "" } = {}) {
    const bindAssistantId = String(assistantId || "").trim() || defaultAssistantId;
    if (!force && activeQr && !activeQr.done && activeQr.bindAssistantId === bindAssistantId && Date.now() < activeQr.expiresAtMs) {
      return activeQr;
    }
    if (activeQr) activeQr.abortController.abort();

    const qrResp = await ilink.fetchQRCode({
      baseUrl: defaultBaseUrl,
      botType: DEFAULT_BOT_TYPE,
      localTokenList: accounts.map((a) => a.botToken).slice(-10),
    });
    const token = randomUUID();
    const expiresAtMs = Date.now() + 5 * 60_000;
    const session = {
      token,
      bindAssistantId,
      qrcode: qrResp.qrcode,
      qrcodeUrl: qrResp.qrcode_img_content,
      displayUrl: qrResp.qrcode_img_content,
      pollBaseUrl: defaultBaseUrl,
      status: "wait",
      pollState: "pending",
      message: `请使用手机微信扫描二维码绑定到「${assistantDisplayName(bindAssistantId)}」`,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      done: false,
      abortController: new AbortController(),
    };
    activeQr = session;
    void runQrBackgroundPoller(session);
    return session;
  }

  function pollQrLogin() {
    if (!activeQr) return { state: "error", message: "当前没有进行中的扫码登录" };
    if (activeQr.pollState === "done") return { state: "done", status: activeQr.status, message: activeQr.message };
    if (activeQr.pollState === "error") return { state: "error", status: activeQr.status, message: activeQr.message };
    return { state: "pending", status: activeQr.status, message: activeQr.message, qrcodeUrl: activeQr.qrcodeUrl };
  }

  function getLoginStatus() {
    if (accounts.length === 0) {
      return {
        signedIn: false,
        startLabel: "微信扫码登录",
        detail: "未绑定微信 ClawBot，点击登录或对主助手说「登录微信」生成二维码",
      };
    }
    const primary = primaryAccount();
    const anyPaused = accounts.some((a) => (accountRuntimeStatus.get(a.accountId)?.pausedUntil || 0) > Date.now());
    return {
      signedIn: true,
      account: accounts.length === 1 ? (primary.accountId || "weixin-clawbot") : `${accounts.length} 个微信账号`,
      detail: [
        `已绑定 ${accounts.map((a) => a.accountId).join("、")}`,
        primary?.boundUserId ? `主用户 ${primary.boundUserId}` : null,
        anyPaused ? "存在凭据已过期账号，请重新扫码" : null,
      ].filter(Boolean).join(" · "),
    };
  }

  async function logout(accountId = "") {
    if (activeQr) activeQr.abortController.abort();
    activeQr = null;
    if (accountId) {
      const target = findAccount(accountId);
      if (target?.botToken) {
        await ilink.notifyStop({ baseUrl: (target.baseUrl || defaultBaseUrl).trim(), token: target.botToken }).catch(() => {});
      }
      stopAccountLoop(accountId);
      store.removeAccount(accountId);
      reloadAccounts();
      delete activeAssistantByAccount[accountId];
      delete pairedUsersByAccount[accountId];
      persistBridgeState();
      onAuthChanged?.();
      return;
    }

    for (const acc of accounts) {
      if (acc.botToken) {
        await ilink.notifyStop({ baseUrl: (acc.baseUrl || defaultBaseUrl).trim(), token: acc.botToken }).catch(() => {});
      }
      stopAccountLoop(acc.accountId);
    }
    store.clearAllAccounts();
    reloadAccounts();
    for (const k of Object.keys(activeAssistantByAccount)) delete activeAssistantByAccount[k];
    for (const k of Object.keys(pairedUsersByAccount)) delete pairedUsersByAccount[k];
    typingTicketCache.clear();
    persistBridgeState();
    onAuthChanged?.();
  }

  function bindAccountAssistant(accountId, assistantId) {
    const acc = findAccount(accountId);
    if (!acc) throw new Error(`未找到微信账号：${accountId}`);
    const aid = String(assistantId || "").trim() || defaultAssistantId;
    store.upsertAccount({ accountId, defaultAssistantId: aid });
    reloadAccounts();
    activeAssistantByAccount[accountId] = aid;
    watchedAssistants.add(aid);
    persistBridgeState();
    void ensureSeededAssistant(aid);
    return findAccount(accountId);
  }

  function getQrSession(token) {
    return activeQr?.token === token ? activeQr : null;
  }

  function submitVerifyCode(token, code) {
    if (activeQr && (!token || activeQr.token === token)) activeQr.pendingVerifyCode = code;
  }

  function getStatus() {
    const primary = primaryAccount();
    const pair = getActivePairingCode();
    return {
      weixinSignedIn: accounts.length > 0,
      accountId: primary?.accountId || "",
      boundUserId: primary?.boundUserId || "",
      lastActiveUserId,
      pushRecipient: resolveRecipientForAccount(primary),
      weixinPolling: [...accountRuntimeStatus.values()].some((s) => s.polling),
      weixinLastError: [...accountRuntimeStatus.values()].map((s) => s.lastError).filter(Boolean).join("; "),
      hobConnected,
      hobLastError,
      dmPolicy,
      ...(pair ? { pairingCode: pair } : {}),
      targetAssistantId: activeAssistantForAccount(primary),
      defaultAssistantId,
      watchedAssistants: [...watchedAssistants],
      syncAllAssistants,
      accounts: accounts.map((a) => ({
        accountId: a.accountId,
        boundUserId: a.boundUserId || "",
        defaultAssistantId: a.defaultAssistantId || defaultAssistantId,
        activeAssistantId: activeAssistantForAccount(a),
        polling: accountRuntimeStatus.get(a.accountId)?.polling === true,
        lastError: accountRuntimeStatus.get(a.accountId)?.lastError || "",
      })),
      pendingApprovals: [...pendingApprovals.values()].map((ap) => ({ id: ap.id, assistantId: ap.assistantId, title: ap.title })),
    };
  }

  return {
    start,
    stop,
    startQrLogin,
    pollQrLogin,
    getLoginStatus,
    logout,
    bindAccountAssistant,
    generatePairingCode,
    getQrSession,
    submitVerifyCode,
    getStatus,
    sendToWeixin: async (text, userId = "", accountId = "") => {
      const acc = (accountId && findAccount(accountId)) || primaryAccount();
      return sendTextToAccount(acc, userId || resolveRecipientForAccount(acc), text);
    },
    sendFileToWeixin: async (filePath, caption = "", userId = "", accountId = "") => {
      const acc = (accountId && findAccount(accountId)) || primaryAccount();
      const recipient = userId || resolveRecipientForAccount(acc);
      const { buffer } = await hob.downloadFile(filePath);
      await sendMediaBufferToAccount(acc, recipient, buffer, basename(filePath), caption);
      return { recipient, filePath };
    },
    handleInboundWeixinMessage: (msg, accountId = "") => {
      const acc = (accountId && findAccount(accountId)) || primaryAccount();
      return handleInboundWeixinMessage(acc, msg);
    },
    handleHobEvent,
  };
}
