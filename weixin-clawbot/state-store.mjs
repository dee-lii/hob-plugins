/**
 * 插件持久化状态存储（0600 原子写入 ${WEIXIN_PLUGIN_DATA}）：
 * 保存微信登录凭据、长轮询游标、context_token 映射及消息去重记录。
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_TRACKED_IDS = 500;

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
  const credentialsPath = join(dataDir, "credentials.json");
  const syncBufPath = join(dataDir, "sync-buf.txt");
  const contextTokensPath = join(dataDir, "context-tokens.json");
  const bridgeStatePath = join(dataDir, "bridge-state.json");

  function loadCredentials() {
    const data = readJson(credentialsPath, null);
    if (!data || typeof data !== "object") return null;
    if (typeof data.botToken !== "string" || !data.botToken.trim()) return null;
    return data;
  }

  function saveCredentials(credentials) {
    writeAtomic(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`, 0o600);
  }

  function clearCredentials() {
    rmSync(credentialsPath, { force: true });
  }

  function loadSyncBuf() {
    try {
      if (!existsSync(syncBufPath)) return "";
      return readFileSync(syncBufPath, "utf8").trim();
    } catch {
      return "";
    }
  }

  function saveSyncBuf(buf) {
    writeAtomic(syncBufPath, `${String(buf || "")}\n`, 0o600);
  }

  function clearSyncBuf() {
    rmSync(syncBufPath, { force: true });
  }

  function loadContextTokens() {
    const raw = readJson(contextTokensPath, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function saveContextToken(userId, contextToken) {
    if (!userId || !contextToken) return;
    const all = loadContextTokens();
    all[userId] = contextToken;
    writeAtomic(contextTokensPath, `${JSON.stringify(all, null, 2)}\n`, 0o600);
  }

  function getContextToken(userId) {
    if (!userId) return undefined;
    const all = loadContextTokens();
    return typeof all[userId] === "string" ? all[userId] : undefined;
  }

  function clearContextTokens() {
    rmSync(contextTokensPath, { force: true });
  }

  function loadBridgeState() {
    const raw = readJson(bridgeStatePath, {});
    return {
      sentItemIds: Array.isArray(raw?.sentItemIds) ? raw.sentItemIds.slice(-MAX_TRACKED_IDS) : [],
      pushedApprovalIds: Array.isArray(raw?.pushedApprovalIds) ? raw.pushedApprovalIds.slice(-MAX_TRACKED_IDS) : [],
      pushedJobStates: raw?.pushedJobStates && typeof raw.pushedJobStates === "object" ? raw.pushedJobStates : {},
      lastActiveUserId: typeof raw?.lastActiveUserId === "string" ? raw.lastActiveUserId : "",
      activeAssistantId: typeof raw?.activeAssistantId === "string" ? raw.activeAssistantId : "",
      watchedAssistantIds: Array.isArray(raw?.watchedAssistantIds) ? raw.watchedAssistantIds.filter((x) => typeof x === "string" && x) : [],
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
        activeAssistantId: state.activeAssistantId || "",
        watchedAssistantIds: Array.isArray(state.watchedAssistantIds) ? [...new Set(state.watchedAssistantIds)] : [],
      }, null, 2)}\n`,
      0o600,
    );
  }

  return {
    loadCredentials,
    saveCredentials,
    clearCredentials,
    loadSyncBuf,
    saveSyncBuf,
    clearSyncBuf,
    loadContextTokens,
    saveContextToken,
    getContextToken,
    clearContextTokens,
    loadBridgeState,
    saveBridgeState,
  };
}
