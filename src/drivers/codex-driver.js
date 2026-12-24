import { execFile as execFileCb, spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseCodexRateLimits } from "../core/quota-store.js";

const execFileAsync = promisify(execFileCb);

const EFFORT_DISPLAY = {
  none: "关闭 (none)",
  minimal: "极低 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "超高 (xhigh)",
  max: "极高 (max)",
  ultra: "极智多代理 (ultra)",
  persistent: "持久深挖 (persistent)"
};

export function resolveCodexBinary(configured = "") {
  const candidates = [
    configured,
    process.env.DSH_OMNI_CODEX_BIN || "",
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex"
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return "codex";
}

function parseCodexSeriesAndVersion(id = "") {
  const s = String(id || "").trim().toLowerCase();
  const m = /^gpt-(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([a-z0-9]+))?/.exec(s);
  if (!m) return null;
  const ver = [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
  const series = m[4] || "base";
  return { series, ver };
}

function compareCodexVer(a = [], b = []) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const CODEX_SERIES_ORDER = { astra: 0, sol: 1, terra: 2, luna: 3, codex: 4, base: 5 };

/**
 * 动态语义版本分族置顶：Codex 每个系列只留最新一代并按版本高低（最新版置顶）排列，
 * 避免历史淘汰旧代占满菜单；上游升级新版本自动登顶。
 */
export function pruneAndRankCodexModels(models = [], { showLegacyModels = false } = {}) {
  const list = Array.isArray(models) ? [...models] : [];
  if (list.length <= 1) return list;

  const sortEntries = (entries) =>
    entries.sort((a, b) => {
      const vDiff = compareCodexVer(b.info.ver, a.info.ver);
      if (vDiff !== 0) return vDiff;
      const sDiff = (CODEX_SERIES_ORDER[a.info.series] ?? 9) - (CODEX_SERIES_ORDER[b.info.series] ?? 9);
      if (sDiff !== 0) return sDiff;
      return String(a.model?.id || "").length - String(b.model?.id || "").length;
    });

  if (showLegacyModels) {
    const parsed = [];
    const others = [];
    for (const m of list) {
      const info = parseCodexSeriesAndVersion(m?.id);
      if (info) parsed.push({ model: m, info });
      else others.push(m);
    }
    return [...sortEntries(parsed).map((x) => x.model), ...others];
  }

  if (list.length <= 2) return list;

  const bestBySeries = new Map();
  const others = [];
  for (const m of list) {
    const info = parseCodexSeriesAndVersion(m?.id);
    if (!info) {
      others.push(m);
      continue;
    }
    const prev = bestBySeries.get(info.series);
    const cmp = prev ? compareCodexVer(info.ver, prev.info.ver) : 1;
    const preferShorter = cmp === 0 && String(m?.id || "").length < String(prev?.model?.id || "").length;
    if (!prev || cmp > 0 || preferShorter) {
      bestBySeries.set(info.series, { model: m, info });
    }
  }
  const ranked = sortEntries(Array.from(bestBySeries.values())).map((x) => x.model);
  return [...ranked, ...others];
}

function normalizeCodexModels(rawList = [], opts = {}) {
  const list = Array.isArray(rawList) ? rawList : [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    if (!m || m.hidden) continue;
    const id = String(m.model || m.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts
          .map((e) => {
            const eid = String(typeof e === "string" ? e : e?.reasoningEffort || e?.id || "").trim();
            if (!eid) return null;
            return {
              id: eid,
              name: EFFORT_DISPLAY[eid] || eid,
              ...(typeof e === "object" && e?.description ? { description: String(e.description) } : {})
            };
          })
          .filter(Boolean)
      : [];
    const modalities = [];
    if (Array.isArray(m.inputModalities)) {
      for (const x of m.inputModalities) {
        if ((x === "text" || x === "image" || x === "audio") && !modalities.includes(x)) {
          modalities.push(x);
        }
      }
    } else {
      modalities.push("text", "image");
    }
    const finalModalities = modalities.length > 0 ? modalities : ["text"];
    const hasPriority = Array.isArray(m.serviceTiers) && m.serviceTiers.some((t) => t?.id === "priority");
    out.push({
      provider: "codex",
      id,
      name: String(m.displayName || id),
      description: String(m.description || ""),
      inputModalities: finalModalities,
      supportsAudio: finalModalities.includes("audio"),
      supportsImage: finalModalities.includes("image"),
      isDefault: Boolean(m.isDefault),
      defaultEffort: typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : (efforts[1]?.id || efforts[0]?.id || "medium"),
      efforts,
      supportsPriority: hasPriority,
      contextWindow: Number(m.contextWindow) || 400_000
    });
  }
  return pruneAndRankCodexModels(out, opts);
}

/**
 * Codex 官方 `app-server --stdio` 持久化驱动卡：
 * - 完全走官方 JSON-RPC 协议，100% 复用本机登录态，绝不触碰或抽取认证凭据；
 * - 内置空闲看门狗（无活跃回合超 idleTimeoutMs 自动优雅回收子进程，下次请求半秒无感拉起续聊）；
 * - 实时接收 `account/rateLimits/updated` 零轮询刷新 QuotaStore；
 * - 审批请求与提问请求全部交由母舰 ApprovalBridge 统一裁决。
 */
const DEFAULT_CODEX_TURN_IDLE_TIMEOUT_MS = 8 * 60_000;
const MAX_CODEX_STDOUT_LINE_CHARS = 8 * 1024 * 1024;

export class CodexDriver {
  constructor({ getConfig, quotaStore, approvalBridge, dynamicToolsProvider = null, turnIdleTimeoutMs = DEFAULT_CODEX_TURN_IDLE_TIMEOUT_MS, log = () => {}, spawnFn = defaultSpawn, execFileFn = execFileAsync }) {
    this.id = "codex";
    this.displayName = "Codex (官方应用服务)";
    this.family = "openai";
    this.getConfig = getConfig;
    this.quotaStore = quotaStore;
    this.approvalBridge = approvalBridge;
    this.dynamicToolsProvider = dynamicToolsProvider;
    this.turnIdleTimeoutMs = Math.max(200, Number(turnIdleTimeoutMs) || DEFAULT_CODEX_TURN_IDLE_TIMEOUT_MS);
    this.log = log;
    this.spawnFn = spawnFn;
    this.execFileFn = execFileFn;

    this.proc = null;
    this.readyPromise = null;
    this.stdoutBuf = "";
    this.seq = 1;
    this.pending = new Map();
    this.activeTurns = new Map(); // turnKey(threadId) -> turnContext
    this.cachedModels = [];
    this.cachedVersion = "";
    this.cachedFeatures = [];
    this.cachedCollabModes = [];
    this.skillsSynced = false;
    this.idleTimer = null;
    this.serviceTierOverride = null;
  }

  isEnabled() {
    return this.getConfig?.()?.codexEnabled !== false;
  }

  getServiceTier() {
    if (this.serviceTierOverride !== null) return this.serviceTierOverride;
    return this.getConfig?.()?.codexServiceTier || "";
  }

  setServiceTier(tier) {
    const v = String(tier || "").trim().toLowerCase();
    this.serviceTierOverride = v === "default" || v === "off" || v === "" ? "" : v;
    return this.serviceTierOverride || "default";
  }

  async #detectVersion(bin) {
    try {
      const { stdout } = await this.execFileFn(bin, ["--version"], { timeout: 5000, encoding: "utf8" });
      return String(stdout || "").trim();
    } catch {
      return "";
    }
  }

  async #ensureClient() {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      await this.readyPromise;
      this.#touchIdleTimer();
      return;
    }
    const bin = resolveCodexBinary(this.getConfig?.()?.codexBin);
    this.stdoutBuf = "";
    this.skillsSynced = false;
    const child = this.spawnFn(bin, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env }
    });
    this.proc = child;
    child.stdin?.on?.("error", () => {});

    const failAllInFlight = (err) => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      for (const [, ctx] of this.activeTurns) {
        ctx?.onError?.(err);
      }
      this.activeTurns.clear();
      if (this.proc === child) {
        this.proc = null;
        this.readyPromise = null;
        this.skillsSynced = false;
      }
    };

    child.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk.toString("utf8");
      if (this.stdoutBuf.length > MAX_CODEX_STDOUT_LINE_CHARS && !this.stdoutBuf.includes("\n")) {
        this.log("codex app-server stdout line exceeded cap -> dropping oversized buffer", { len: this.stdoutBuf.length });
        this.stdoutBuf = "";
        return;
      }
      let nl;
      while ((nl = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        this.#handleLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.log("codex app-server stderr", { text: text.slice(0, 300) });
    });

    child.on("error", (spawnErr) => {
      this.log("codex app-server process error", { error: String(spawnErr) });
      failAllInFlight(new Error(`Codex 应用服务进程异常：${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`));
    });

    child.on("exit", (code, sig) => {
      this.log("codex app-server exited", { code, sig });
      failAllInFlight(new Error(`Codex 应用服务已退出 (code=${code ?? "null"}, sig=${sig ?? "null"})`));
    });

    this.readyPromise = (async () => {
      const initRes = await this.#requestRaw("initialize", {
        clientInfo: { name: "dsh-omni-link-bslab", version: "0.1.1" },
        capabilities: { experimentalApi: true }
      }, 15_000);
      this.#notifyRaw("initialized", {});
      if (initRes?.userAgent && !this.cachedVersion) {
        this.cachedVersion = String(initRes.userAgent);
      }
    })();

    try {
      await this.readyPromise;
      this.#touchIdleTimer();
    } catch (err) {
      await this.dispose();
      throw err;
    }
  }

  #touchIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const ms = this.getConfig?.()?.idleTimeoutMs || 15 * 60_000;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns.size === 0 && this.pending.size === 0) {
        this.log("codex app-server idle timeout -> recycling child cleanly");
        void this.dispose();
      } else {
        this.#touchIdleTimer();
      }
    }, ms);
    this.idleTimer.unref?.();
  }

  #notifyRaw(method, params) {
    if (!this.proc?.stdin?.writable) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {}
  }

  #respondRaw(id, result, error = null) {
    if (!this.proc?.stdin?.writable) return;
    const payload = error
      ? { jsonrpc: "2.0", id, error }
      : { jsonrpc: "2.0", id, result };
    try {
      this.proc.stdin.write(JSON.stringify(payload) + "\n");
    } catch {}
  }

  #requestRaw(method, params, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin?.writable) {
        reject(new Error("Codex 应用服务通道未就绪"));
        return;
      }
      const id = this.seq++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex 请求超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs = 20_000) {
    await this.#ensureClient();
    return this.#requestRaw(method, params, timeoutMs);
  }

  #handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // 1. 响应本地发起的 JSON-RPC 请求
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // 2. 服务端发起的双向请求（审批 / 用户提问 / 动态工具）
    if (msg.id !== undefined && typeof msg.method === "string") {
      void this.#handleServerRequest(msg.id, msg.method, msg.params || {});
      return;
    }

    // 3. 服务端单向流式通知
    if (typeof msg.method === "string") {
      this.#handleNotification(msg.method, msg.params || {});
    }
  }

  async #handleServerRequest(reqId, method, params) {
    // 同时兼容 v2 threadId 与 v1 conversationId（execCommandApproval / applyPatchApproval）
    const threadId = String(params.threadId || params.conversationId || "");
    // 严格会话隔离：优先精确匹配 threadId；仅当全局唯一活跃回合且未提供 threadId 时才允许回落，杜绝多并发回合工作区审批/工具串台与孤儿工具调用绕过防套娃深度
    const turnCtx = threadId
      ? (this.activeTurns.get(threadId) || null)
      : (this.activeTurns.size === 1 ? Array.from(this.activeTurns.values())[0] : null);
    if (!turnCtx && (/approval|requestUserInput/i.test(method) || method === "item/tool/call")) {
      this.log("codex server request rejected due to ambiguous or ended turn context", { method, threadId, activeTurns: this.activeTurns.size });
      if (method === "item/tool/call") {
        this.#respondRaw(reqId, {
          success: false,
          contentItems: [{ type: "inputText", text: "对应会话回合已结束或上下文已失效，动态工具调用已拒绝" }]
        });
      } else if (method === "item/permissions/requestApproval") {
        this.#respondRaw(reqId, { permissions: {}, scope: "turn" });
      } else if (method === "execCommandApproval" || method === "applyPatchApproval") {
        this.#respondRaw(reqId, { decision: "denied" });
      } else {
        this.#respondRaw(reqId, { decision: "decline" });
      }
      return;
    }
    const sessionId = turnCtx?.sessionId || "";
    const workspaceRoot = turnCtx?.cwd || "";
    turnCtx?.pauseIdleWatchdog?.();

    try {
      if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
        const cmd = Array.isArray(params.command)
          ? params.command.join(" ")
          : String(params.command || params.parsedCmd || "");
        const cwd = String(params.cwd || workspaceRoot || "");
        const res = await this.approvalBridge.decideAction({
          sessionId,
          driverId: this.id,
          kind: "command",
          toolName: "commandExecution",
          command: cmd,
          cwd,
          workspaceRoot,
          detail: String(params.reason || ""),
          signal: turnCtx?.signal
        });
        this.#respondRaw(reqId, { decision: res.decision });
        return;
      }

      if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
        const paths = [];
        if (params.grantRoot) paths.push(String(params.grantRoot));
        if (Array.isArray(params.changes)) {
          for (const c of params.changes) {
            if (c?.path) paths.push(String(c.path));
          }
        }
        const res = await this.approvalBridge.decideAction({
          sessionId,
          driverId: this.id,
          kind: "file_change",
          toolName: "fileChange",
          paths,
          cwd: workspaceRoot,
          workspaceRoot,
          detail: String(params.reason || ""),
          signal: turnCtx?.signal
        });
        this.#respondRaw(reqId, { decision: res.decision });
        return;
      }

      if (method === "item/permissions/requestApproval") {
        const res = await this.approvalBridge.decideAction({
          sessionId,
          driverId: this.id,
          kind: "permissions",
          toolName: "permissions",
          cwd: workspaceRoot,
          workspaceRoot,
          detail: JSON.stringify(params.permissions || params.reason || "").slice(0, 240),
          signal: turnCtx?.signal
        });
        this.#respondRaw(reqId, {
          permissions: res.decision === "decline" ? {} : (params.permissions || {}),
          scope: res.decision === "acceptForSession" ? "session" : "turn"
        });
        return;
      }

      if (method === "item/tool/requestUserInput") {
        const res = await this.approvalBridge.askUserQuestions({
          sessionId,
          questions: Array.isArray(params.questions) ? params.questions : [],
          signal: turnCtx?.signal
        });
        this.#respondRaw(reqId, res);
        return;
      }

      if (method === "item/tool/call") {
        if (typeof this.dynamicToolsProvider?.execute === "function") {
          const toolName = String(params.tool || params.name || "");
          const toolArgs = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
          const res = await this.dynamicToolsProvider.execute(toolName, toolArgs, {
            sessionId,
            cwd: workspaceRoot,
            callerDriver: this.id,
            crossBrainDepth: turnCtx?.crossBrainDepth || 0,
            crossBrainChain: turnCtx?.crossBrainChain || [],
            signal: turnCtx?.signal
          });
          this.#respondRaw(reqId, {
            success: res?.ok !== false,
            contentItems: [{ type: "inputText", text: String(res?.text ?? "") }]
          });
          return;
        }
        this.#respondRaw(reqId, {
          success: false,
          contentItems: [{ type: "inputText", text: "宿主动动态工具桥未就绪" }]
        });
        return;
      }

      this.#respondRaw(reqId, null, { code: -32601, message: `Unsupported server request: ${method}` });
    } catch (err) {
      this.#respondRaw(reqId, null, { code: -32000, message: err instanceof Error ? err.message : String(err) });
    } finally {
      turnCtx?.resumeIdleWatchdog?.();
    }
  }

  #handleNotification(method, params) {
    if (method === "account/rateLimits/updated") {
      const parsed = parseCodexRateLimits(params);
      if (parsed && this.quotaStore) {
        this.quotaStore.setPool("codex", parsed);
      }
      return;
    }

    const threadId = String(params.threadId || "");
    const turnCtx = this.activeTurns.get(threadId) || null;
    if (!turnCtx) return;
    turnCtx.touchIdleWatchdog?.();

    if (method === "item/agentMessage/delta") {
      if (typeof params.delta === "string" && params.delta) {
        turnCtx.sawAgentDelta = true;
        turnCtx.recording.push({ kind: "text-delta", text: params.delta });
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      if (typeof params.delta === "string" && params.delta) {
        turnCtx.recording.push({ kind: "reasoning-delta", text: params.delta });
      }
      return;
    }

    if (method === "item/reasoning/summaryPartAdded") {
      turnCtx.recording.push({ kind: "reasoning-delta", text: "\n" });
      return;
    }

    if (method === "item/completed" && params.item && typeof params.item === "object") {
      const item = params.item;
      if (item.type === "agentMessage") {
        if (!turnCtx.sawAgentDelta && typeof item.text === "string" && item.text) {
          turnCtx.recording.push({ kind: "text-delta", text: item.text });
        }
        return;
      }
      if (item.type === "commandExecution") {
        turnCtx.recording.push({
          kind: "tool-step",
          tool: "commandExecution",
          args: { command: item.command || "", cwd: item.cwd || turnCtx.cwd || "", exitCode: item.exitCode },
          output: String(item.aggregatedOutput || (item.exitCode === 0 ? "命令执行完成" : `退出码: ${item.exitCode}`)),
          isError: typeof item.exitCode === "number" && item.exitCode !== 0
        });
        return;
      }
      if (item.type === "fileChange") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes.map((c) => c?.path).filter(Boolean);
        const diffText = changes.map((c) => (c?.diff ? `--- ${c.path}\n${c.diff}` : `${c?.kind || "edit"}: ${c?.path}`)).join("\n\n");
        turnCtx.recording.push({
          kind: "tool-step",
          tool: "fileChange",
          args: { paths, changes },
          output: diffText || `已更新 ${paths.length} 个文件`,
          isError: item.status === "failed"
        });
        return;
      }
      if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
        const name = item.server ? `${item.server}/${item.tool}` : String(item.tool || "mcpToolCall");
        const out = item.error
          ? String(item.error.message || JSON.stringify(item.error))
          : typeof item.result === "string"
            ? item.result
            : JSON.stringify(item.result ?? item.contentItems ?? "ok");
        turnCtx.recording.push({
          kind: "tool-step",
          tool: name,
          args: item.arguments || {},
          output: out.slice(0, 4000),
          isError: Boolean(item.error) || item.success === false
        });
        return;
      }
      if (item.type === "webSearch") {
        turnCtx.recording.push({
          kind: "tool-step",
          tool: "webSearch",
          args: { query: item.query || "" },
          output: String(item.query || "已完成联网检索"),
          isError: false
        });
        return;
      }
      if (item.type === "imageGeneration" && item.savedPath) {
        turnCtx.recording.push({
          kind: "text-delta",
          text: `\n\n![Codex 生成图片](file://${item.savedPath})\n`
        });
      }
      return;
    }

    if (method === "thread/tokenUsage/updated" && params.tokenUsage?.last) {
      const last = params.tokenUsage.last;
      const totalIn = Number(last.inputTokens || 0);
      const cached = Number(last.cachedInputTokens || 0);
      turnCtx.usage = {
        inputTokens: Math.max(0, totalIn - cached),
        outputTokens: Number(last.outputTokens || 0),
        totalTokens: Number(last.totalTokens || 0) || undefined,
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(Number(last.cacheWriteInputTokens || 0) > 0 ? { cacheWriteTokens: Number(last.cacheWriteInputTokens) } : {}),
        ...(Number(last.reasoningOutputTokens || 0) > 0 ? { reasoningTokens: Number(last.reasoningOutputTokens) } : {})
      };
      return;
    }

    if (method === "turn/completed") {
      const status = String(params.turn?.status || "completed");
      if (status === "failed") {
        const errMsg = String(params.turn?.error?.message || "Codex 回合执行失败");
        turnCtx.onError(new Error(errMsg));
      } else if (status === "interrupted") {
        turnCtx.onComplete({ aborted: true });
      } else {
        turnCtx.onComplete({ aborted: false });
      }
      return;
    }

    if (method === "error") {
      const msg = String(params.error?.message || params.message || "Codex 运行异常");
      const willRetry = Boolean(params.willRetry);
      if (!willRetry) {
        turnCtx.onError(new Error(msg));
      }
    }
  }

  /**
   * 活体探测：核验 CLI 安装、官方登录状态、实时模型目录与真实周余量。
   * 未安装或未登录时诚实返回 offline，母舰自动静默隐身。
   */
  async probe() {
    if (!this.isEnabled()) {
      return { installed: false, loggedIn: false, ok: false, reason: "配置中已禁用 Codex 驱动" };
    }
    const bin = resolveCodexBinary(this.getConfig?.()?.codexBin);
    const version = await this.#detectVersion(bin);
    if (!version) {
      this.quotaStore?.removePool("codex");
      return { installed: false, loggedIn: false, ok: false, reason: "未检测到 codex CLI，已自动隐身" };
    }
    this.cachedVersion = version;

    try {
      const auth = await this.request("getAuthStatus", { includeToken: false, refreshToken: false }, 10_000).catch(() => null);
      const authMode = String(auth?.authMethod || auth?.authMode || "").toLowerCase();
      const loggedIn = auth ? (authMode !== "" && authMode !== "none") || Boolean(auth?.requiresOpenaiAuth === false) : true;
      if (!loggedIn) {
        this.quotaStore?.removePool("codex");
        return { installed: true, loggedIn: false, version, ok: false, reason: "Codex 未登录（运行 codex login 即可接入）" };
      }

      const [modelsRes, ratesRes, featRes, collabRes] = await Promise.all([
        this.request("model/list", { includeHidden: false }, 12_000),
        this.request("account/rateLimits/read", {}, 12_000).catch(() => null),
        this.request("experimentalFeature/list", {}, 10_000).catch(() => null),
        this.request("collaborationMode/list", {}, 10_000).catch(() => null)
      ]);
      const models = normalizeCodexModels(modelsRes?.data || modelsRes?.models || modelsRes || [], {
        showLegacyModels: Boolean(this.getConfig?.()?.showLegacyModels)
      });
      this.cachedModels = models;
      this.cachedFeatures = Array.isArray(featRes?.data)
        ? featRes.data.filter((f) => f && f.stage !== "removed")
        : [];
      this.cachedCollabModes = Array.isArray(collabRes?.data) ? collabRes.data : [];

      const quota = parseCodexRateLimits(ratesRes);
      if (quota && this.quotaStore) {
        this.quotaStore.setPool("codex", quota);
      }

      return {
        installed: true,
        loggedIn: true,
        ok: models.length > 0,
        version,
        models,
        quota,
        features: this.cachedFeatures,
        collaborationModes: this.cachedCollabModes,
        reason: models.length > 0 ? "在线就绪" : "模型目录为空"
      };
    } catch (err) {
      return {
        installed: true,
        loggedIn: false,
        version,
        ok: false,
        reason: `Codex 协议握手失败：${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  async refreshQuota() {
    try {
      const ratesRes = await this.request("account/rateLimits/read", {}, 12_000);
      const quota = parseCodexRateLimits(ratesRes);
      if (quota && this.quotaStore) {
        this.quotaStore.setPool("codex", quota);
      }
      return quota;
    } catch {
      return null;
    }
  }

  async listThreads(limit = 15) {
    const res = await this.request("thread/list", { limit }, 12_000);
    const rows = res?.data || res?.threads || [];
    return rows.map((t) => ({
      id: String(t.id || ""),
      cwd: String(t.cwd || ""),
      preview: String(t.preview || t.name || "(无标题)").replace(/\s+/g, " ").slice(0, 72),
      updatedAt: t.updatedAt ? new Date(Number(t.updatedAt) > 1e12 ? Number(t.updatedAt) : Number(t.updatedAt) * 1000).toISOString() : ""
    }));
  }

  async compactThread(threadId) {
    if (!threadId) throw new Error("当前会话尚未绑定 Codex 线程");
    await this.request("thread/compact/start", { threadId }, 20_000);
  }

  /**
   * 仅在显式指定 extraRoots 时通过官方 `skills/extraRoots/set` 挂载额外技能目录。
   */
  async syncSharedSkillRoots(extraRoots) {
    const roots = Array.isArray(extraRoots)
      ? extraRoots.filter((r) => typeof r === "string" && r.trim() && fs.existsSync(r.trim()))
      : [];
    if (roots.length === 0 || this.skillsSynced) return false;
    await this.request("skills/extraRoots/set", { extraRoots: roots }, 10_000);
    this.skillsSynced = true;
    this.log("codex synced shared skill roots", { roots });
    return true;
  }

  /**
   * Codex 6.3 原生持续目标守护（无限自调优模式：`thread/goal/set|get|clear`）
   */
  async setGoal({ threadId, cwd, objective, tokenBudget = null, status = "active" }) {
    let tid = threadId;
    if (!tid) {
      const started = await this.request("thread/start", {
        cwd: cwd || process.cwd(),
        model: this.cachedModels.find((m) => m.isDefault)?.id || "gpt-6.3-astra",
        approvalPolicy: "on-request",
        sandbox: "workspace-write"
      }, 15_000);
      tid = String(started?.thread?.id || started?.threadId || "");
    }
    const res = await this.request("thread/goal/set", {
      threadId: tid,
      objective: String(objective || "").trim(),
      status,
      ...(Number.isFinite(Number(tokenBudget)) && Number(tokenBudget) > 0 ? { tokenBudget: Math.floor(Number(tokenBudget)) } : {})
    }, 15_000);
    return { threadId: tid, result: res };
  }

  async getGoal(threadId) {
    if (!threadId) return null;
    return this.request("thread/goal/get", { threadId }, 10_000);
  }

  async clearGoal(threadId) {
    if (!threadId) return null;
    return this.request("thread/goal/clear", { threadId }, 10_000);
  }

  async listExperimentalFeatures() {
    const res = await this.request("experimentalFeature/list", {}, 10_000);
    this.cachedFeatures = Array.isArray(res?.data) ? res.data.filter((f) => f && f.stage !== "removed") : [];
    return this.cachedFeatures;
  }

  async setExperimentalFeature(featureName, enabled) {
    const res = await this.request("experimentalFeature/enablement/set", {
      enablement: { [String(featureName)]: Boolean(enabled) }
    }, 10_000);
    await this.listExperimentalFeatures().catch(() => {});
    return res;
  }

  async queueFollowUp(threadId, text) {
    if (!threadId) throw new Error("当前会话尚未绑定 Codex 线程");
    return this.request("thread/queue/add", {
      threadId,
      input: [{ type: "text", text: String(text || ""), text_elements: [] }]
    }, 10_000);
  }

  async startReview({ threadId, cwd, prompt }) {
    let tid = threadId;
    if (!tid) {
      const started = await this.request("thread/start", { cwd: cwd || process.cwd(), approvalPolicy: "on-request" }, 15_000);
      tid = started?.thread?.id || started?.threadId;
    }
    return this.request("review/start", {
      threadId: tid,
      target: prompt ? { type: "custom", instructions: prompt } : { type: "uncommittedChanges" },
      delivery: "inline"
    }, 20_000);
  }

  /**
   * 发起一次完整的 Codex 流式回合，事件实时写入 RunRecording。
   */
  async runTurn({
    recording,
    sessionId,
    existingThreadId = "",
    model,
    effort,
    prompt,
    developerInstructions = "",
    stagedImages = [],
    stagedAudio = [],
    cwd,
    crossBrainDepth = 0,
    crossBrainChain = [],
    signal
  }) {
    if (Array.isArray(stagedAudio) && stagedAudio.length > 0) {
      const targetModel = model
        ? this.cachedModels.find((m) => m.id === model)
        : (this.cachedModels.find((m) => m.isDefault) || this.cachedModels[0]);
      const audioOk = Boolean(
        targetModel &&
        (targetModel.supportsAudio || (Array.isArray(targetModel.inputModalities) && targetModel.inputModalities.includes("audio")))
      );
      if (!audioOk) {
        const err = new Error(`当前模型（${model || "默认模型"}）未声明支持原声输入（audio），已拒绝发送音频，不会降级为文件路径。`);
        err.code = "AUDIO_NOT_SUPPORTED";
        recording.finish({ error: err });
        return { threadId: existingThreadId || "", ok: false, aborted: false, error: err, usage: null };
      }
    }
    await this.#ensureClient();
    const effectiveCwd = cwd || this.getConfig?.()?.defaultWorkspaceRoot || process.cwd();
    const serviceTier = this.getServiceTier() || null;

    let threadId = existingThreadId;
    if (threadId) {
      try {
        try {
          await this.request("thread/resume", {
            threadId,
            cwd: effectiveCwd,
            ...(model ? { model } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            ...(developerInstructions ? { developerInstructions } : {})
          }, 15_000);
        } catch (resumeWithDevErr) {
          if (!developerInstructions) throw resumeWithDevErr;
          // 兼容不支持 resume 传入 developerInstructions 的旧版协议，优雅降级重试
          await this.request("thread/resume", {
            threadId,
            cwd: effectiveCwd,
            ...(model ? { model } : {}),
            ...(serviceTier ? { serviceTier } : {})
          }, 15_000);
        }
      } catch (err) {
        this.log("codex thread/resume failed -> creating fresh thread", { threadId, error: String(err) });
        threadId = "";
      }
    }

    if (!threadId) {
      const dynamicTools = typeof this.dynamicToolsProvider?.getSpecs === "function"
        ? this.dynamicToolsProvider.getSpecs(this.id, { crossBrainDepth })
        : [];
      const started = await this.request("thread/start", {
        cwd: effectiveCwd,
        ...(model ? { model } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(dynamicTools.length > 0 ? { dynamicTools } : {})
      }, 15_000);
      threadId = String(started?.thread?.id || started?.threadId || "");
      if (!threadId) throw new Error("Codex 创建会话线程失败（未返回 threadId）");
    }

    recording.externalThreadId = threadId;
    const input = [];
    if (prompt) {
      input.push({ type: "text", text: prompt, text_elements: [] });
    }
    for (const imgPath of stagedImages) {
      input.push({ type: "localImage", path: imgPath });
    }
    for (const audioPath of stagedAudio) {
      input.push({ type: "localAudio", path: audioPath });
    }
    if (input.length === 0) {
      input.push({ type: "text", text: "请继续。", text_elements: [] });
    }

    let currentTurnId = "";
    let settled = false;

    const prevSameThread = this.activeTurns.get(threadId);
    if (prevSameThread) {
      if (prevSameThread.currentTurnId) {
        void this.request("turn/interrupt", { threadId, turnId: prevSameThread.currentTurnId }, 5000).catch(() => {});
      }
      prevSameThread.onError(new Error("同一 Codex 线程被新回合接管，旧回合已安全中止"));
    }

    let turnCtxRef = null;
    const donePromise = new Promise((resolve) => {
      let turnIdleTimer = null;
      let pausedRequests = 0;

      const clearTurnIdleTimer = () => {
        if (turnIdleTimer) {
          clearTimeout(turnIdleTimer);
          turnIdleTimer = null;
        }
      };

      const armTurnIdleTimer = () => {
        clearTurnIdleTimer();
        if (settled || pausedRequests > 0) return;
        turnIdleTimer = setTimeout(() => {
          if (settled || pausedRequests > 0) return;
          this.log("codex turn idle timeout -> interrupting stuck turn", { sessionId, threadId, timeoutMs: this.turnIdleTimeoutMs });
          if (currentTurnId) {
            void this.request("turn/interrupt", { threadId, turnId: currentTurnId }, 5000).catch(() => {});
          }
          turnCtx.onError(new Error(`Codex 流式回合空闲超时（超过 ${Math.round(this.turnIdleTimeoutMs / 1000)} 秒无新事件）`));
        }, this.turnIdleTimeoutMs);
      };

      const cleanupTurn = () => {
        clearTurnIdleTimer();
        if (this.activeTurns.get(threadId) === turnCtx) {
          this.activeTurns.delete(threadId);
        }
        if (signal) {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {}
        }
      };

      const turnCtx = {
        threadId,
        currentTurnId: "",
        sessionId,
        cwd: effectiveCwd,
        recording,
        crossBrainDepth: Number(crossBrainDepth) || 0,
        crossBrainChain: Array.isArray(crossBrainChain) ? [...crossBrainChain] : [],
        signal,
        sawAgentDelta: false,
        usage: null,
        touchIdleWatchdog: () => armTurnIdleTimer(),
        pauseIdleWatchdog: () => {
          pausedRequests += 1;
          clearTurnIdleTimer();
        },
        resumeIdleWatchdog: () => {
          pausedRequests = Math.max(0, pausedRequests - 1);
          if (!settled && pausedRequests === 0) armTurnIdleTimer();
        },
        onComplete: ({ aborted }) => {
          if (settled) return;
          settled = true;
          cleanupTurn();
          recording.finish({ usage: turnCtx.usage, aborted });
          this.#touchIdleTimer();
          resolve({ threadId, ok: !aborted, aborted, usage: turnCtx.usage });
        },
        onError: (err) => {
          if (settled) return;
          settled = true;
          cleanupTurn();
          recording.finish({ usage: turnCtx.usage, error: err });
          this.#touchIdleTimer();
          resolve({ threadId, ok: false, aborted: false, error: err, usage: turnCtx.usage });
        }
      };
      turnCtxRef = turnCtx;
      this.activeTurns.set(threadId, turnCtx);

      const onAbort = () => {
        if (settled) return;
        if (currentTurnId) {
          void this.request("turn/interrupt", { threadId, turnId: currentTurnId }, 5000).catch(() => {});
        }
        turnCtx.onComplete({ aborted: true });
      };
      recording.setCancel(onAbort);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      armTurnIdleTimer();
    });

    try {
      const turnRes = await this.request("turn/start", {
        threadId,
        input,
        cwd: effectiveCwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        approvalPolicy: "on-request"
      }, 20_000);
      currentTurnId = String(turnRes?.turn?.id || turnRes?.turnId || "");
      if (turnCtxRef) turnCtxRef.currentTurnId = currentTurnId;
      // 极速取消竞态兜底：若在等待 turn/start 返回期间回合已被中止，拿到 turnId 后立即补发 turn/interrupt，防止服务端继续空跑烧额
      if (currentTurnId && (settled || signal?.aborted || recording.aborted)) {
        void this.request("turn/interrupt", { threadId, turnId: currentTurnId }, 5000).catch(() => {});
      }
    } catch (err) {
      const ctx = this.activeTurns.get(threadId);
      if (ctx) ctx.onError(err);
      else recording.finish({ error: err });
    }

    return donePromise;
  }

  async dispose() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const p = this.proc;
    this.proc = null;
    this.readyPromise = null;
    this.skillsSynced = false;
    if (p && !p.killed) {
      try {
        p.stdin?.end();
      } catch {}
      try {
        p.kill("SIGTERM");
      } catch {}
      const killer = setTimeout(() => {
        try {
          if (!p.killed && p.exitCode === null) p.kill("SIGKILL");
        } catch {}
      }, 2000);
      killer.unref?.();
    }
  }
}
