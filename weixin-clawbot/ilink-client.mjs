/**
 * 微信官方 ClawBot iLink HTTP/JSON 协议客户端与 CDN 加密媒体收发。
 * 协议对齐 @tencent-weixin/openclaw-weixin@2.4.10。
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  aesEcbPaddedSize,
  buildClientVersion,
  decryptAesEcb,
  encryptAesEcb,
  md5Hex,
  parseAesKey,
  parseWeixinApiJson,
  randomWechatUin,
} from "./ilink-crypto.mjs";

export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const DEFAULT_ILINK_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const DEFAULT_BOT_TYPE = "3";
export const STALE_TOKEN_ERRCODE = -14;

const ILINK_APP_ID = "bot";
const CLIENT_VERSION = buildClientVersion("2.4.10");
const BOT_AGENT = "HobWeixinClawBot/1.0.0";

export const MessageType = { NONE: 0, USER: 1, BOT: 2 };
export const MessageItemType = { NONE: 0, TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
export const MessageState = { NEW: 0, GENERATING: 1, FINISH: 2 };
export const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3, VOICE: 4 };
export const TypingStatus = { TYPING: 1, CANCEL: 2 };

function ensureTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

function buildBaseInfo() {
  return {
    channel_version: "1.0.0",
    bot_agent: BOT_AGENT,
  };
}

function commonHeaders() {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(CLIENT_VERSION),
  };
}

function postHeaders(token) {
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...commonHeaders(),
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

function combineSignals(internal, external) {
  if (!external) return { signal: internal?.signal, cleanup: () => {} };
  if (!internal) return { signal: external, cleanup: () => {} };
  if (external.aborted) {
    internal.abort();
    return { signal: internal.signal, cleanup: () => {} };
  }
  const onAbort = () => internal.abort();
  external.addEventListener("abort", onAbort, { once: true });
  return {
    signal: internal.signal,
    cleanup: () => external.removeEventListener("abort", onAbort),
  };
}

export function createIlinkClient(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;

  async function apiGet({ baseUrl, endpoint, timeoutMs, abortSignal, label }) {
    const url = new URL(endpoint, ensureTrailingSlash(baseUrl || DEFAULT_ILINK_BASE_URL));
    const controller = timeoutMs ? new AbortController() : undefined;
    const timer = controller && timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    const { signal, cleanup } = combineSignals(controller, abortSignal);
    try {
      const res = await fetchImpl(url.toString(), {
        method: "GET",
        headers: commonHeaders(),
        ...(signal ? { signal } : {}),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${label} ${res.status}: ${text}`);
      return text;
    } finally {
      if (timer) clearTimeout(timer);
      cleanup();
    }
  }

  async function apiPost({ baseUrl, endpoint, body, token, timeoutMs, abortSignal, label }) {
    const url = new URL(endpoint, ensureTrailingSlash(baseUrl || DEFAULT_ILINK_BASE_URL));
    const controller = timeoutMs ? new AbortController() : undefined;
    const timer = controller && timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    const { signal, cleanup } = combineSignals(controller, abortSignal);
    try {
      const res = await fetchImpl(url.toString(), {
        method: "POST",
        headers: postHeaders(token),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${label} ${res.status}: ${text}`);
      return text;
    } finally {
      if (timer) clearTimeout(timer);
      cleanup();
    }
  }

  async function fetchQRCode({ baseUrl = DEFAULT_ILINK_BASE_URL, botType = DEFAULT_BOT_TYPE, localTokenList = [] } = {}) {
    const raw = await apiPost({
      baseUrl,
      endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
      body: { local_token_list: localTokenList },
      timeoutMs: 15_000,
      label: "fetchQRCode",
    });
    return JSON.parse(raw);
  }

  async function pollQRStatus({ baseUrl = DEFAULT_ILINK_BASE_URL, qrcode, verifyCode, timeoutMs = 35_000, abortSignal }) {
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
    try {
      const raw = await apiGet({
        baseUrl,
        endpoint,
        timeoutMs,
        abortSignal,
        label: "pollQRStatus",
      });
      return JSON.parse(raw);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return { status: "wait" };
      throw error;
    }
  }

  async function getUpdates({ baseUrl = DEFAULT_ILINK_BASE_URL, token, getUpdatesBuf = "", timeoutMs = 35_000, abortSignal }) {
    try {
      const raw = await apiPost({
        baseUrl,
        endpoint: "ilink/bot/getupdates",
        body: { get_updates_buf: getUpdatesBuf, base_info: buildBaseInfo() },
        token,
        timeoutMs,
        abortSignal,
        label: "getUpdates",
      });
      return parseWeixinApiJson(raw);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
      }
      throw error;
    }
  }

  async function sendMessage({ baseUrl = DEFAULT_ILINK_BASE_URL, token, toUserId, items, contextToken, clientId }) {
    const req = {
      msg: {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: clientId || `hob-weixin-${randomUUID()}`,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: items,
        ...(contextToken ? { context_token: contextToken } : {}),
      },
      base_info: buildBaseInfo(),
    };
    const raw = await apiPost({
      baseUrl,
      endpoint: "ilink/bot/sendmessage",
      body: req,
      token,
      timeoutMs: 15_000,
      label: "sendMessage",
    });
    const resp = parseWeixinApiJson(raw);
    if (resp.ret && resp.ret !== 0) {
      throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`);
    }
    return resp;
  }

  async function sendText({ baseUrl, token, toUserId, text, contextToken }) {
    return sendMessage({
      baseUrl,
      token,
      toUserId,
      contextToken,
      items: [{ type: MessageItemType.TEXT, text_item: { text } }],
    });
  }

  async function getConfig({ baseUrl = DEFAULT_ILINK_BASE_URL, token, ilinkUserId, contextToken }) {
    const raw = await apiPost({
      baseUrl,
      endpoint: "ilink/bot/getconfig",
      body: {
        ilink_user_id: ilinkUserId,
        ...(contextToken ? { context_token: contextToken } : {}),
        base_info: buildBaseInfo(),
      },
      token,
      timeoutMs: 10_000,
      label: "getConfig",
    });
    return JSON.parse(raw);
  }

  async function sendTyping({ baseUrl = DEFAULT_ILINK_BASE_URL, token, ilinkUserId, typingTicket, status = TypingStatus.TYPING }) {
    await apiPost({
      baseUrl,
      endpoint: "ilink/bot/sendtyping",
      body: {
        ilink_user_id: ilinkUserId,
        typing_ticket: typingTicket,
        status,
        base_info: buildBaseInfo(),
      },
      token,
      timeoutMs: 10_000,
      label: "sendTyping",
    });
  }

  async function notifyStart({ baseUrl = DEFAULT_ILINK_BASE_URL, token }) {
    const raw = await apiPost({
      baseUrl,
      endpoint: "ilink/bot/msg/notifystart",
      body: { base_info: buildBaseInfo() },
      token,
      timeoutMs: 10_000,
      label: "notifyStart",
    });
    return JSON.parse(raw);
  }

  async function notifyStop({ baseUrl = DEFAULT_ILINK_BASE_URL, token }) {
    const raw = await apiPost({
      baseUrl,
      endpoint: "ilink/bot/msg/notifystop",
      body: { base_info: buildBaseInfo() },
      token,
      timeoutMs: 10_000,
      label: "notifyStop",
    });
    return JSON.parse(raw);
  }

  async function getUploadUrl({
    baseUrl = DEFAULT_ILINK_BASE_URL,
    token,
    filekey,
    mediaType,
    toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    aeskey,
  }) {
    const raw = await apiPost({
      baseUrl,
      endpoint: "ilink/bot/getuploadurl",
      body: {
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey,
        base_info: buildBaseInfo(),
      },
      token,
      timeoutMs: 15_000,
      label: "getUploadUrl",
    });
    return JSON.parse(raw);
  }

  /** 下载微信 CDN 媒体文件并在提供 aesKeyBase64 时进行 AES-128-ECB 解密。 */
  async function downloadCdnMedia({ encryptedQueryParam, fullUrl, aesKeyBase64, cdnBaseUrl = DEFAULT_ILINK_CDN_BASE_URL }) {
    const url = fullUrl?.trim()
      ? fullUrl.trim()
      : `${cdnBaseUrl.replace(/\/+$/, "")}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam || "")}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`CDN 下载失败 ${res.status}: ${await res.text().catch(() => "")}`);
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (!aesKeyBase64) return rawBuf;
    return decryptAesEcb(rawBuf, parseAesKey(aesKeyBase64));
  }

  /** 将本地缓冲区 AES-128-ECB 加密后上传到微信 CDN，返回 sendmessage 所需参数。 */
  async function uploadCdnMedia({
    buffer,
    toUserId,
    mediaType,
    baseUrl = DEFAULT_ILINK_BASE_URL,
    cdnBaseUrl = DEFAULT_ILINK_CDN_BASE_URL,
    token,
  }) {
    const rawsize = buffer.length;
    const rawfilemd5 = md5Hex(buffer);
    const filesize = aesEcbPaddedSize(rawsize);
    const filekey = randomBytes(16).toString("hex");
    const aesKeyBytes = randomBytes(16);
    const aesKeyHex = aesKeyBytes.toString("hex");

    const uploadResp = await getUploadUrl({
      baseUrl,
      token,
      filekey,
      mediaType,
      toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      aeskey: aesKeyHex,
    });

    const targetUrl = uploadResp.upload_full_url?.trim()
      ? uploadResp.upload_full_url.trim()
      : uploadResp.upload_param
        ? `${cdnBaseUrl.replace(/\/+$/, "")}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
        : "";
    if (!targetUrl) {
      throw new Error("getUploadUrl 未返回 upload_full_url 或 upload_param");
    }

    const ciphertext = encryptAesEcb(buffer, aesKeyBytes);
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchImpl(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Uint8Array(ciphertext),
          signal: AbortSignal.timeout(60_000),
        });
        if (res.status >= 400 && res.status < 500) {
          const msg = res.headers.get("x-error-message") ?? (await res.text().catch(() => ""));
          throw new Error(`CDN 上传客户端错误 ${res.status}: ${msg}`);
        }
        if (res.status !== 200) {
          const msg = res.headers.get("x-error-message") ?? `HTTP ${res.status}`;
          throw new Error(`CDN 上传服务端错误: ${msg}`);
        }
        const downloadParam = res.headers.get("x-encrypted-param");
        if (!downloadParam) throw new Error("CDN 上传响应缺少 x-encrypted-param 头");
        return {
          filekey,
          downloadEncryptedQueryParam: downloadParam,
          aesKeyBase64: Buffer.from(aesKeyHex, "utf8").toString("base64"),
          fileSize: rawsize,
          fileSizeCiphertext: filesize,
        };
      } catch (error) {
        lastError = error;
        if (error instanceof Error && error.message.includes("客户端错误")) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("CDN 上传失败");
  }

  return {
    fetchQRCode,
    pollQRStatus,
    getUpdates,
    sendMessage,
    sendText,
    getConfig,
    sendTyping,
    notifyStart,
    notifyStop,
    getUploadUrl,
    downloadCdnMedia,
    uploadCdnMedia,
  };
}
