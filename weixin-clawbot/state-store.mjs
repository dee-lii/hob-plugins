/**
 * 插件持久化状态存储（0600 原子写入 ${WEIXIN_PLUGIN_DATA}）：
 * - accounts.json：多微信 ClawBot 账号凭据、游标、上下文 token 与各自默认绑定助手
 * - quote-cache.json：最近收发消息 ID 摘要缓存，用于还原微信引用消息（svr_id）
 * - bridge-state.json：已发送条目去重、审批推送记录与已配对用户白名单
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_TRACKED_IDS = 500;
const MAX_QUOTE_ENTRIES = 1000;

function readJson(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeAtomic(filePath, content, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, content, { encoding: "utf8", mode });
  chmodSync(temp, mode);
  renameSync(temp, filePath);
}

export function createStateStore(dataDir) {
  const accountsPath = join(dataDir, "accounts.json");
  const legacyCredentialsPath = join(dataDir, "credentials.json");
  const legacySyncBufPath = join(dataDir, "sync-buf.txt");
  const legacyContextTokensPath = join(dataDir, "context-tokens.json");
  const quoteCachePath = join(dataDir, "quote-cache.json");
  const bridgeStatePath = join(dataDir, "bridge-state.json");

  function migrateLegacyIfNeeded() {
    if (existsSync(accountsPath) || !existsSync(legacyCredentialsPath)) return;
    const legacy = readJson(legacyCredentialsPath, null);
    if (!legacy || typeof legacy.botToken !== "string" || !legacy.botToken.trim()) return;
    let syncBuf = "";
    try {
      if (existsSync(legacySyncBufPath)) syncBuf = readFileSync(legacySyncBufPath, "utf8").trim();
    } catch { /* ignore */ }
    const ctxTokens = readJson(legacyContextTokensPath, {});
    const accountId = legacy.accountId || "default-bot";
    const migrated = [{
      accountId,
      botToken: legacy.botToken.trim(),
      baseUrl: legacy.baseUrl || "",
      boundUserId: legacy.boundUserId || "",
      defaultAssistantId: "hob",
      syncBuf,
      contextTokens: ctxTokens && typeof ctxTokens === "object" && !Array.isArray(ctxTokens) ? ctxTokens : {},
      updatedAt: legacy.updatedAt || new Date().toISOString(),
    }];
    writeAtomic(accountsPath, `${JSON.stringify({ accounts: migrated }, null, 2)}\n`, 0o600);
  }

  function loadAccounts() {
    migrateLegacyIfNeeded();
    const raw = readJson(accountsPath, { accounts: [] });
    if (!raw || !Array.isArray(raw.accounts)) return [];
    return raw.accounts.filter((item) => item && typeof item.botToken === "string" && item.botToken.trim());
  }

  function saveAccounts(accounts) {
    writeAtomic(accountsPath, `${JSON.stringify({ accounts }, null, 2)}\n`, 0o600);
  }

  function upsertAccount(account) {
    const accounts = loadAccounts();
    const idx = accounts.findIndex((item) => item.accountId === account.accountId);
    const merged = {
      ...(idx >= 0 ? accounts[idx] : {}),
      ...account,
      contextTokens: {
        ...(idx >= 0 && accounts[idx].contextTokens ? accounts[idx].contextTokens : {}),
        ...(account.contextTokens || {}),
      },
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) accounts[idx] = merged;
    else accounts.push(merged);
    saveAccounts(accounts);
    return merged;
  }

  function removeAccount(accountId) {
    const next = loadAccounts().filter((item) => item.accountId !== accountId);
    saveAccounts(next);
    return next;
  }

  function clearAllAccounts() {
    rmSync(accountsPath, { force: true });
    rmSync(legacyCredentialsPath, { force: true });
    rmSync(legacySyncBufPath, { force: true });
    rmSync(legacyContextTokensPath, { force: true });
  }

  function loadQuoteCache() {
    const raw = readJson(quoteCachePath, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function saveQuoteEntry(messageId, text) {
    const id = String(messageId || "").trim();
    const snippet = String(text || "").trim();
    if (!id || !snippet) return;
    const cache = loadQuoteCache();
    delete cache[id];
    cache[id] = {
      text: snippet.length > 400 ? `${snippet.slice(0, 400)}...` : snippet,
      at: Date.now(),
    };
    const entries = Object.entries(cache);
    const trimmed = entries.length > MAX_QUOTE_ENTRIES
      ? Object.fromEntries(entries.slice(-MAX_QUOTE_ENTRIES))
      : cache;
    writeAtomic(quoteCachePath, `${JSON.stringify(trimmed)}\n`, 0o600);
  }

  function getQuoteEntry(messageId) {
    const id = String(messageId || "").trim();
    if (!id) return undefined;
    const cache = loadQuoteCache();
    const entry = cache[id];
    return typeof entry?.text === "string" ? entry.text : undefined;
  }

  function loadBridgeState() {
    const raw = readJson(bridgeStatePath, {});
    return {
      sentItemIds: Array.isArray(raw?.sentItemIds) ? raw.sentItemIds.slice(-MAX_TRACKED_IDS) : [],
      pushedApprovalIds: Array.isArray(raw?.pushedApprovalIds) ? raw.pushedApprovalIds.slice(-MAX_TRACKED_IDS) : [],
      pushedJobStates: raw?.pushedJobStates && typeof raw.pushedJobStates === "object" ? raw.pushedJobStates : {},
      lastActiveUserId: typeof raw?.lastActiveUserId === "string" ? raw.lastActiveUserId : "",
      lastActiveAccountId: typeof raw?.lastActiveAccountId === "string" ? raw.lastActiveAccountId : "",
      activeAssistantByAccount: raw?.activeAssistantByAccount && typeof raw.activeAssistantByAccount === "object" ? raw.activeAssistantByAccount : {},
      watchedAssistantIds: Array.isArray(raw?.watchedAssistantIds) ? raw.watchedAssistantIds.filter((x) => typeof x === "string" && x) : [],
      pairedUsersByAccount: raw?.pairedUsersByAccount && typeof raw.pairedUsersByAccount === "object" ? raw.pairedUsersByAccount : {},
    };
  }

  function saveBridgeState(state) {
    const trimmedJobs = Object.fromEntries(Object.entries(state.pushedJobStates || {}).slice(-MAX_TRACKED_IDS));
    writeAtomic(
      bridgeStatePath,
      `${JSON.stringify({
        sentItemIds: (state.sentItemIds || []).slice(-MAX_TRACKED_IDS),
        pushedApprovalIds: (state.pushedApprovalIds || []).slice(-MAX_TRACKED_IDS),
        pushedJobStates: trimmedJobs,
        lastActiveUserId: state.lastActiveUserId || "",
        lastActiveAccountId: state.lastActiveAccountId || "",
        activeAssistantByAccount: state.activeAssistantByAccount || {},
        watchedAssistantIds: Array.isArray(state.watchedAssistantIds) ? [...new Set(state.watchedAssistantIds)] : [],
        pairedUsersByAccount: state.pairedUsersByAccount || {},
      }, null, 2)}\n`,
      0o600,
    );
  }

  return {
    loadAccounts,
    saveAccounts,
    upsertAccount,
    removeAccount,
    clearAllAccounts,
    saveQuoteEntry,
    getQuoteEntry,
    loadBridgeState,
    saveBridgeState,
  };
}
