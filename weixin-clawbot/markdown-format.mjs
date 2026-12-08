/**
 * 微信消息格式化、外链图片提取、代码块安全切片与审批/多助手指令解析工具。
 */

/** 从回复文本中提取外链图片（![alt](https://...)），同时从正文中清理图片标记。 */
export function extractMarkdownImages(text, maxImages = 6) {
  const urls = [];
  const seen = new Set();
  const stripped = String(text || "").replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/gi, (_, _alt, rawUrl) => {
    const url = String(rawUrl || "").trim();
    if (url && !seen.has(url) && urls.length < maxImages) {
      seen.add(url);
      urls.push(url);
    }
    return "";
  });
  return { text: stripped, imageUrls: urls };
}

/** 清理微信端不支持或易错乱的 Markdown 语法，保留正文与代码块可读性。 */
export function formatWeixinMarkdown(text) {
  let out = String(text || "");
  const codeBlocks = [];
  out = out.replace(/```[\s\S]*?```/g, (block) => {
    const idx = codeBlocks.length;
    codeBlocks.push(block);
    return `\u0000CODE_BLOCK_${idx}\u0000`;
  });

  // 移除图片语法 ![alt](url)（外链图片会先由 extractMarkdownImages 提取发送）
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  // 简化过多井号标题（H4-H6 -> 加粗文本）
  out = out.replace(/^#{4,6}\s+(.+)$/gm, "**$1**");
  // 把 Markdown 链接 [文本](url) 转为更适合微信复制的格式
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => (
    label.trim() === url.trim() ? url : `${label} (${url})`
  ));
  out = out.replace(/\n{3,}/g, "\n\n").trim();

  out = out.replace(/\u0000CODE_BLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] ?? "");
  return out;
}

/**
 * 按换行与代码块边界将长文本拆分为多条适合微信发送的消息块，
 * 避免在 ```...``` 代码块内部切断时丢失围栏闭合。
 */
export function splitWeixinText(text, maxLen = 3500) {
  const input = String(text || "").trim();
  if (!input) return [];
  if (input.length <= maxLen) return [input];

  const chunks = [];
  const lines = input.split("\n");
  let current = "";
  let activeFenceHeader = "";

  const pushCurrent = () => {
    if (!current.trim()) {
      current = "";
      return;
    }
    if (activeFenceHeader) {
      chunks.push(`${current.trimEnd()}\n\`\`\``);
      current = `${activeFenceHeader}\n`;
    } else {
      chunks.push(current.trim());
      current = "";
    }
  };

  for (const rawLine of lines) {
    const fenceMatch = /^(`{3,})(.*)$/.exec(rawLine.trim());
    const candidate = current ? `${current}\n${rawLine}` : rawLine;

    // 预留关闭围栏的 4 个字符空间
    const reserve = activeFenceHeader ? 4 : 0;
    if (candidate.length + reserve <= maxLen) {
      current = candidate;
      if (fenceMatch) {
        activeFenceHeader = activeFenceHeader ? "" : rawLine.trim();
      }
      continue;
    }

    if (current.trim()) {
      pushCurrent();
      const nextCandidate = current ? `${current}${rawLine}` : rawLine;
      if (nextCandidate.length + (activeFenceHeader ? 4 : 0) <= maxLen) {
        current = nextCandidate;
        if (fenceMatch) activeFenceHeader = activeFenceHeader ? "" : rawLine.trim();
        continue;
      }
    }

    // 单行本身超过上限时硬切
    let rest = rawLine;
    while (rest.length > 0) {
      const prefixLen = current.length ? current.length + 1 : 0;
      const room = Math.max(64, maxLen - prefixLen - (activeFenceHeader ? 4 : 0));
      const slice = rest.slice(0, room);
      rest = rest.slice(room);
      current = current ? `${current}${current.endsWith("\n") ? "" : "\n"}${slice}` : slice;
      if (rest.length > 0) pushCurrent();
    }
    if (fenceMatch) {
      activeFenceHeader = activeFenceHeader ? "" : rawLine.trim();
    }
  }

  if (current.trim() && current.trim() !== activeFenceHeader) {
    chunks.push(activeFenceHeader ? `${current.trimEnd()}\n\`\`\`` : current.trim());
  }
  return chunks.filter(Boolean);
}

/** 将 Hob Approval 审批对象格式化为微信可读卡片消息。 */
export function formatApprovalMessage(approval, assistantLabel = "Hob") {
  const prefix = assistantLabel ? `${assistantLabel} ` : "";
  const lines = [`【${prefix}请求确认】${approval.title}`];
  if (approval.detail?.trim()) lines.push(approval.detail.trim());

  if (Array.isArray(approval.questions) && approval.questions.length > 0) {
    lines.push("");
    approval.questions.forEach((q, idx) => {
      const n = idx + 1;
      lines.push(`${n}. ${q.title}${q.why ? `（${q.why}）` : ""}`);
      if (q.input) {
        lines.push(`   [填空(${q.input})${q.placeholder ? `：${q.placeholder}` : ""}]`);
      } else {
        for (const opt of q.options || []) {
          const rec = q.recommended === opt.key ? "（推荐）" : "";
          const always = opt.always ? "（以后同类直接执行）" : "";
          lines.push(`   ${opt.key}. ${opt.label}${rec}${always}`);
        }
      }
    });
    lines.push("");
    lines.push("请按题号回复，例如：/reply 1:A 2:文本内容");
  } else {
    if (Array.isArray(approval.options) && approval.options.length > 0) {
      lines.push("");
      for (const opt of approval.options) {
        const rec = approval.recommended === opt.key ? "（推荐）" : "";
        const always = opt.always ? "（以后同类直接允许）" : "";
        lines.push(`${opt.key}. ${opt.label}${rec}${always}`);
      }
    }
    lines.push("");
    lines.push("可直接回复选项字母（A / B / C）或 同意 / 拒绝；自定义说明请发：/reply 你的回复");
    lines.push(`审批编号：${approval.id}`);
  }
  return lines.join("\n");
}

function isNegativeLabel(label) {
  return /拒绝|不同意|取消|停止|不要|不|跳过|放弃|deny|reject|cancel|no\b/i.test(String(label || ""));
}

function pickQuickOption(options, intent) {
  if (!Array.isArray(options) || !options.length) return null;
  if (intent === "approve") {
    return options.find((opt) => /允许|同意|确认|继续|批准|执行|是|allow|approve|yes/i.test(opt.label))
      || options.find((opt) => !isNegativeLabel(opt.label))
      || options[0];
  }
  if (intent === "reject") {
    return options.find((opt) => isNegativeLabel(opt.label))
      || (options.length >= 2 ? options[1] : options[0]);
  }
  return null;
}

function parseSingleQuestionPayload(approval, rawReply) {
  const trimmed = rawReply.trim();
  const letterMatch = /^(?:选(?:择)?\s*)?([ABCabc])(?:[.。、\s]*)$/.exec(trimmed);
  if (letterMatch && Array.isArray(approval.options)) {
    const key = letterMatch[1].toUpperCase();
    if (approval.options.some((opt) => opt.key === key)) return { key };
  }
  if (/^(?:同意|确认|批准|允许|继续|好|好的|可以|yes|ok|y)$/i.test(trimmed)) {
    const opt = pickQuickOption(approval.options, "approve");
    if (opt) return { key: opt.key };
  }
  if (/^(?:拒绝|不同意|取消|不要|不行|算了|停止|no|n|reject|cancel)$/i.test(trimmed)) {
    const opt = pickQuickOption(approval.options, "reject");
    if (opt) return { key: opt.key };
  }
  return null;
}

function parseMultiQuestionPayload(approval, rawText) {
  const questions = approval.questions || [];
  if (!questions.length) return null;
  const answers = new Array(questions.length).fill(null);
  const parts = rawText
    .split(/(?=(?:^|\s)\d+\s*[:：])/)
    .map((part) => part.trim())
    .filter(Boolean);

  for (const part of parts) {
    const m = /^(\d+)\s*[:：]\s*(.+)$/s.exec(part);
    if (!m) continue;
    const idx = Number(m[1]) - 1;
    const val = m[2].trim();
    if (idx < 0 || idx >= questions.length || !val) continue;
    const q = questions[idx];
    if (q.input) {
      answers[idx] = { text: val };
    } else {
      const upper = val.toUpperCase();
      if (q.options?.some((opt) => opt.key === upper)) answers[idx] = { key: upper };
      else answers[idx] = { text: val };
    }
  }
  if (answers.some((item) => item === null)) return null;
  return { answers };
}

/**
 * 解析微信用户发来的审批答复；若不匹配审批答复语法则返回 null（交回普通对话流程）。
 */
export function parseWeixinApprovalReply(text, pendingApprovals) {
  if (!Array.isArray(pendingApprovals) || pendingApprovals.length === 0) return null;
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;

  const explicitId = /^#([A-Za-z0-9_-]+)\s+([\s\S]+)$/.exec(trimmed);
  if (explicitId) {
    const target = pendingApprovals.find((item) => item.id === explicitId[1]);
    if (!target) return { error: `未找到待确认审批 ${explicitId[1]}（可能已过期或已处理）` };
    const rest = explicitId[2].trim();
    if (target.questions?.length) {
      const multi = parseMultiQuestionPayload(target, rest);
      if (!multi) return { error: "多问题审批请按格式填写全部题目，例如：#id 1:A 2:文本" };
      return { approval: target, body: multi };
    }
    const quick = parseSingleQuestionPayload(target, rest);
    return { approval: target, body: quick ?? { text: rest } };
  }

  const latest = pendingApprovals[pendingApprovals.length - 1];

  const cmdMatch = /^\/(?:reply|approve)\s+([\s\S]+)$/i.exec(trimmed);
  if (cmdMatch) {
    const rest = cmdMatch[1].trim();
    if (latest.questions?.length) {
      const multi = parseMultiQuestionPayload(latest, rest);
      if (!multi) return { error: "多问题审批请按格式填写全部题目，例如：/reply 1:A 2:文本" };
      return { approval: latest, body: multi };
    }
    const quick = parseSingleQuestionPayload(latest, rest);
    return { approval: latest, body: quick ?? { text: rest } };
  }

  if (latest.questions?.length) {
    const multi = parseMultiQuestionPayload(latest, trimmed);
    if (multi) return { approval: latest, body: multi };
    return null;
  }

  const quick = parseSingleQuestionPayload(latest, trimmed);
  if (quick) return { approval: latest, body: quick };
  return null;
}

/** 格式化后台任务进度通知。 */
export function formatJobMessage(job, phase, assistantLabel = "") {
  const tag = assistantLabel ? `【${assistantLabel}】` : "";
  if (phase === "running") {
    return `⏳ ${tag}后台任务已启动：${job.title}`;
  }
  const icons = { done: "✅", stuck: "⚠️", failed: "❌", stopped: "⏹️" };
  const labels = { done: "已完成", stuck: "已卡住", failed: "失败", stopped: "已停止" };
  const icon = icons[job.status] || "ℹ️";
  const label = labels[job.status] || job.status;
  const secs = typeof job.durationMs === "number" ? `（用时 ${(job.durationMs / 1000).toFixed(1)}s）` : "";
  const lines = [`${icon} ${tag}后台任务${label}：${job.title}${secs}`];
  if (job.statusReason) lines.push(`原因：${job.statusReason}`);
  if (job.summary?.trim()) {
    const summary = formatWeixinMarkdown(job.summary.trim());
    lines.push("");
    lines.push(summary.length > 1500 ? `${summary.slice(0, 1500)}\n...(完整报告可在 Hob 查看)` : summary);
  }
  return lines.join("\n");
}

/** 根据用户输入的 id 或显示名匹配 Hob 助手（支持精确匹配与唯一前缀/包含匹配）。 */
export function resolveAssistantMatch(query, assistants) {
  const needle = String(query || "").trim();
  if (!needle || !Array.isArray(assistants) || !assistants.length) return { ok: false, matches: [] };
  const lower = needle.toLowerCase();

  const exactId = assistants.find((a) => a.id.toLowerCase() === lower);
  if (exactId) return { ok: true, assistant: exactId };

  const exactName = assistants.filter((a) => String(a.name || "").trim().toLowerCase() === lower);
  if (exactName.length === 1) return { ok: true, assistant: exactName[0] };
  if (exactName.length > 1) return { ok: false, matches: exactName };

  const partial = assistants.filter((a) => (
    a.id.toLowerCase().includes(lower) || String(a.name || "").toLowerCase().includes(lower)
  ));
  if (partial.length === 1) return { ok: true, assistant: partial[0] };
  return { ok: false, matches: partial };
}

/** 解析单条消息开头的 "@助手名 消息内容" 点名语法。 */
export function parseAssistantMention(text, assistants) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("@")) return null;
  const match = /^@([^\s:：,，]+)(?:[\s:：,，]+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const resolved = resolveAssistantMatch(match[1], assistants);
  if (!resolved.ok) {
    return resolved.matches.length > 1
      ? { ambiguous: resolved.matches, query: match[1] }
      : { notFound: match[1] };
  }
  return {
    assistant: resolved.assistant,
    body: (match[2] || "").trim(),
  };
}
