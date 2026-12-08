/**
 * 微信 iLink 协议所需的加解密、无损大整数 JSON 解析与基础工具函数。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

/** 使用 AES-128-ECB（PKCS7 填充）加密缓冲区。 */
export function encryptAesEcb(plaintext, key) {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** 使用 AES-128-ECB（PKCS7 填充）解密缓冲区。 */
export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** 计算 AES-128-ECB PKCS7 填充后的密文长度。 */
export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/** 计算缓冲区 MD5 十六进制摘要。 */
export function md5Hex(buffer) {
  return createHash("md5").update(buffer).digest("hex");
}

/**
 * 解析 CDNMedia.aes_key（base64 编码）：
 * 兼容 16 字节原始密钥（常见于图片）以及 32 字符 ASCII hex 字符串（常见于文件/语音/视频）。
 */
export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(`无效的 AES 密钥长度：解码后为 ${decoded.length} 字节`);
}

/** 生成 X-WECHAT-UIN 请求头：随机 uint32 -> 十进制字符串 -> base64。 */
export function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf8").toString("base64");
}

/** 将 semver 版本号编码为 iLink-App-ClientVersion uint32（0x00MMNNPP）。 */
export function buildClientVersion(version) {
  const parts = String(version || "1.0.0").split(".").map((part) => parseInt(part, 10) || 0);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

/**
 * 在 JSON.parse 之前把 message_id / msg_id / svr_id 的数字值转成字符串，避免 uint64 精度丢失。
 */
export function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }

    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        break;
      }
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) {
      output += rawText[cursor++];
    }
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}
