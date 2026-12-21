export const MIRROR_TOOL_NAME = "omni_tool";

const SYSTEM_REMINDER_BLOCK_RE = /<system[-_]reminder>[\s\S]*?<\/system[-_]reminder>/gi;

/**
 * 判断一条消息是否为宿主注入的纯 `<system-reminder>` 系统提醒（不含真实用户文本、图片或 tool-result）。
 * DSH 0.3.x 会在长耗时多步工具调用之间追加 `role: "user"` 的时间采样提醒消息，
 * 绝不能让它打断 `omni_tool` span 续接，也不能被当成新用户指令发给外部 CLI。
 */
export function isPureSystemReminderMessage(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.role === "tool" || msg.role === "assistant") return false;
  const content = msg.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (!trimmed) return false;
    return trimmed.replace(SYSTEM_REMINDER_BLOCK_RE, "").trim() === "";
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  let sawText = false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool-result" || block.type === "tool-call" || block.type === "image" || block.type === "file") {
      return false;
    }
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (!trimmed) continue;
      sawText = true;
      if (trimmed.replace(SYSTEM_REMINDER_BLOCK_RE, "").trim() !== "") {
        return false;
      }
    }
  }
  return sawText;
}

/**
 * 从 DSH GenerateOptions.messages 中提取最后一轮真实用户输入文本及图片引用。
 * 自动跳过尾部纯 `<system-reminder>` 宿主提醒消息，防止将其误当成用户新指令。
 */
export function extractLatestUserTurn(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { text: "", imageRefs: [], hasHistory: false, isPureReminderTail: false };
  }
  const lastMsg = messages[messages.length - 1];
  const isPureReminderTail = isPureSystemReminderMessage(lastMsg);

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user" && !isPureSystemReminderMessage(messages[i])) {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) {
    return { text: "", imageRefs: [], hasHistory: messages.length > 0, isPureReminderTail };
  }
  const msg = messages[lastUserIdx];
  const { text, imageRefs } = extractMessageContent(msg);
  return {
    text,
    imageRefs,
    hasHistory: lastUserIdx > 0,
    isPureReminderTail
  };
}

export function extractMessageContent(msg) {
  if (!msg) return { text: "", imageRefs: [] };
  const content = msg.content;
  if (typeof content === "string") {
    return { text: content.trim(), imageRefs: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", imageRefs: [] };
  }
  const parts = [];
  const imageRefs = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === "image" && block.attachment) {
      imageRefs.push(block.attachment);
    }
  }
  return { text: parts.join("\n\n").trim(), imageRefs };
}

/**
 * 检测当前 stream() 调用是否属于 `omni_tool` 原生卡片镜像的 span 续接：
 * - 先跳过尾部由 DSH 0.3.x 宿主插入的纯 `<system-reminder>` 时间采样/环境提醒消息；
 * - 再定位紧邻的 `tool` / `tool-result` 消息，向上跳过同批连续 `tool-result`，找到对应的前一条 `assistant`；
 * - 若该 `assistant` 包含 `omni_tool` 调用，则解析出 `{ runId, nextCursor }`，直接续播原 RunRecording。
 */
export function detectMirrorContinuation(messages = []) {
  if (!Array.isArray(messages) || messages.length < 2) return null;

  const isToolResultMessage = (m) => {
    if (!m || typeof m !== "object") return false;
    if (m.role === "tool") return true;
    const blocks = Array.isArray(m.content) ? m.content : [];
    return blocks.some((b) => b?.type === "tool-result");
  };

  let idx = messages.length - 1;
  while (idx >= 0 && isPureSystemReminderMessage(messages[idx])) {
    idx -= 1;
  }
  if (idx < 1) return null;

  if (!isToolResultMessage(messages[idx])) return null;
  let prevIdx = idx - 1;
  while (prevIdx >= 0 && (isToolResultMessage(messages[prevIdx]) || isPureSystemReminderMessage(messages[prevIdx]))) {
    prevIdx -= 1;
  }
  if (prevIdx < 0) return null;

  const prev = messages[prevIdx];
  if (!prev || prev.role !== "assistant") return null;

  const prevBlocks = Array.isArray(prev.content) ? prev.content : [];
  let maxStep = -1;
  let matchedRunId = "";
  for (const b of prevBlocks) {
    if (b?.type !== "tool-call" || b.name !== MIRROR_TOOL_NAME) continue;
    try {
      const parsed = typeof b.arguments === "string" ? JSON.parse(b.arguments) : b.arguments;
      if (parsed && typeof parsed.run === "string" && Number.isInteger(parsed.step)) {
        matchedRunId = parsed.run;
        if (parsed.step > maxStep) maxStep = parsed.step;
      }
    } catch {}
  }
  if (!matchedRunId || maxStep < 0) return null;
  return { runId: matchedRunId, nextCursor: maxStep + 1 };
}

/**
 * 当尚未绑定外部持久化线程、但 DSH 历史里已有前序对话时，
 * 生成精炼的前文移交摘要（避免超长历史爆掉首轮提示词）。
 */
export function buildColdStartTranscriptContext(messages = [], maxChars = 12_000) {
  if (!Array.isArray(messages) || messages.length <= 1) return "";
  const prior = messages.slice(0, -1);
  const lines = [];
  for (const m of prior.slice(-12)) {
    const role = m?.role === "user" ? "用户" : m?.role === "assistant" ? "助手" : "";
    if (!role) continue;
    const { text } = extractMessageContent(m);
    if (!text) continue;
    const clipped = text.length > 1500 ? `${text.slice(0, 1200)}\n...[已省略 ${text.length - 1500} 字符]...\n${text.slice(-300)}` : text;
    lines.push(`[${role}]: ${clipped}`);
  }
  const joined = lines.join("\n\n");
  if (!joined) return "";
  const body = joined.length > maxChars ? joined.slice(-maxChars) : joined;
  return `以下是此前同一 DSH 会话中的上下文摘录（用于保持连贯，请直接接着完成最新请求）：\n\n${body}`;
}

/**
 * 将 Codex / Claude 常见工具名归一化为统一语义类别，供原生卡片展示器渲染。
 */
export function classifyToolKind(toolName = "") {
  const s = String(toolName || "").trim().toLowerCase();
  if (!s) return "generic";
  if (/(commandexecution|bash|shell|exec_command|run_command|terminal)/.test(s)) return "terminal";
  if (/(filechange|apply_patch|edit|write|notebookedit|patch)/.test(s)) return "diff";
  if (/(read|view_file|cat)/.test(s)) return "read";
  if (/(grep|glob|search|websearch|web_search|find|ls)/.test(s)) return "search";
  if (/(mcp|dynamictool|tool_call)/.test(s)) return "mcp";
  return "generic";
}

const SESSION_TITLE_SYSTEM_RE = /create a concise title for an ai coding-assistant session/i;
const SESSION_TITLE_INPUT_PREFIX_RE = /^\s*generate the session title from this json array of human messages:\s*/i;
const SESSION_TITLE_GREETING_PREFIX_RE = /^(?:请帮我|帮我|麻烦帮我|麻烦|请你|请|你好[，,！!\s]*|您好[，,！!\s]*|请问[，,：:\s]*|hi\b[\s,!]*|hello\b[\s,!]*|hey\b[\s,!]*|please\s+)/i;

/**
 * 精准识别 DSH 原生自动起标题辅助请求（`purpose: "session-title"`）。
 * 此类请求必须与主会话完全隔离：绝不可打断正在执行的主回合、绝不可覆写外部 threadId、也绝不消耗付费额度。
 */
export function isSessionTitleRequest(options = {}) {
  if (!options || typeof options !== "object") return false;
  if (String(options.purpose || "").trim().toLowerCase() === "session-title") {
    return true;
  }
  const messages = Array.isArray(options.messages) ? options.messages : [];
  if (messages.length === 1) {
    const first = messages[0];
    if (String(first?.source?.kind || "").trim().toLowerCase() === "dsh-session-title-llm") {
      return true;
    }
    const systemText = typeof options.system === "string" ? options.system : "";
    if (SESSION_TITLE_SYSTEM_RE.test(systemText)) {
      const { text } = extractMessageContent(first);
      if (SESSION_TITLE_INPUT_PREFIX_RE.test(text)) return true;
    }
  }
  return false;
}

/**
 * 将模型或规则生成的原始标题清洗为干净的单行自然语言标题（去 Markdown/引号/前缀/控制字符）。
 */
export function sanitizeSessionTitle(rawText = "", { maxCjkChars = 16, maxWords = 8 } = {}) {
  const firstLine = String(rawText || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0) || "";

  let clean = firstLine
    .replace(/^[*#>\-\s]+/, "")
    .replace(/^(?:标题|会话标题|title)\s*[:：]\s*/i, "")
    .replace(/^["'“”‘’《》【】\[\]`]+|["'“”‘’《》【】\[\]`]+$/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!clean) return "";

  const cjkCount = (clean.match(/[\u3400-\u9FFF]/g) || []).length;
  if (cjkCount >= 2) {
    if (clean.length > maxCjkChars) {
      clean = clean.slice(0, maxCjkChars).replace(/[，,。、；;：:！？!?\-\s]+$/u, "").trim();
    }
  } else {
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length > maxWords) {
      clean = words.slice(0, maxWords).join(" ");
    }
    if (clean.length > 64) {
      clean = clean.slice(0, 64).trim();
    }
  }
  return clean.replace(/[。，,；;：:]+$/u, "").trim();
}

/**
 * 纯本地零成本确定性标题提炼器（0 Token / 0 网络 / 0 延迟）：
 * 直接从 DSH 传入的首条人类消息 JSON 提炼干净、自然的会话标题。
 */
export function deriveDeterministicSessionTitle(options = {}, { maxCjkChars = 14, maxWords = 6 } = {}) {
  const messages = Array.isArray(options?.messages) ? options.messages : [];
  const rawInput = messages.length > 0 ? extractMessageContent(messages[0]).text : "";
  let humanText = rawInput;

  const stripped = rawInput.replace(SESSION_TITLE_INPUT_PREFIX_RE, "").trim();
  if (stripped.startsWith("[")) {
    try {
      const arr = JSON.parse(stripped);
      if (Array.isArray(arr) && arr.length > 0) {
        const firstItem = arr[0];
        if (typeof firstItem === "string") {
          humanText = firstItem;
        } else if (firstItem && typeof firstItem === "object") {
          humanText = String(firstItem.text || firstItem.content || firstItem.message || "");
        }
      }
    } catch {}
  }

  let candidate = String(humanText || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/(?:\/Users\/|\/private\/|\/tmp\/|[A-Za-z]:\\)\S+/g, " ")
    .replace(/<system[-_]reminder>[\s\S]*?<\/system[-_]reminder>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const firstClause = candidate.split(/[。！？!?\n；;]/u).map((s) => s.trim()).find(Boolean) || candidate;
  let core = firstClause;
  for (let i = 0; i < 3; i += 1) {
    const next = core.replace(SESSION_TITLE_GREETING_PREFIX_RE, "").trim();
    if (!next || next === core) break;
    core = next;
  }

  const title = sanitizeSessionTitle(core || candidate, { maxCjkChars, maxWords });
  return title || "新对话";
}
