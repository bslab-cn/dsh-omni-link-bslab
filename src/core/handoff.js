import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extractMessageContent, isPureSystemReminderMessage } from "./prompt-utils.js";

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;
const SECRET_KV_RE = /\b(token|password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|cookie|session[_-]?id)\s*([=:])\s*(['"]?)[^\s'";&]+(\3)/gi;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._\-+/=]+/gi;
const URL_CRED_RE = /(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi;
const HANDOFF_CMD_RE = /^\/?omni\s+(?:handoff|relay|交接单|交接|接力|接力单)(?:\s|$)/i;

const FILE_MODIFY_TOOL_RE = /^(?:filechange|edit|multiedit|write|notebookedit|apply_patch|edit_file|write_file)$/i;
const COMMAND_TOOL_RE = /^(?:commandexecution|bash|shell|exec_command|run_command|terminal)$/i;
const TODO_TOOL_RE = /^(?:todo_write|todowrite|update_steps|update_plan)$/i;

export function stripAnsi(text = "") {
  return String(text || "").replace(ANSI_ESCAPE_RE, "");
}

export function compressSingleLine(text = "", maxLen = 140) {
  const clean = stripAnsi(text).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function redactSensitiveText(text = "") {
  return String(text || "")
    .replace(URL_CRED_RE, "$1***:***@")
    .replace(BEARER_RE, "$1 ***")
    .replace(SECRET_KV_RE, "$1$2$3***$4");
}

function normalizeFilePath(filePath, cwd = "") {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  if (cwd && path.isAbsolute(raw)) {
    try {
      const rel = path.relative(cwd, raw);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return rel.replace(/\\/g, "/");
      }
    } catch {}
  }
  return raw;
}

function pushUnique(list, value, limit) {
  if (!value || list.includes(value)) return;
  if (list.length < limit) list.push(value);
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function runGit(cwd, args, timeout = 1200) {
  try {
    return execFileSync("git", args, {
      cwd,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "";
  }
}

/**
 * 采集工作目录及 Git 现场快照（单条 git 命令超时 1200ms，非 Git 仓或异常静默降级）。
 */
export function collectWorkspaceSnapshot(cwd = "") {
  const dir = String(cwd || "").trim();
  if (!dir) return "";
  const lines = [`- 工作目录：\`${dir}\``];

  let exists = false;
  try {
    exists = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {}
  if (!exists) return lines.join("\n");

  const branch = runGit(dir, ["branch", "--show-current"]) || runGit(dir, ["rev-parse", "--short", "HEAD"]);
  if (branch) {
    lines.push(`- Git 分支：\`${branch}\``);
  }

  const lastCommit = runGit(dir, ["log", "-n", "1", "--oneline"]);
  if (lastCommit) {
    lines.push(`- 最近提交：\`${compressSingleLine(lastCommit, 96)}\``);
  }

  const statusRaw = runGit(dir, ["status", "-sb"]);
  if (statusRaw) {
    const statusLines = statusRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const changes = statusLines.filter((l) => !l.startsWith("##"));
    if (changes.length === 0) {
      lines.push("- 未提交变更：无");
    } else {
      const sample = changes.slice(0, 6).join(", ");
      const suffix = changes.length > 6 ? ` 等 ${changes.length} 项` : "";
      lines.push(`- 未提交变更：${compressSingleLine(sample, 110)}${suffix}`);
    }
  }

  const diffStat = runGit(dir, ["diff", "--stat"]);
  if (diffStat) {
    const statLines = diffStat.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const summary = statLines[statLines.length - 1] || "";
    if (summary) {
      lines.push(`- Diff 摘要：${compressSingleLine(summary, 96)}`);
    }
  }

  return lines.join("\n");
}

function extractFilesFromToolArgs(toolName, args, cwd, outFiles, limit = 8) {
  if (!args || typeof args !== "object") return;
  if (!FILE_MODIFY_TOOL_RE.test(String(toolName || "").trim())) return;

  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      pushUnique(outFiles, normalizeFilePath(p, cwd), limit);
    }
  }
  if (Array.isArray(args.changes)) {
    for (const ch of args.changes) {
      if (ch && typeof ch === "object" && ch.path) {
        pushUnique(outFiles, normalizeFilePath(ch.path, cwd), limit);
      }
    }
  }
  for (const key of ["file_path", "path", "notebook_path", "targetPath", "Path"]) {
    if (typeof args[key] === "string" && args[key].trim()) {
      pushUnique(outFiles, normalizeFilePath(args[key], cwd), limit);
    }
  }
}

function extractCommandFromToolArgs(toolName, args) {
  if (!args || typeof args !== "object") return "";
  if (!COMMAND_TOOL_RE.test(String(toolName || "").trim())) return "";
  const rawCmd = args.command ?? args.cmd ?? args.CommandLine ?? "";
  if (Array.isArray(rawCmd)) {
    return compressSingleLine(redactSensitiveText(rawCmd.join(" ")), 72);
  }
  return compressSingleLine(redactSensitiveText(String(rawCmd || "")), 72);
}

function extractErrorSnippet(output) {
  if (!output) return "";
  if (typeof output === "string") {
    return compressSingleLine(redactSensitiveText(output), 140);
  }
  if (typeof output === "object") {
    if (Array.isArray(output.content)) {
      const text = output.content
        .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join(" ");
      return compressSingleLine(redactSensitiveText(text), 140);
    }
    const raw = output.message || output.error || output.stderr || output.text || JSON.stringify(output);
    return compressSingleLine(redactSensitiveText(String(raw || "")), 140);
  }
  return compressSingleLine(redactSensitiveText(String(output)), 140);
}

function unwrapMirrorToolCall(name, rawArgs) {
  const args = parseJsonSafe(rawArgs) || {};
  if (String(name || "").trim() === "omni_tool" && args.tool) {
    return {
      toolName: String(args.tool || "").trim(),
      args: parseJsonSafe(args.input) || (args.input && typeof args.input === "object" ? args.input : {})
    };
  }
  return { toolName: String(name || "").trim(), args };
}

/**
 * 从 RunRecording 的 tool-step 事件及 rec.error 提取回合操作足迹。
 */
export function summarizeRecordingFootprint(rec) {
  const result = {
    driverId: String(rec?.driverId || ""),
    model: String(rec?.model || ""),
    touchedFiles: [],
    commands: [],
    lastError: ""
  };
  if (!rec) return result;

  const cwd = String(rec.cwd || "").trim();
  const len = Number.isInteger(rec.length) ? rec.length : Array.isArray(rec.events) ? rec.events.length : 0;

  for (let i = 0; i < len; i += 1) {
    const ev = typeof rec.eventAt === "function" ? rec.eventAt(i) : rec.events?.[i];
    if (!ev || ev.kind !== "tool-step") continue;

    const toolName = String(ev.tool || "").trim();
    const args = ev.args && typeof ev.args === "object" ? ev.args : parseJsonSafe(ev.args) || {};
    extractFilesFromToolArgs(toolName, args, cwd, result.touchedFiles, 8);

      const cmd = extractCommandFromToolArgs(toolName, args);
    if (cmd) {
      const exitCode = Number.isInteger(ev.exitCode)
        ? ev.exitCode
        : Number.isInteger(args.exitCode)
          ? args.exitCode
          : ev.isError ? 1 : 0;
      const failed = Boolean(ev.isError) || (Number.isInteger(exitCode) && exitCode !== 0);
      result.commands.push({ cmd, ok: !failed, exitCode });
      if (failed) {
        const errSnippet = extractErrorSnippet(ev.output || `${toolName} failed`);
        if (errSnippet) result.lastError = errSnippet;
      } else {
        result.lastError = "";
      }
    } else if (ev.isError) {
      const errSnippet = extractErrorSnippet(ev.output || `${toolName} failed`);
      if (errSnippet) result.lastError = errSnippet;
    }
  }

  if (result.commands.length > 4) {
    result.commands = result.commands.slice(-4);
  }

  if (rec.error) {
    const errText = rec.error instanceof Error ? rec.error.message : String(rec.error);
    const snippet = compressSingleLine(redactSensitiveText(errText), 140);
    if (snippet) result.lastError = snippet;
  }

  return result;
}

/**
 * 扫描宿主最近 20 条消息中的 tool-call / tool-result（含 omni_tool 镜像解包），提取操作足迹。
 */
export function extractMessagesFootprint(messages = [], cwd = "") {
  const result = {
    touchedFiles: [],
    commands: [],
    lastError: ""
  };
  if (!Array.isArray(messages) || messages.length === 0) return result;

  const recent = messages.slice(-20);
  const callMeta = new Map();

  for (const msg of recent) {
    if (!msg || typeof msg !== "object") continue;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "tool-call") {
        const { toolName, args } = unwrapMirrorToolCall(block.name, block.arguments ?? block.input);
        extractFilesFromToolArgs(toolName, args, cwd, result.touchedFiles, 8);
        const cmd = extractCommandFromToolArgs(toolName, args);
        if (cmd) {
          const entry = { cmd, ok: true, exitCode: 0 };
          result.commands.push(entry);
          const cid = block.id || block.callId || "";
          if (cid) callMeta.set(cid, entry);
        }
        continue;
      }

      if (block.type === "tool-result") {
        const exitCode = Number.isInteger(block.exitCode) ? block.exitCode : undefined;
        const isErr = Boolean(block.isError || block.error) || (exitCode !== undefined && exitCode !== 0);
        const cid = block.toolCallId || block.callId || block.id || "";
        if (isErr) {
          if (cid && callMeta.has(cid)) {
            const entry = callMeta.get(cid);
            entry.ok = false;
            entry.exitCode = exitCode ?? 1;
          }
          const snippet = extractErrorSnippet(block.output ?? block.content ?? block.error ?? "");
          if (snippet) result.lastError = snippet;
        } else if (cid && callMeta.has(cid)) {
          result.lastError = "";
        }
      }
    }
  }

  if (result.commands.length > 4) {
    result.commands = result.commands.slice(-4);
  }
  return result;
}

/**
 * 合并去重多个足迹对象，输出 <= 320 字的紧凑列表文本。
 */
export function formatFootprintLines(footprints = []) {
  const list = (Array.isArray(footprints) ? footprints : [footprints]).filter((f) => f && typeof f === "object");
  if (list.length === 0) return "";

  const files = [];
  const commands = [];
  let lastError = "";

  for (const fp of list) {
    if (Array.isArray(fp.touchedFiles)) {
      for (const f of fp.touchedFiles) pushUnique(files, String(f || "").trim(), 8);
    }
    if (Array.isArray(fp.recentFiles)) {
      for (const f of fp.recentFiles) pushUnique(files, String(f || "").trim(), 8);
    }
    if (Array.isArray(fp.commands)) {
      for (const c of fp.commands) {
        if (!c || !c.cmd) continue;
        const cleanCmd = compressSingleLine(redactSensitiveText(c.cmd), 72);
        if (!cleanCmd) continue;
        const existingIdx = commands.findIndex((x) => x.cmd === cleanCmd);
        if (existingIdx >= 0) commands.splice(existingIdx, 1);
        commands.push({ cmd: cleanCmd, ok: c.ok !== false, exitCode: c.exitCode });
      }
    }
    if (typeof fp.lastError === "string" && fp.lastError.trim()) {
      lastError = compressSingleLine(redactSensitiveText(fp.lastError), 140);
    }
  }

  const lines = [];
  if (files.length > 0) {
    lines.push(`- 前序触碰文件：${files.slice(0, 8).map((f) => `\`${f}\``).join("、")}`);
  }
  if (commands.length > 0) {
    const tail = commands.slice(-4).map((c) => `\`${c.cmd}\`(${c.ok ? "通过" : "失败"})`);
    lines.push(`- 最近执行命令：${tail.join("；")}`);
  }
  if (lastError) {
    lines.push(`- 待留意报错：${lastError}`);
  }

  const joined = lines.join("\n");
  if (joined.length <= 320) return joined;
  return `${joined.slice(0, 319).trimEnd()}…`;
}

/**
 * 组装跨脑交接所需的「工作区与前序操作现场」摘要块。
 */
export function buildWorkspaceAndFootprintDigest({ cwd = "", messages = [], sessionFootprint = null } = {}) {
  const snapshot = collectWorkspaceSnapshot(cwd);
  const msgFootprint = extractMessagesFootprint(messages, cwd);
  const footprintText = formatFootprintLines([sessionFootprint, msgFootprint]);

  const body = [snapshot, footprintText].filter(Boolean).join("\n");
  if (!body) return "";
  return `### 工作区与前序操作现场\n${body}`;
}

function isHandoffCommandText(text = "") {
  return HANDOFF_CMD_RE.test(String(text || "").trim());
}

function extractTodosFromArgs(toolName, args, targetList) {
  if (!TODO_TOOL_RE.test(String(toolName || "").trim()) || !args || typeof args !== "object") return;
  const items = Array.isArray(args.todos) ? args.todos : Array.isArray(args.steps) ? args.steps : Array.isArray(args.plan) ? args.plan : null;
  if (!items) return;
  targetList.length = 0;
  for (const item of items) {
    if (targetList.length >= 5) break;
    if (typeof item === "string") {
      const s = compressSingleLine(item, 60);
      if (s) targetList.push(s);
    } else if (item && typeof item === "object") {
      const st = String(item.status || "").trim().toLowerCase();
      if (st === "done" || st === "completed" || st === "skipped" || st === "finished") continue;
      const label = item.content || item.title || item.step || item.description || "";
      if (label) targetList.push(compressSingleLine(label, 64));
    }
  }
}

/**
 * 从 DSH 事件流（snapshotEvents）或普通 messages 中提取干净的任务接力事实。
 */
export function extractSessionRelayFacts({
  events = [],
  messages = [],
  sessionSummary = null,
  footprint = null,
  cwd = "",
  extraNote = ""
} = {}) {
  const userRequests = [];
  let lastAssistantText = "";
  const touchedFiles = [];
  const commands = [];
  const todos = [];
  let lastError = "";
  const callMeta = new Map();

  const recordUser = (rawText) => {
    const t = String(rawText || "").trim();
    if (!t || isHandoffCommandText(t)) return;
    const stripped = t.replace(/<system[-_]reminder>[\s\S]*?<\/system[-_]reminder>/gi, "").trim();
    if (!stripped) return;
    userRequests.push(compressSingleLine(stripped, 140));
  };

  const recordAssistant = (rawText) => {
    const t = String(rawText || "").trim();
    if (!t) return;
    lastAssistantText = compressSingleLine(t, 180);
  };

  if (Array.isArray(events) && events.length > 0) {
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      const type = String(ev.type || "").trim();
      const data = ev.data && typeof ev.data === "object" ? ev.data : ev;

      if (type === "user/message" || type === "user_message") {
        const msgObj = data.message && typeof data.message === "object" ? data.message : { content: data.content ?? data.text ?? "" };
        if (!isPureSystemReminderMessage({ role: "user", content: msgObj.content ?? data.text ?? "" })) {
          const { text } = extractMessageContent(msgObj);
          recordUser(text || (typeof data.text === "string" ? data.text : ""));
        }
      } else if (type === "assistant/message" || type === "assistant_message") {
        const msgObj = data.message && typeof data.message === "object" ? data.message : { content: data.content ?? data.text ?? "" };
        const { text } = extractMessageContent(msgObj);
        recordAssistant(text || (typeof data.text === "string" ? data.text : ""));
      } else if (type === "tool/call" || type === "tool_call" || type === "tool-call") {
        const { toolName, args } = unwrapMirrorToolCall(data.name || data.tool, data.arguments ?? data.input ?? data.args);
        extractFilesFromToolArgs(toolName, args, cwd, touchedFiles, 8);
        extractTodosFromArgs(toolName, args, todos);
        const cmd = extractCommandFromToolArgs(toolName, args);
        if (cmd) {
          const entry = { cmd, ok: true, exitCode: 0 };
          commands.push(entry);
          const cid = data.callId || data.id || data.toolCallId || "";
          if (cid) callMeta.set(cid, entry);
        }
      } else if (type === "tool/result" || type === "tool_result" || type === "tool-result") {
        const msgObj = data.message && typeof data.message === "object" ? data.message : null;
        const exitCode = Number.isInteger(data.exitCode) ? data.exitCode : (Number.isInteger(msgObj?.exitCode) ? msgObj.exitCode : undefined);
        const isErr = Boolean(data.isError || data.error || msgObj?.isError) || (exitCode !== undefined && exitCode !== 0);
        const cid = data.callId || msgObj?.source?.callId || msgObj?.toolCallId || data.toolCallId || data.id || "";
        if (isErr) {
          if (cid && callMeta.has(cid)) {
            const entry = callMeta.get(cid);
            entry.ok = false;
            entry.exitCode = exitCode ?? 1;
          }
          const snippet = extractErrorSnippet(data.output ?? data.content ?? data.error ?? msgObj?.content ?? "");
          if (snippet) lastError = snippet;
        } else if (cid && callMeta.has(cid)) {
          lastError = "";
        }
      }
    }
  } else if (Array.isArray(messages) && messages.length > 0) {
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "user") {
        if (isPureSystemReminderMessage(msg)) continue;
        const { text } = extractMessageContent(msg);
        recordUser(text);
      } else if (msg.role === "assistant") {
        const { text } = extractMessageContent(msg);
        recordAssistant(text);
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        for (const b of blocks) {
          if (b?.type === "tool-call") {
            const { toolName, args } = unwrapMirrorToolCall(b.name, b.arguments ?? b.input);
            extractFilesFromToolArgs(toolName, args, cwd, touchedFiles, 8);
            extractTodosFromArgs(toolName, args, todos);
            const cmd = extractCommandFromToolArgs(toolName, args);
            if (cmd) {
              const entry = { cmd, ok: true, exitCode: 0 };
              commands.push(entry);
              const cid = b.id || b.callId || "";
              if (cid) callMeta.set(cid, entry);
            }
          }
        }
      } else if (msg.role === "tool") {
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        for (const b of blocks) {
          if (b?.type === "tool-result" && (b.isError || b.error)) {
            const cid = b.toolCallId || b.callId || b.id || "";
            if (cid && callMeta.has(cid)) {
              callMeta.get(cid).ok = false;
            }
            const snippet = extractErrorSnippet(b.output ?? b.content ?? b.error ?? "");
            if (snippet) lastError = snippet;
          }
        }
      }
    }
  }

  const mergedFootprints = [
    footprint,
    sessionSummary?.lastFootprint,
    sessionSummary?.recentFiles ? { recentFiles: sessionSummary.recentFiles } : null,
    { touchedFiles, commands: commands.slice(-4), lastError }
  ].filter(Boolean);

  const finalFiles = [];
  const finalCommands = [];
  let finalError = "";
  for (const fp of mergedFootprints) {
    if (Array.isArray(fp.touchedFiles)) {
      for (const f of fp.touchedFiles) pushUnique(finalFiles, String(f || "").trim(), 8);
    }
    if (Array.isArray(fp.recentFiles)) {
      for (const f of fp.recentFiles) pushUnique(finalFiles, String(f || "").trim(), 8);
    }
    if (Array.isArray(fp.commands)) {
      for (const c of fp.commands) {
        if (!c || !c.cmd) continue;
        const cleanCmd = compressSingleLine(redactSensitiveText(c.cmd), 72);
        if (!cleanCmd) continue;
        const idx = finalCommands.findIndex((x) => x.cmd === cleanCmd);
        if (idx >= 0) finalCommands.splice(idx, 1);
        finalCommands.push({ cmd: cleanCmd, ok: c.ok !== false, exitCode: c.exitCode });
      }
    }
    if (typeof fp.lastError === "string" && fp.lastError.trim()) {
      finalError = compressSingleLine(redactSensitiveText(fp.lastError), 140);
    }
  }

  return {
    cwd: String(cwd || "").trim(),
    goal: userRequests[0] || "",
    recentRequests: userRequests.slice(-3),
    lastAssistantSummary: lastAssistantText,
    touchedFiles: finalFiles.slice(0, 8),
    commands: finalCommands.slice(-4),
    todos,
    lastError: finalError,
    extraNote: compressSingleLine(String(extraNote || "").trim(), 140),
    workspaceSnapshot: collectWorkspaceSnapshot(cwd)
  };
}

/**
 * 纯规则 0ms 生成 <= maxChars 的四段式接力正文。
 */
export function buildDeterministicRelayCard(facts = {}, { maxChars = 760 } = {}) {
  const f = facts && typeof facts === "object" ? facts : {};

  const bgLines = ["## 任务接力背景"];
  if (f.goal) {
    bgLines.push(`- 初始目标：${f.goal}`);
  }
  const latestReq = Array.isArray(f.recentRequests) && f.recentRequests.length > 0
    ? f.recentRequests[f.recentRequests.length - 1]
    : "";
  if (latestReq && latestReq !== f.goal) {
    bgLines.push(`- 最近请求：${latestReq}`);
  }
  if (bgLines.length === 1) {
    bgLines.push("- 当前会话尚无明确历史目标，请结合工作区现场确认任务。");
  }

  const wsLines = ["## 工作区与改动现场"];
  if (f.workspaceSnapshot) {
    wsLines.push(f.workspaceSnapshot);
  } else if (f.cwd) {
    wsLines.push(`- 工作目录：\`${f.cwd}\``);
  }
  if (Array.isArray(f.touchedFiles) && f.touchedFiles.length > 0) {
    wsLines.push(`- 触碰文件：${f.touchedFiles.slice(0, 8).map((x) => `\`${x}\``).join("、")}`);
  }
  if (wsLines.length === 1) {
    wsLines.push("- 暂未记录工作目录或文件变更。");
  }

  const progressLines = ["## 已验证进展与排雷"];
  if (f.lastAssistantSummary) {
    progressLines.push(`- 前序结论：${f.lastAssistantSummary}`);
  }
  if (Array.isArray(f.commands) && f.commands.length > 0) {
    const cmdText = f.commands.slice(-4).map((c) => `\`${c.cmd}\`(${c.ok ? "通过" : "失败"})`).join("；");
    progressLines.push(`- 最近命令：${cmdText}`);
  }
  if (f.lastError) {
    progressLines.push(`- 待排查报错：${f.lastError}`);
  }
  if (progressLines.length === 1) {
    progressLines.push("- 暂无已记录的命令验证或报错信息。");
  }

  const nextLines = ["## 下一步推进要求"];
  if (f.extraNote) {
    nextLines.push(`- 接力重点：${f.extraNote}`);
  }
  if (Array.isArray(f.todos) && f.todos.length > 0) {
    for (const todo of f.todos.slice(0, 4)) {
      nextLines.push(`- ${todo}`);
    }
  } else {
    nextLines.push("- 基于上述工作区状态与已验证结论继续推进，先核实关键改动与测试结果再修改代码。");
  }

  const full = [
    bgLines.join("\n"),
    wsLines.join("\n"),
    progressLines.join("\n"),
    nextLines.join("\n")
  ].join("\n\n");

  if (full.length <= maxChars) return full;

  // 若超限，按优先级裁剪中间细节，保留四段标题完整
  const budgetPerSection = Math.max(80, Math.floor((maxChars - 12) / 4));
  const clipSection = (text) => {
    if (text.length <= budgetPerSection) return text;
    return `${text.slice(0, Math.max(1, budgetPerSection - 1)).trimEnd()}…`;
  };
  const compact = [
    clipSection(bgLines.join("\n")),
    clipSection(wsLines.join("\n")),
    clipSection(progressLines.join("\n")),
    clipSection(nextLines.join("\n"))
  ].join("\n\n");
  return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}
