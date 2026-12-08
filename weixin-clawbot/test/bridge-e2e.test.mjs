import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";
import { decryptAesEcb, encryptAesEcb, parseAesKey } from "../ilink-crypto.mjs";

async function startFakeHob() {
  const sseClients = new Set();
  const receivedMessages = [];
  const answeredApprovals = [];
  const uploadedFiles = new Map();
  let stoppedCount = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/api/login") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || "{}");
      if (parsed.password !== "secret-hob-pass") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "密码不正确" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "hob=session-cookie-123; Path=/; HttpOnly",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.headers.cookie !== "hob=session-cookie-123") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "未登录" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        assistants: [
          { id: "hob", name: "Hob", duty: "主助手", primary: true, hidden: false },
          { id: "dev", name: "开发", duty: "写代码与修 Bug", primary: false, hidden: false },
          { id: "po", name: "产品负责人", duty: "梳理需求", primary: false, hidden: true },
        ],
        approvals: [],
        jobs: [],
      }));
      return;
    }

    if (req.method === "GET" && /^\/api\/assistants\/[^/]+\/items$/.test(url.pathname)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: [{ kind: "assistant", id: "hist-1", at: "2026-01-01T00:00:00Z", text: "历史消息" }], hasMore: false }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": ok\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/uploads") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      const webReq = new Request("http://127.0.0.1/api/uploads", {
        method: "POST",
        headers: { "content-type": req.headers["content-type"] || "" },
        body: raw,
      });
      const form = await webReq.formData();
      const file = form.get("file");
      const fileBuf = file instanceof File ? Buffer.from(await file.arrayBuffer()) : raw;
      const savedPath = `/tmp/hob-uploaded-${uploadedFiles.size + 1}.png`;
      uploadedFiles.set(savedPath, fileBuf);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ files: [savedPath], file: { path: savedPath, name: file?.name || "img.png" } }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/files") {
      const filePath = url.searchParams.get("path") || "";
      const content = uploadedFiles.get(filePath);
      if (!content) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(content);
      return;
    }

    const msgMatch = /^\/api\/assistants\/([^/]+)\/messages$/.exec(url.pathname);
    if (req.method === "POST" && msgMatch) {
      const assistantId = decodeURIComponent(msgMatch[1]);
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || "{}");
      const id = `u-${receivedMessages.length + 1}`;
      receivedMessages.push({ assistantId, ...parsed });
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ item: { kind: "user", id, at: new Date().toISOString(), text: parsed.text || "" } }));
      return;
    }

    if (req.method === "POST" && /^\/api\/assistants\/[^/]+\/stop$/.test(url.pathname)) {
      stoppedCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/approvals/")) {
      const approvalId = url.pathname.split("/").pop();
      let body = "";
      for await (const chunk of req) body += chunk;
      answeredApprovals.push({ id: approvalId, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ approval: { id: approvalId, status: "answered" } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    receivedMessages,
    answeredApprovals,
    uploadedFiles,
    getStoppedCount: () => stoppedCount,
    emitEvent(event) {
      const line = `data: ${JSON.stringify(event)}\n\n`;
      for (const client of sseClients) client.write(line);
    },
    async close() {
      for (const client of sseClients) client.end();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startFakeIlink() {
  let qrSeq = 0;
  const qrStatusByToken = new Map();
  const inboundByToken = new Map();
  const sentMessages = [];
  const typingCalls = [];
  const cdnStorage = new Map();
  const uploadKeyStore = new Map();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/remote-chart.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from("remote-png-payload"));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/get_bot_qrcode") {
      qrSeq += 1;
      const qrToken = `qr-token-${qrSeq}`;
      qrStatusByToken.set(qrToken, { calls: 0, idx: qrSeq });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        qrcode: qrToken,
        qrcode_img_content: `https://liteapp.weixin.qq.com/q/test-qr-${qrSeq}`,
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/ilink/bot/get_qrcode_status") {
      const qrToken = url.searchParams.get("qrcode") || "qr-token-1";
      const state = qrStatusByToken.get(qrToken) || { calls: 0, idx: 1 };
      state.calls += 1;
      qrStatusByToken.set(qrToken, state);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (state.calls === 1) {
        res.end(JSON.stringify({ status: "scaned" }));
      } else {
        const idx = state.idx;
        res.end(JSON.stringify({
          status: "confirmed",
          bot_token: idx === 1 ? "bot-token-xyz" : `bot-token-${idx}`,
          ilink_bot_id: `bot-id-00${idx}`,
          ilink_user_id: idx === 1 ? "wx-user-001" : `wx-user-00${idx}`,
          baseurl: `http://127.0.0.1:${server.address().port}`,
        }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/msg/notifystart") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0 }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/msg/notifystop") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0 }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/getconfig") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0, typing_ticket: "ticket-abc" }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/sendtyping") {
      let body = "";
      for await (const c of req) body += c;
      typingCalls.push(JSON.parse(body || "{}"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0 }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/getupdates") {
      const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
      const queue = inboundByToken.get(auth) || [];
      if (queue.length > 0) {
        const msgs = queue.splice(0, queue.length);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ret: 0, msgs, get_updates_buf: `cursor-${Date.now()}` }));
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "cursor-idle" }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/sendmessage") {
      const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
      let body = "";
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || "{}");
      sentMessages.push({ botToken: auth, ...parsed });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(`{"ret":0,"message_id":${9007199254741000n + BigInt(sentMessages.length)}}`);
      return;
    }

    if (req.method === "POST" && url.pathname === "/ilink/bot/getuploadurl") {
      let body = "";
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || "{}");
      uploadKeyStore.set(parsed.filekey, parsed.aeskey);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ upload_param: `up-${parsed.filekey}` }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/c2c/upload") {
      const filekey = url.searchParams.get("filekey") || "";
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const downloadParam = `dl-${filekey}`;
      cdnStorage.set(downloadParam, Buffer.concat(chunks));
      res.writeHead(200, { "x-encrypted-param": downloadParam });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/c2c/download") {
      const param = url.searchParams.get("encrypted_query_param") || "";
      const data = cdnStorage.get(param);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(data);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    cdnBaseUrl: `${baseUrl}/c2c`,
    sentMessages,
    typingCalls,
    cdnStorage,
    pushInbound: (msg, botToken = "bot-token-xyz") => {
      if (!inboundByToken.has(botToken)) inboundByToken.set(botToken, []);
      inboundByToken.get(botToken).push(msg);
    },
    putEncryptedInboundMedia(keyBytes, plaintext) {
      const param = `in-${Date.now()}-${Math.random()}`;
      cdnStorage.set(param, encryptAesEcb(plaintext, keyBytes));
      return param;
    },
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function startMcpProcess(env) {
  const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");
  const child = spawn(process.execPath, [serverPath], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  return {
    request,
    callTool: (name, args = {}) => request("tools/call", { name, arguments: args }),
    async close() {
      child.stdin.end();
      await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}

async function waitFor(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("waitFor timed out");
}

test("微信 ClawBot 插件完整端到端流程：扫码登录 -> 双向收发与加密图片 -> 审批回复 -> 任务通知 -> /stop -> 登出", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hob-weixin-e2e-"));
  let fakeHob = null;
  let fakeIlink = null;
  let mcp = null;

  try {
    fakeHob = await startFakeHob();
    fakeIlink = await startFakeIlink();

    mcp = startMcpProcess({
      WEIXIN_PLUGIN_DATA: dataDir,
      HOB_URL: fakeHob.baseUrl,
      HOB_PASSWORD: "secret-hob-pass",
      TARGET_ASSISTANT_ID: "hob",
      ILINK_BASE_URL: fakeIlink.baseUrl,
      ILINK_CDN_BASE_URL: fakeIlink.cdnBaseUrl,
      NOTIFY_JOB_EVENTS: "true",
      SEND_TYPING: "true",
    });
    await mcp.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
    const listed = await mcp.request("tools/list", {});
    const loginRoles = listed.tools.filter((t) => t._meta?.["hob/login"]).map((t) => t._meta["hob/login"]);
    assert.deepEqual(loginRoles.sort(), ["logout", "poll", "start", "status"]);

    // 1. 初始未登录 -> wechat_login_qr 返回带 PNG 二维码的 hob/card -> wechat_login_start 返回真实微信链接 -> poll & 卡片回调确认
    const st0 = await mcp.callTool("wechat_login_status");
    assert.equal(st0.structuredContent.signedIn, false);

    const qrToolRes = await mcp.callTool("wechat_login_qr");
    assert.equal(qrToolRes.isError, undefined);
    const qrCard = qrToolRes._meta?.["hob/card"];
    assert.equal(qrCard?.schema, "2.0");
    assert.equal(qrCard?.config?.callback_tool, "wechat_login_card_action");
    const qrImg = qrCard?.body?.elements?.find((el) => el.tag === "img");
    assert.ok(qrImg?.src?.startsWith("data:image/png;base64,"), "QR card must embed data:image/png;base64");

    const started = await mcp.callTool("wechat_login_start");
    assert.equal(started.isError, undefined, `wechat_login_start failed: ${JSON.stringify(started)}`);
    assert.equal(started.structuredContent.kind, "device_code");
    assert.equal(started.structuredContent.url, "https://liteapp.weixin.qq.com/q/test-qr-1");

    await waitFor(async () => {
      const poll = await mcp.callTool("wechat_login_poll");
      return poll.structuredContent.state === "done";
    });

    const cardDone = await mcp.callTool("wechat_login_card_action", {
      card_id: "card-1",
      action: { value: { op: "poll" } },
    });
    assert.equal(cardDone._meta?.["hob/toast"]?.type, "success");
    assert.equal(cardDone._meta?.["hob/card"]?.header?.title?.content, "微信 ClawBot 已连接");

    const accountsPath = join(dataDir, "accounts.json");
    const savedAccounts = JSON.parse(readFileSync(accountsPath, "utf8")).accounts;
    assert.equal(savedAccounts.length, 1);
    assert.equal(savedAccounts[0].botToken, "bot-token-xyz");
    assert.equal(savedAccounts[0].boundUserId, "wx-user-001");
    assert.equal(statSync(accountsPath).mode & 0o777, 0o600);

    // 2. 微信用户发送文本 + AES-128-ECB 加密图片
    const aesKey = randomBytes(16);
    const fakePng = Buffer.from("fake-png-binary-content");
    const encParam = fakeIlink.putEncryptedInboundMedia(aesKey, fakePng);
    fakeIlink.pushInbound({
      message_id: "10001",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-1",
      item_list: [
        { type: 1, text_item: { text: "帮我看看这张图" } },
        { type: 2, image_item: { aeskey: aesKey.toString("hex"), media: { encrypt_query_param: encParam } } },
      ],
    });

    await waitFor(() => fakeHob.receivedMessages.length === 1);
    assert.equal(fakeHob.receivedMessages[0].assistantId, "hob");
    assert.equal(fakeHob.receivedMessages[0].text, "帮我看看这张图");
    assert.equal(fakeHob.receivedMessages[0].files.length, 1);
    assert.deepEqual(fakeHob.uploadedFiles.get(fakeHob.receivedMessages[0].files[0]), fakePng);

    // 3. Hob 推送流式思考 + 主助手最终文本回复 + 图片文件
    fakeHob.emitEvent({ type: "router-activity", assistantId: "hob", activity: { label: "正在思考" } });
    fakeHob.emitEvent({
      type: "item",
      assistantId: "hob",
      item: { kind: "assistant", id: "a-stream-1", at: new Date().toISOString(), text: "草稿", streaming: true },
    });
    fakeHob.emitEvent({
      type: "item",
      assistantId: "hob",
      item: {
        kind: "assistant",
        id: "a-stream-1",
        at: new Date().toISOString(),
        text: `收到，图片已分析完成！\n![图表](${fakeIlink.baseUrl}/remote-chart.png)`,
        streaming: false,
      },
    });

    const replyMsg = await waitFor(() => fakeIlink.sentMessages.find((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("收到，图片已分析完成！")));
    assert.equal(replyMsg.msg.context_token, "ctx-token-1");
    assert.equal(replyMsg.msg.to_user_id, "wx-user-001");
    // 外链 Markdown 图片应自动转为原生微信 IMAGE 消息
    const remoteImgMsg = await waitFor(() => fakeIlink.sentMessages.find((m) => m.msg.item_list?.[0]?.type === 2));
    assert.deepEqual(
      decryptAesEcb(
        fakeIlink.cdnStorage.get(remoteImgMsg.msg.item_list[0].image_item.media.encrypt_query_param),
        parseAesKey(remoteImgMsg.msg.item_list[0].image_item.media.aes_key),
      ),
      Buffer.from("remote-png-payload"),
    );

    // 3b. 引用还原（仅带 svr_id 时从本地引用缓存恢复原文）
    const replyIdx = fakeIlink.sentMessages.indexOf(replyMsg);
    const replySvrId = String(9007199254741000n + BigInt(replyIdx + 1));
    fakeIlink.pushInbound({
      message_id: "10001b",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-1b",
      item_list: [{
        type: 1,
        ref_msg: { svr_id: replySvrId },
        text_item: { text: "请详细展开" },
      }],
    });
    await waitFor(() => fakeHob.receivedMessages.some((m) => m.text.includes("[引用：收到，图片已分析完成！]") && m.text.includes("请详细展开")));

    // 4. Hob 产生图片条目 -> 加密上传到 iLink CDN 并发回微信
    const outImgPath = "/tmp/hob-out-1.png";
    const outImgBytes = Buffer.from("generated-chart-png");
    fakeHob.uploadedFiles.set(outImgPath, outImgBytes);
    fakeHob.emitEvent({
      type: "item",
      assistantId: "hob",
      item: { kind: "image", id: "img-out-1", at: new Date().toISOString(), prompt: "chart", startedAt: new Date().toISOString(), status: "done", path: outImgPath },
    });

    const imgSent = await waitFor(() => fakeIlink.sentMessages.filter((m) => m.msg.item_list?.[0]?.type === 2)[1]);
    const imgItem = imgSent.msg.item_list[0].image_item;
    const encryptedOnCdn = fakeIlink.cdnStorage.get(imgItem.media.encrypt_query_param);
    assert.deepEqual(decryptAesEcb(encryptedOnCdn, parseAesKey(imgItem.media.aes_key)), outImgBytes);

    // 5. Hob 发出审批卡 -> 微信用户回复 "A" -> 审批接口收到 { key: "A" }
    fakeHob.emitEvent({
      type: "approval",
      approval: {
        id: "ap-99",
        assistantId: "hob",
        title: "是否继续部署？",
        detail: "将重启生产容器",
        options: [
          { key: "A", label: "允许执行" },
          { key: "B", label: "取消" },
        ],
        recommended: "A",
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      },
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("【Hob 请求确认】是否继续部署？")));
    // 等待审批前应先发过一次 CANCEL typing (status: 2)
    assert.ok(fakeIlink.typingCalls.some((c) => c.status === 2));

    fakeIlink.pushInbound({
      message_id: "10002",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-2",
      item_list: [{ type: 1, text_item: { text: "A" } }],
    });

    await waitFor(() => fakeHob.answeredApprovals.length === 1);
    assert.deepEqual(fakeHob.answeredApprovals[0], { id: "ap-99", body: { key: "A" } });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("已确认「是否继续部署？」")));

    // 6. 后台任务启动与结束推送
    fakeHob.emitEvent({
      type: "job",
      job: { id: "t-1001", assistantId: "hob", title: "数据清洗", instruction: "...", status: "running", createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] },
    });
    fakeHob.emitEvent({
      type: "job",
      job: { id: "t-1001", assistantId: "hob", title: "数据清洗", instruction: "...", status: "done", durationMs: 3200, summary: "共处理 1200 条记录", createdAt: new Date().toISOString(), stats: { reads: 1, commands: 1, edits: 0 }, activity: [] },
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("后台任务已完成：数据清洗")));

    // 7. 多助手交互：/assistants 列表、@开发 点名、/use 切换默认助手
    fakeIlink.pushInbound({
      message_id: "10002b",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-2b",
      item_list: [{ type: 1, text_item: { text: "/assistants" } }],
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("【Hob 助手列表】")));

    fakeIlink.pushInbound({
      message_id: "10002c",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-2c",
      item_list: [{ type: 1, text_item: { text: "@开发 帮我排查构建报错" } }],
    });
    await waitFor(() => fakeHob.receivedMessages.some((m) => m.assistantId === "dev" && m.text === "帮我排查构建报错"));

    fakeHob.emitEvent({
      type: "item",
      assistantId: "dev",
      item: { kind: "assistant", id: "dev-a-1", at: new Date().toISOString(), text: "已定位报错原因。", streaming: false },
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("【开发】\n已定位报错原因。")));

    fakeIlink.pushInbound({
      message_id: "10002d",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-2d",
      item_list: [{ type: 1, text_item: { text: "/use 开发" } }],
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text?.includes("默认对话助手已切换为：开发")));

    fakeIlink.pushInbound({
      message_id: "10002e",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-2e",
      item_list: [{ type: 1, text_item: { text: "继续修一下测试" } }],
    });
    await waitFor(() => fakeHob.receivedMessages.some((m) => m.assistantId === "dev" && m.text === "继续修一下测试"));

    // 8. 陌生人配对码与多微信账号绑定测试（新增第二个微信 Bot 专绑 dev）
    fakeIlink.pushInbound({
      message_id: "10002f",
      from_user_id: "wx-stranger-99",
      message_type: 1,
      context_token: "ctx-stranger",
      item_list: [{ type: 1, text_item: { text: "我是陌生人" } }],
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.to_user_id === "wx-stranger-99" && m.msg.item_list?.[0]?.text_item?.text?.includes("开放访问")));

    const pairRes = await mcp.callTool("wechat_pair_code");
    const pairCode = pairRes.structuredContent.code;
    fakeIlink.pushInbound({
      message_id: "10002g",
      from_user_id: "wx-stranger-99",
      message_type: 1,
      context_token: "ctx-stranger-2",
      item_list: [{ type: 1, text_item: { text: `/pair ${pairCode}` } }],
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.to_user_id === "wx-stranger-99" && m.msg.item_list?.[0]?.text_item?.text?.includes("配对成功")));

    // 绑定第二个微信账号到 dev
    const qr2 = await mcp.callTool("wechat_login_qr", { assistantId: "dev", refresh: true });
    assert.equal(qr2.structuredContent.assistantId, "dev");
    await waitFor(async () => {
      const p2 = await mcp.callTool("wechat_login_poll");
      return p2.structuredContent.state === "done";
    });
    const accList = await mcp.callTool("wechat_accounts", { action: "list" });
    assert.equal(accList.structuredContent.accounts.length, 2);

    fakeIlink.pushInbound({
      message_id: "20001",
      from_user_id: "wx-user-002",
      message_type: 1,
      context_token: "ctx-bot2",
      item_list: [{ type: 1, text_item: { text: "直接给2号机器人的dev发消息" } }],
    }, "bot-token-2");
    await waitFor(() => fakeHob.receivedMessages.some((m) => m.assistantId === "dev" && m.text === "直接给2号机器人的dev发消息"));

    fakeHob.emitEvent({
      type: "item",
      assistantId: "dev",
      item: { kind: "assistant", id: "dev-a-2", at: new Date().toISOString(), text: "2号机器人已收到。", streaming: false },
    });
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.botToken === "bot-token-2" && m.msg.item_list?.[0]?.text_item?.text?.includes("2号机器人已收到。")));

    // 9. 微信 /stop 指令 & MCP wechat_send_message 工具
    fakeIlink.pushInbound({
      message_id: "10003",
      from_user_id: "wx-user-001",
      message_type: 1,
      context_token: "ctx-token-3",
      item_list: [{ type: 1, text_item: { text: "/stop" } }],
    });
    await waitFor(() => fakeHob.getStoppedCount() === 1);

    const toolSend = await mcp.callTool("wechat_send_message", { text: "主动定时日报：一切正常" });
    assert.equal(toolSend.isError, undefined);
    await waitFor(() => fakeIlink.sentMessages.some((m) => m.msg.item_list?.[0]?.text_item?.text === "主动定时日报：一切正常"));

    // 8. 退出登录清理凭据
    await mcp.callTool("wechat_login_logout");
    const stAfter = await mcp.callTool("wechat_login_status");
    assert.equal(stAfter.structuredContent.signedIn, false);
  } finally {
    await mcp?.close();
    await fakeHob?.close();
    await fakeIlink?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
