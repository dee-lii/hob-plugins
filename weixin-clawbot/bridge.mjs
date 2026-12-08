/**
 * 微信官方 ClawBot <-> Hob 主助手双向桥接核心：
 * - 管理微信二维码扫码登录与凭据持久化
 * - 维持 iLink getupdates 长轮询，将微信消息/图片/文件/审批回复/斜杠命令转给 Hob
 * - 订阅 Hob /api/events SSE，实时回传主助手回复、审批请求、后台任务通知与文件媒体
 */
import { randomUUID } from "node:crypto";
import { extname, basename } from "node:path";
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
  qrPage,
  log = (...args) => console.error("[weixin-clawbot]", ...args),
  onAuthChanged,
}) {
  const defaultAssistantId = (config.targetAssistantId || "hob").trim() || "hob";
  const syncAllAssistants = config.syncAllAssistants === true;
  const cdnBaseUrl = (config.cdnBaseUrl || DEFAULT_ILINK_CDN_BASE_URL).trim();
  const defaultBaseUrl = (config.baseUrl || DEFAULT_ILINK_BASE_URL).trim();
  const configuredAllowIds = parseAllowList(config.allowUserIds);
  const configuredPushTarget = (config.pushTargetUserId || "").trim();
  const notifyJobEvents = config.notifyJobEvents !== false;
  const sendTypingEnabled = config.sendTyping !== false;

  let credentials = store.loadCredentials();
  if (!credentials && config.manualBotToken?.trim()) {
    credentials = {
      botToken: config.manualBotToken.trim(),
      accountId: "manual-token",
      baseUrl: defaultBaseUrl,
      boundUserId: configuredAllowIds[0] || configuredPushTarget || "",
      source: "config",
    };
  }

  const persisted = store.loadBridgeState();
  const sentItemIds = new Set(persisted.sentItemIds);
  const pushedApprovalIds = new Set(persisted.pushedApprovalIds);
  const pushedJobStates = new Map(Object.entries(persisted.pushedJobStates || {}));
  let lastActiveUserId = persisted.lastActiveUserId || "";
  let activeAssistantId = persisted.activeAssistantId || defaultAssistantId;
  const watchedAssistants = new Set([
    defaultAssistantId,
    activeAssistantId,
    ...(persisted.watchedAssistantIds || []),
  ]);
  const assistantsCache = new Map();
  const seededAssistants = new Set();

  const seenInboundMsgIds = new Set();
  const pendingApprovals = new Map();
  const typingTicketCache = new Map();
  let lastTypingSentAt = 0;

  let bridgeAbort = null;
  let hobConnected = false;
  let hobLastError = "";
  let weixinPolling = false;
  let weixinLastError = "";
  let sessionPausedUntil = 0;

  // 进行中的扫码登录状态
  let activeQr = null;
  const qrSessions = new Map();

  function persistBridgeState() {
    store.saveBridgeState({
      sentItemIds: [...sentItemIds],
      pushedApprovalIds: [...pushedApprovalIds],
      pushedJobStates: Object.fromEntries(pushedJobStates),
      lastActiveUserId,
      activeAssistantId,
      watchedAssistantIds: [...watchedAssistants],
    });
  }

  function assistantDisplayName(assistantId) {
    return assistantsCache.get(assistantId)?.name || assistantId;
  }

  function isAssistantWatched(assistantId) {
    return syncAllAssistants || watchedAssistants.has(assistantId);
  }

  function shouldShowAssistantPrefix(assistantId) {
    return syncAllAssistants || watchedAssistants.size > 1 || assistantId !== defaultAssistantId;
  }

  function approvalCardLabel(assistantId) {
    return shouldShowAssistantPrefix(assistantId) ? assistantDisplayName(assistantId) : "Hob";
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

  function rememberSentItem(id) {
    if (!id) return;
    sentItemIds.add(id);
    if (sentItemIds.size > 600) {
      const oldest = sentItemIds.values().next().value;
      sentItemIds.delete(oldest);
    }
    persistBridgeState();
  }

  function currentApiBaseUrl() {
    return (credentials?.baseUrl || defaultBaseUrl).trim();
  }

  function currentBotToken() {
    return credentials?.botToken?.trim() || "";
  }

  function isUserAllowed(userId) {
    if (!userId) return false;
    if (configuredAllowIds.length > 0) return configuredAllowIds.includes(userId);
    if (credentials?.boundUserId) return credentials.boundUserId === userId;
    return true;
  }

  function resolvePushRecipient() {
    if (configuredPushTarget && store.getContextToken(configuredPushTarget)) return configuredPushTarget;
    if (lastActiveUserId && store.getContextToken(lastActiveUserId)) return lastActiveUserId;
    if (credentials?.boundUserId && store.getContextToken(credentials.boundUserId)) return credentials.boundUserId;
    if (configuredPushTarget) return configuredPushTarget;
    if (lastActiveUserId) return lastActiveUserId;
    if (credentials?.boundUserId) return credentials.boundUserId;
    return configuredAllowIds[0] || "";
  }

  async function sendTextToWeixin(userId, text) {
    const token = currentBotToken();
    if (!token) throw new Error("微信 ClawBot 尚未登录");
    if (!userId) throw new Error("尚未确定接收消息的微信用户，请先从微信给 ClawBot 发一条消息");
    const contextToken = store.getContextToken(userId);
    const chunks = splitWeixinText(text);
    for (const chunk of chunks) {
      await ilink.sendText({
        baseUrl: currentApiBaseUrl(),
        token,
        toUserId: userId,
        text: chunk,
        contextToken,
      });
    }
    return { chunks: chunks.length };
  }

  async function sendMediaBufferToWeixin(userId, buffer, filename, caption = "") {
    const token = currentBotToken();
    if (!token) throw new Error("微信 ClawBot 尚未登录");
    if (!userId) throw new Error("尚未确定接收文件的微信用户");
    const contextToken = store.getContextToken(userId);
    const baseUrl = currentApiBaseUrl();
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
      token,
    });

    if (caption?.trim()) {
      await ilink.sendText({
        baseUrl,
        token,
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

    await ilink.sendMessage({
      baseUrl,
      token,
      toUserId: userId,
      contextToken,
      items: [item],
    });
  }

  async function maybeSendTyping(userId, status) {
    if (!sendTypingEnabled || !userId || !currentBotToken()) return;
    if (status === TypingStatus.TYPING && Date.now() - lastTypingSentAt < 12_000) return;
    try {
      let ticket = typingTicketCache.get(userId);
      if (!ticket) {
        const cfg = await ilink.getConfig({
          baseUrl: currentApiBaseUrl(),
          token: currentBotToken(),
          ilinkUserId: userId,
          contextToken: store.getContextToken(userId),
        });
        ticket = cfg?.typing_ticket || "";
        if (ticket) typingTicketCache.set(userId, ticket);
      }
      if (!ticket) return;
      await ilink.sendTyping({
        baseUrl: currentApiBaseUrl(),
        token: currentBotToken(),
        ilinkUserId: userId,
        typingTicket: ticket,
        status,
      });
      if (status === TypingStatus.TYPING) lastTypingSentAt = Date.now();
    } catch {
      /* typing 状态不影响主消息 */
    }
  }

  async function handleInboundWeixinMessage(msg) {
    if (!msg || (msg.message_type !== undefined && msg.message_type !== MessageType.USER)) return;
    const dedupeKey = msg.message_id || msg.client_id;
    if (dedupeKey) {
      if (seenInboundMsgIds.has(dedupeKey)) return;
      seenInboundMsgIds.add(dedupeKey);
      if (seenInboundMsgIds.size > 1000) {
        seenInboundMsgIds.delete(seenInboundMsgIds.values().next().value);
      }
    }

    const fromUserId = msg.from_user_id || "";
    if (!fromUserId) return;

    if (!isUserAllowed(fromUserId)) {
      log(`拦截未授权微信用户消息: ${fromUserId}`);
      if (msg.context_token) {
        await ilink.sendText({
          baseUrl: currentApiBaseUrl(),
          token: currentBotToken(),
          toUserId: fromUserId,
          text: "当前 Hob 仅对已绑定的微信账号开放访问。",
          contextToken: msg.context_token,
        }).catch(() => {});
      }
      return;
    }

    if (msg.context_token) store.saveContextToken(fromUserId, msg.context_token);
    lastActiveUserId = fromUserId;
    persistBridgeState();

    // 若之前没有绑定主用户，则记录首个授权用户
    if (credentials && !credentials.boundUserId) {
      credentials = { ...credentials, boundUserId: fromUserId };
      store.saveCredentials(credentials);
    }

    const textParts = [];
    const pendingMediaItems = [];
    for (const item of msg.item_list || []) {
      if (item.type === MessageItemType.TEXT && item.text_item?.text) {
        let line = item.text_item.text;
        if (item.ref_msg?.title) {
          line = `[引用：${item.ref_msg.title}]\n${line}`;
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
    if (!rawText && pendingMediaItems.length === 0) return;

    // 多助手管理指令（无附件时生效）
    if (pendingMediaItems.length === 0) {
      if (/^\/help\b/i.test(rawText)) {
        await sendTextToWeixin(fromUserId, [
          "【Hob 微信助手指令】",
          "- 直接发送文字、图片或文件即可对话当前默认助手",
          "- /assistants（或 /list）：查看所有助手及当前状态",
          "- /use <助手名或id>：切换默认对话的助手",
          "- @助手名 <内容>：单条消息定向发给指定助手（支持带图片/文件）",
          "- /watch <助手> / /unwatch <助手>：开启或取消某个助手的消息推送",
          "- 遇到待确认审批时，直接回复 A / B / C 或 同意 / 拒绝（多条待批可用 #<id> A）",
          "- /stop [助手]：停止当前（或指定）助手回合",
          "- /status：查看连接、默认助手与待确认审批状态",
        ].join("\n"));
        return;
      }

      if (/^\/(?:assistants|list)\b/i.test(rawText)) {
        const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
        if (!list.length) {
          await sendTextToWeixin(fromUserId, "未获取到助手列表，请确认 Hob 已连接。");
          return;
        }
        const visible = list.filter((a) => !a.hidden);
        const hidden = list.filter((a) => a.hidden);
        const formatRow = (a) => {
          const marks = [
            a.id === activeAssistantId ? "当前默认" : null,
            isAssistantWatched(a.id) ? "同步中" : null,
          ].filter(Boolean);
          return `- ${a.name} (${a.id})${a.duty ? ` · ${a.duty}` : ""}${marks.length ? ` [${marks.join(" / ")}]` : ""}`;
        };
        const lines = [
          `【Hob 助手列表】（当前默认：${assistantDisplayName(activeAssistantId)}）`,
          ...visible.map(formatRow),
          ...(hidden.length ? ["", "收起的助手：", ...hidden.map(formatRow)] : []),
          "",
          "发送「/use 助手名」切换默认助手，或「@助手名 内容」单次点名。",
        ];
        await sendTextToWeixin(fromUserId, lines.join("\n"));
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
          await sendTextToWeixin(fromUserId, `⚠️ ${hint}`);
          return;
        }
        activeAssistantId = resolved.assistant.id;
        watchedAssistants.add(activeAssistantId);
        persistBridgeState();
        await ensureSeededAssistant(activeAssistantId);
        await sendTextToWeixin(fromUserId, `✅ 默认对话助手已切换为：${resolved.assistant.name}（${resolved.assistant.id}）`);
        return;
      }

      const watchMatch = /^\/(watch|unwatch)\s+(.+)$/i.exec(rawText);
      if (watchMatch) {
        const isWatch = watchMatch[1].toLowerCase() === "watch";
        const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
        const resolved = resolveAssistantMatch(watchMatch[2], list);
        if (!resolved.ok) {
          await sendTextToWeixin(fromUserId, `⚠️ 未能唯一匹配助手「${watchMatch[2].trim()}」，发送 /assistants 查看列表。`);
          return;
        }
        if (isWatch) {
          watchedAssistants.add(resolved.assistant.id);
          await ensureSeededAssistant(resolved.assistant.id);
          persistBridgeState();
          await sendTextToWeixin(fromUserId, `🔔 已开启「${resolved.assistant.name}」的微信消息同步。`);
        } else {
          watchedAssistants.delete(resolved.assistant.id);
          persistBridgeState();
          await sendTextToWeixin(fromUserId, `🔕 已关闭「${resolved.assistant.name}」的微信消息同步。`);
        }
        return;
      }

      const stopMatch = /^\/stop(?:\s+(.+))?$/i.exec(rawText);
      if (stopMatch) {
        let stopTarget = activeAssistantId;
        if (stopMatch[1]?.trim()) {
          const list = await refreshAssistantsList().catch(() => [...assistantsCache.values()]);
          const resolved = resolveAssistantMatch(stopMatch[1], list);
          if (!resolved.ok) {
            await sendTextToWeixin(fromUserId, `⚠️ 未找到要停止的助手「${stopMatch[1].trim()}」。`);
            return;
          }
          stopTarget = resolved.assistant.id;
        }
        await hob.stopAssistant(stopTarget);
        await sendTextToWeixin(fromUserId, `⏹️ 已向「${assistantDisplayName(stopTarget)}」发送停止指令。`);
        return;
      }

      if (/^\/status\b/i.test(rawText)) {
        const pendingList = [...pendingApprovals.values()];
        await sendTextToWeixin(fromUserId, [
          `Hob 连接：${hobConnected ? "已连接" : `未连接（${hobLastError || "连接中"}）`}`,
          `微信轮询：${weixinPolling ? "运行中" : "未启动"}`,
          `当前默认助手：${assistantDisplayName(activeAssistantId)} (${activeAssistantId})`,
          `同步模式：${syncAllAssistants ? "全部助手" : [...watchedAssistants].map((id) => `${assistantDisplayName(id)}(${id})`).join("、")}`,
          `待确认审批：${pendingList.length} 条`,
          ...pendingList.map((ap) => `- #${ap.id} [${assistantDisplayName(ap.assistantId)}] ${ap.title}`),
        ].join("\n"));
        return;
      }

      // 检查是否是在回答 Hob 的审批确认卡
      const approvalParsed = parseWeixinApprovalReply(rawText, [...pendingApprovals.values()]);
      if (approvalParsed) {
        if (approvalParsed.error) {
          await sendTextToWeixin(fromUserId, `⚠️ ${approvalParsed.error}`);
          return;
        }
        try {
          await hob.answerApproval(approvalParsed.approval.id, approvalParsed.body);
          pendingApprovals.delete(approvalParsed.approval.id);
          const chosenLabel = approvalParsed.body.key
            ? `${approvalParsed.body.key}. ${approvalParsed.approval.options?.find((o) => o.key === approvalParsed.body.key)?.label || ""}`
            : approvalParsed.body.text || "已提交多题回答";
          await sendTextToWeixin(fromUserId, `✅ 已确认「${approvalParsed.approval.title}」：${chosenLabel}`);
        } catch (error) {
          await sendTextToWeixin(fromUserId, `❌ 提交审批失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }
    }

    // 检查是否通过 "@助手名 内容" 单条点名其他助手
    let sendTargetId = activeAssistantId;
    let finalText = rawText;
    if (rawText.startsWith("@")) {
      if (assistantsCache.size === 0) await refreshAssistantsList().catch(() => []);
      const mention = parseAssistantMention(rawText, [...assistantsCache.values()]);
      if (mention?.ambiguous) {
        await sendTextToWeixin(fromUserId, `⚠️ @${mention.query} 匹配到多个助手：${mention.ambiguous.map((a) => `${a.name}(${a.id})`).join("、")}，请写全名或 ID。`);
        return;
      }
      if (mention?.assistant) {
        sendTargetId = mention.assistant.id;
        finalText = mention.body;
        if (!finalText && pendingMediaItems.length === 0) {
          await sendTextToWeixin(fromUserId, `请在 @${mention.assistant.name} 后输入要发送的内容。`);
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

    // 转发给目标 Hob 助手
    try {
      void maybeSendTyping(fromUserId, TypingStatus.TYPING);
      const sent = await hob.sendAssistantMessage(sendTargetId, {
        text: combinedText,
        ...(uploadedPaths.length ? { files: uploadedPaths } : {}),
      });
      if (sent?.item?.id) rememberSentItem(sent.item.id);
    } catch (error) {
      await maybeSendTyping(fromUserId, TypingStatus.CANCEL);
      await sendTextToWeixin(fromUserId, `❌ 发送给「${assistantDisplayName(sendTargetId)}」失败：${error instanceof Error ? error.message : String(error)}`);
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
      if (activeAssistantId === event.id) activeAssistantId = defaultAssistantId;
      persistBridgeState();
      return;
    }

    if (event.type === "router-activity" && isAssistantWatched(event.assistantId) && !event.topicId) {
      const recipient = resolvePushRecipient();
      if (event.activity && recipient) {
        void maybeSendTyping(recipient, TypingStatus.TYPING);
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

      const recipient = resolvePushRecipient();
      if (recipient && currentBotToken()) {
        await sendTextToWeixin(recipient, formatApprovalMessage(approval, approvalCardLabel(approval.assistantId))).catch((error) => {
          log(`推送审批消息到微信失败: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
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
        const recipient = resolvePushRecipient();
        if (recipient && currentBotToken()) {
          await sendTextToWeixin(recipient, formatJobMessage(job, "running", prefix)).catch(() => {});
        }
        return;
      }
      if (["done", "stuck", "failed", "stopped"].includes(job.status)) {
        pushedJobStates.set(job.id, job.status);
        persistBridgeState();
        const recipient = resolvePushRecipient();
        if (recipient && currentBotToken()) {
          await sendTextToWeixin(recipient, formatJobMessage(job, "ended", prefix)).catch(() => {});
        }
      }
      return;
    }

    if (event.type === "item" && isAssistantWatched(event.assistantId) && !event.topicId && event.item) {
      const item = event.item;
      if (sentItemIds.has(item.id)) return;

      const recipient = resolvePushRecipient();
      if (!recipient || !currentBotToken()) return;

      const prefix = shouldShowAssistantPrefix(event.assistantId) ? `【${assistantDisplayName(event.assistantId)}】\n` : "";
      const mediaCaption = shouldShowAssistantPrefix(event.assistantId) ? `【${assistantDisplayName(event.assistantId)}】` : "";

      if (item.kind === "assistant") {
        if (item.streaming) return;
        const clean = formatWeixinMarkdown(item.text || "");
        if (!clean) return;
        rememberSentItem(item.id);
        await maybeSendTyping(recipient, TypingStatus.CANCEL);
        await sendTextToWeixin(recipient, `${prefix}${clean}`).catch((error) => {
          log(`回传助手消息到微信失败: ${error instanceof Error ? error.message : String(error)}`);
        });
        return;
      }

      if (item.kind === "image" && item.status === "done" && item.path) {
        rememberSentItem(item.id);
        try {
          const { buffer } = await hob.downloadFile(item.path);
          await sendMediaBufferToWeixin(recipient, buffer, basename(item.path), mediaCaption);
        } catch (error) {
          log(`转发 Hob 图片到微信失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      if (item.kind === "file" && item.path) {
        rememberSentItem(item.id);
        try {
          const { buffer } = await hob.downloadFile(item.path);
          await sendMediaBufferToWeixin(recipient, buffer, item.name || basename(item.path), mediaCaption);
        } catch (error) {
          log(`转发 Hob 文件到微信失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      if (item.kind === "note") {
        if (item.files?.length) {
          rememberSentItem(item.id);
          for (const filePath of item.files) {
            try {
              const { buffer } = await hob.downloadFile(filePath);
              await sendMediaBufferToWeixin(recipient, buffer, basename(filePath), mediaCaption);
            } catch {
              /* ignore single attachment failure */
            }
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

  async function runWeixinLoop(signal) {
    weixinPolling = true;
    let getUpdatesBuf = store.loadSyncBuf();
    let timeoutMs = 35_000;
    let consecutiveFailures = 0;
    let startedNotified = false;

    while (!signal.aborted) {
      const token = currentBotToken();
      if (!token) {
        await sleep(1500, signal);
        continue;
      }
      if (!startedNotified) {
        startedNotified = true;
        await ilink.notifyStart({ baseUrl: currentApiBaseUrl(), token }).catch(() => {});
      }

      try {
        const resp = await ilink.getUpdates({
          baseUrl: currentApiBaseUrl(),
          token,
          getUpdatesBuf,
          timeoutMs,
          abortSignal: signal,
        });
        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          timeoutMs = resp.longpolling_timeout_ms;
        }
        const isApiError = (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
        if (isApiError) {
          if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
            weixinLastError = "微信登录凭据已过期（-14），请重新扫码登录";
            sessionPausedUntil = Date.now() + 60 * 60_000;
            await sleep(60_000, signal);
            continue;
          }
          consecutiveFailures += 1;
          weixinLastError = `getUpdates 错误 ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg || ""}`.trim();
          await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal);
          if (consecutiveFailures >= 3) consecutiveFailures = 0;
          continue;
        }

        consecutiveFailures = 0;
        weixinLastError = "";
        sessionPausedUntil = 0;
        if (resp.get_updates_buf) {
          getUpdatesBuf = resp.get_updates_buf;
          store.saveSyncBuf(getUpdatesBuf);
        }
        for (const msg of resp.msgs || []) {
          await handleInboundWeixinMessage(msg);
        }
      } catch (error) {
        if (signal.aborted) break;
        consecutiveFailures += 1;
        weixinLastError = error instanceof Error ? error.message : String(error);
        await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal);
        if (consecutiveFailures >= 3) consecutiveFailures = 0;
      }
    }
    weixinPolling = false;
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
    void runWeixinLoop(bridgeAbort.signal);
  }

  async function stop() {
    if (!bridgeAbort) return;
    const ctrl = bridgeAbort;
    bridgeAbort = null;
    ctrl.abort();
    const token = currentBotToken();
    if (token) {
      await ilink.notifyStop({ baseUrl: currentApiBaseUrl(), token }).catch(() => {});
    }
    qrPage?.close();
  }

  // -------------------------------------------------------------------------
  // 二维码扫码登录状态机（供 hob/login 工具与对话工具共用）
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
            if (res.redirect_host) {
              session.pollBaseUrl = `https://${res.redirect_host}`;
            }
            session.status = "scaned";
            session.message = "已扫码，正在校验区域网关...";
            break;
          case "need_verifycode":
            session.status = "need_verifycode";
            session.message = "请在本地二维码页面输入手机微信显示的数字验证码";
            break;
          case "binded_redirect":
            if (currentBotToken()) {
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
                localTokenList: currentBotToken() ? [currentBotToken()] : [],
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
            credentials = {
              botToken: res.bot_token,
              accountId: res.ilink_bot_id,
              baseUrl: res.baseurl || defaultBaseUrl,
              boundUserId: res.ilink_user_id || "",
              updatedAt: new Date().toISOString(),
            };
            store.saveCredentials(credentials);
            if (credentials.boundUserId) {
              lastActiveUserId = credentials.boundUserId;
              persistBridgeState();
            }
            sessionPausedUntil = 0;
            weixinLastError = "";
            session.status = "confirmed";
            session.pollState = "done";
            session.message = "微信扫码绑定成功！";
            session.done = true;
            onAuthChanged?.();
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

  async function startQrLogin({ force = false } = {}) {
    if (!force && activeQr && !activeQr.done && Date.now() < activeQr.expiresAtMs) {
      return activeQr;
    }
    if (activeQr) activeQr.abortController.abort();

    const qrResp = await ilink.fetchQRCode({
      baseUrl: defaultBaseUrl,
      botType: DEFAULT_BOT_TYPE,
      localTokenList: currentBotToken() ? [currentBotToken()] : [],
    });
    const token = randomUUID();
    const expiresAtMs = Date.now() + 5 * 60_000;
    const session = {
      token,
      qrcode: qrResp.qrcode,
      qrcodeUrl: qrResp.qrcode_img_content,
      displayUrl: qrResp.qrcode_img_content,
      pollBaseUrl: defaultBaseUrl,
      status: "wait",
      pollState: "pending",
      message: "请使用手机微信扫描二维码并确认",
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      done: false,
      abortController: new AbortController(),
    };
    activeQr = session;
    qrSessions.set(token, session);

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
    const token = currentBotToken();
    if (!token) {
      return {
        signedIn: false,
        startLabel: "微信扫码登录",
        detail: "未绑定微信 ClawBot，点击登录生成二维码",
      };
    }
    return {
      signedIn: true,
      account: credentials.accountId || "weixin-clawbot",
      detail: [
        `已绑定 ${credentials.accountId || "微信 ClawBot"}`,
        credentials.boundUserId ? `主用户 ${credentials.boundUserId}` : null,
        sessionPausedUntil > Date.now() ? "凭据已过期，请重新扫码" : null,
      ].filter(Boolean).join(" · "),
    };
  }

  async function logout() {
    if (activeQr) activeQr.abortController.abort();
    activeQr = null;
    const token = currentBotToken();
    if (token) {
      await ilink.notifyStop({ baseUrl: currentApiBaseUrl(), token }).catch(() => {});
    }
    credentials = null;
    store.clearCredentials();
    store.clearSyncBuf();
    store.clearContextTokens();
    typingTicketCache.clear();
    onAuthChanged?.();
  }

  function getQrSession(token) {
    return qrSessions.get(token);
  }

  function submitVerifyCode(token, code) {
    const s = qrSessions.get(token);
    if (s) s.pendingVerifyCode = code;
  }

  function getStatus() {
    return {
      weixinSignedIn: Boolean(currentBotToken()),
      accountId: credentials?.accountId || "",
      boundUserId: credentials?.boundUserId || "",
      lastActiveUserId,
      pushRecipient: resolvePushRecipient(),
      weixinPolling,
      weixinLastError,
      hobConnected,
      hobLastError,
      targetAssistantId: activeAssistantId,
      defaultAssistantId,
      watchedAssistants: [...watchedAssistants],
      syncAllAssistants,
      pendingApprovals: [...pendingApprovals.values()].map((ap) => ({ id: ap.id, title: ap.title })),
    };
  }

  return {
    start,
    stop,
    startQrLogin,
    pollQrLogin,
    getLoginStatus,
    logout,
    getQrSession,
    submitVerifyCode,
    getStatus,
    sendToWeixin: async (text, userId) => sendTextToWeixin(userId || resolvePushRecipient(), text),
    sendFileToWeixin: async (filePath, caption, userId) => {
      const recipient = userId || resolvePushRecipient();
      const { buffer } = await hob.downloadFile(filePath);
      await sendMediaBufferToWeixin(recipient, buffer, basename(filePath), caption);
      return { recipient, filePath };
    },
    handleInboundWeixinMessage,
    handleHobEvent,
  };
}
