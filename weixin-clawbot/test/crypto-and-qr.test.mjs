import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createStateStore } from "../state-store.mjs";
import {
  aesEcbPaddedSize,
  buildClientVersion,
  decryptAesEcb,
  encryptAesEcb,
  parseAesKey,
  parseWeixinApiJson,
  randomWechatUin,
} from "../ilink-crypto.mjs";
import { encodeQrMatrix, renderQrPngBuffer, renderQrPngDataUri, renderQrSvg, renderQrText } from "../qr-encode.mjs";
import {
  extractMarkdownImages,
  formatApprovalMessage,
  formatJobMessage,
  formatWeixinMarkdown,
  parseAssistantMention,
  parseWeixinApprovalReply,
  resolveAssistantMatch,
  splitWeixinText,
} from "../markdown-format.mjs";

test("AES-128-ECB 加解密与两种 aes_key 编码解析", () => {
  const key = randomBytes(16);
  const plaintext = Buffer.from("hello 微信 ClawBot 1234567890", "utf8");
  const cipher = encryptAesEcb(plaintext, key);
  assert.equal(cipher.length, aesEcbPaddedSize(plaintext.length));
  assert.deepEqual(decryptAesEcb(cipher, key), plaintext);

  // 16字节原始 base64 与 32位 hex 字符串的 base64 均应还原为同一密钥
  assert.deepEqual(parseAesKey(key.toString("base64")), key);
  assert.deepEqual(parseAesKey(Buffer.from(key.toString("hex"), "utf8").toString("base64")), key);

  assert.equal(buildClientVersion("2.4.10"), 0x0002040a);
  const uin = Buffer.from(randomWechatUin(), "base64").toString("utf8");
  assert.match(uin, /^\d+$/);
});

test("parseWeixinApiJson 无损保留 uint64 消息 ID 且不污染字符串正文", () => {
  const raw = '{"ret":0,"message_id":9007199254740993123,"msgs":[{"msg_id":1234567890123456789,"text":"message_id: 42"}]}';
  const parsed = parseWeixinApiJson(raw);
  assert.equal(parsed.message_id, "9007199254740993123");
  assert.equal(parsed.msgs[0].msg_id, "1234567890123456789");
  assert.equal(parsed.msgs[0].text, "message_id: 42");
});

test("纯 JS QR 编码器生成合法矩阵、SVG 与终端文本", () => {
  const url = "https://liteapp.weixin.qq.com/q/7df92c3e4f?token=abcdef1234567890";
  const qr = encodeQrMatrix(url);
  assert.ok(qr.version >= 3 && qr.version <= 6);
  assert.equal(qr.size, qr.version * 4 + 17);

  // 检查左上角 7x7 定位符黑框与中心 3x3 实心
  for (let i = 0; i < 7; i++) {
    assert.equal(qr.modules[0][i], true);
    assert.equal(qr.modules[6][i], true);
    assert.equal(qr.modules[i][0], true);
    assert.equal(qr.modules[i][6], true);
  }
  assert.equal(qr.modules[3][3], true);
  assert.equal(qr.modules[1][1], false);

  const svg = renderQrSvg(url);
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.includes("</svg>"));

  const png = renderQrPngBuffer(url);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const dataUri = renderQrPngDataUri(url);
  assert.ok(dataUri.startsWith("data:image/png;base64,"));

  const text = renderQrText(url);
  assert.ok(text.split("\n").length > 10);
});

test("Markdown 清理、切片、审批格式化与解析", () => {
  const md = "#### 标题\n查看 [文档](https://example.com) ![pic](https://x/a.png)\n```js\nconst a = 1;\n```";
  const formatted = formatWeixinMarkdown(md);
  assert.ok(!formatted.includes("![pic]"));
  assert.ok(formatted.includes("**标题**"));
  assert.ok(formatted.includes("文档 (https://example.com)"));
  assert.ok(formatted.includes("```js"));

  const long = Array.from({ length: 100 }, (_, i) => `第 ${i} 行测试文本内容`).join("\n");
  const chunks = splitWeixinText(long, 300);
  assert.ok(chunks.length > 3);
  assert.ok(chunks.every((c) => c.length <= 300));

  const approval = {
    id: "ap-123",
    title: "执行 rm -rf 前确认",
    detail: "将删除构建缓存目录",
    options: [
      { key: "A", label: "允许执行一次" },
      { key: "B", label: "拒绝并停止" },
      { key: "C", label: "以后同类直接允许", always: true },
    ],
    recommended: "A",
  };
  const cardText = formatApprovalMessage(approval);
  assert.ok(cardText.includes("【Hob 请求确认】执行 rm -rf 前确认"));
  assert.ok(cardText.includes("A. 允许执行一次（推荐）"));

  // 不应误吞普通对话
  assert.equal(parseWeixinApprovalReply("顺便帮我看看今天的日程", [approval]), null);
  assert.deepEqual(parseWeixinApprovalReply("a", [approval]), { approval, body: { key: "A" } });
  assert.deepEqual(parseWeixinApprovalReply("同意", [approval]), { approval, body: { key: "A" } });
  assert.deepEqual(parseWeixinApprovalReply("拒绝", [approval]), { approval, body: { key: "B" } });
  assert.deepEqual(parseWeixinApprovalReply("/reply 改为清理 dist 目录", [approval]), {
    approval,
    body: { text: "改为清理 dist 目录" },
  });

  const multiApproval = {
    id: "ap-multi",
    title: "部署参数确认",
    options: [],
    questions: [
      { title: "目标环境", options: [{ key: "A", label: "Staging" }, { key: "B", label: "Prod" }] },
      { title: "备注", options: [], input: "text" },
    ],
  };
  assert.deepEqual(parseWeixinApprovalReply("1:A 2:今晚发布", [multiApproval]), {
    approval: multiApproval,
    body: { answers: [{ key: "A" }, { text: "今晚发布" }] },
  });

  const jobMsg = formatJobMessage({ title: "重构模块", status: "done", durationMs: 12500, summary: "全部通过" }, "ended");
  assert.ok(jobMsg.includes("✅ 后台任务已完成：重构模块（用时 12.5s）"));

  const assistants = [
    { id: "hob", name: "Hob", duty: "主助手" },
    { id: "dev", name: "开发", duty: "写代码" },
    { id: "po", name: "产品负责人", duty: "排需求" },
  ];
  assert.equal(resolveAssistantMatch("开发", assistants).assistant.id, "dev");
  assert.equal(resolveAssistantMatch("PO", assistants).assistant.id, "po");
  assert.deepEqual(parseAssistantMention("@开发 修一下构建", assistants), {
    assistant: assistants[1],
    body: "修一下构建",
  });
  assert.equal(parseAssistantMention("普通文本 @开发", assistants), null);

  const withImg = extractMarkdownImages("先看结果：\n![图表](https://example.com/a.png)\n完成。");
  assert.deepEqual(withImg.imageUrls, ["https://example.com/a.png"]);
  assert.ok(!withImg.text.includes("https://example.com/a.png"));

  const bigCode = ["```js", ...Array.from({ length: 40 }, (_, i) => `const line${i} = "value_${i}";`), "```"].join("\n");
  const codeChunks = splitWeixinText(bigCode, 220);
  assert.ok(codeChunks.length >= 2);
  for (const chunk of codeChunks) {
    const fenceCount = (chunk.match(/```/g) || []).length;
    assert.equal(fenceCount % 2, 0, `unbalanced code fences in chunk:\n${chunk}`);
  }
});

test("state-store 兼容迁移旧 credentials.json 并支持引用消息缓存", () => {
  const dir = mkdtempSync(join(tmpdir(), "hob-wx-store-"));
  try {
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({
      botToken: "tok-legacy",
      accountId: "bot-legacy",
      boundUserId: "u-legacy",
    }));
    writeFileSync(join(dir, "sync-buf.txt"), "buf-123\n");
    writeFileSync(join(dir, "context-tokens.json"), JSON.stringify({ "u-legacy": "ctx-legacy" }));

    const store = createStateStore(dir);
    const accounts = store.loadAccounts();
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].accountId, "bot-legacy");
    assert.equal(accounts[0].syncBuf, "buf-123");
    assert.equal(accounts[0].contextTokens["u-legacy"], "ctx-legacy");

    store.saveQuoteEntry("999001", "上一条历史文本");
    assert.equal(store.getQuoteEntry("999001"), "上一条历史文本");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
