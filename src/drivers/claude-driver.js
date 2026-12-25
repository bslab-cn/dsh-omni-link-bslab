import { execFile as execFileCb, spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);

const EFFORT_DISPLAY = {
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "超高 (xhigh)",
  max: "极高 (max)"
};

export function resolveClaudeBinary(configured = "") {
  const candidates = [
    configured,
    process.env.DSH_OMNI_CLAUDE_BIN || "",
    path.join(os.homedir(), ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude"
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return "claude";
}

function parseClaudeModelTierAndVersion(id = "") {
  const s = String(id || "").trim().toLowerCase();
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?(?:[.-](\d+))?/.exec(s);
  if (!m) return null;
  const tier = m[1];
  const ver = [Number(m[2]) || 0, Number(m[3]) || 0, Number(m[4]) || 0];
  return { tier, ver };
}

function compareVersionTuples(a = [], b = []) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const CLAUDE_TIER_ORDER = { opus: 0, sonnet: 1, haiku: 2, fable: 3 };

/**
 * 动态语义版本分族置顶：每系列默认只保留最新一代并按 Opus -> Sonnet -> Haiku 排序，
 * 避免历史旧代刷屏模型列表；上游出新代时自动无硬编码登顶。
 */
export function pruneAndRankClaudeModels(models = [], { showLegacyModels = false } = {}) {
  const list = Array.isArray(models) ? [...models] : [];
  if (list.length <= 1) return list;

  const sortEntries = (entries) =>
    entries.sort((a, b) => {
      const tierDiff = (CLAUDE_TIER_ORDER[a.info.tier] ?? 9) - (CLAUDE_TIER_ORDER[b.info.tier] ?? 9);
      if (tierDiff !== 0) return tierDiff;
      const verDiff = compareVersionTuples(b.info.ver, a.info.ver);
      if (verDiff !== 0) return verDiff;
      return String(a.model?.id || "").length - String(b.model?.id || "").length;
    });

  if (showLegacyModels) {
    const parsed = [];
    const others = [];
    for (const m of list) {
      const info = parseClaudeModelTierAndVersion(m?.id);
      if (info) parsed.push({ model: m, info });
      else others.push(m);
    }
    return [...sortEntries(parsed).map((x) => x.model), ...others];
  }

  if (list.length <= 2) return list;

  const bestByTier = new Map();
  const others = [];
  for (const m of list) {
    const info = parseClaudeModelTierAndVersion(m?.id);
    if (!info) {
      others.push(m);
      continue;
    }
    const prev = bestByTier.get(info.tier);
    const cmp = prev ? compareVersionTuples(info.ver, prev.info.ver) : 1;
    const preferShorter = cmp === 0 && String(m?.id || "").length < String(prev?.model?.id || "").length;
    if (!prev || cmp > 0 || preferShorter) {
      bestByTier.set(info.tier, { model: m, info });
    }
  }
  const ranked = sortEntries(Array.from(bestByTier.values())).map((x) => x.model);
  return [...ranked, ...others];
}

/**
 * 读取本机 Claude Code 缓存的最新模型目录（~/.claude/cache/model-catalog/*-cc.json）。
 * 零硬编码版本号，自动跟随官方最新模型与完整五档思考强度。
 */
export function readLocalClaudeModelCatalog(cacheDir = path.join(os.homedir(), ".claude", "cache", "model-catalog"), opts = {}) {
  const configuredDefaultEffort = ["low", "medium", "high", "xhigh", "max"].includes(String(opts?.defaultEffort || "").trim().toLowerCase())
    ? String(opts.defaultEffort).trim().toLowerCase()
    : "medium";
  try {
    if (!fs.existsSync(cacheDir)) return [];
    const files = fs
      .readdirSync(cacheDir)
      .filter((f) => f.endsWith("-cc.json") && !f.includes("failed"))
      .map((f) => ({ file: path.join(cacheDir, f), mtime: fs.statSync(path.join(cacheDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);

    for (const item of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(item.file, "utf8"));
        const list = raw?.catalog?.config?.models;
        if (!Array.isArray(list) || list.length === 0) continue;
        const models = [];
        const seen = new Set();
        for (const m of list) {
          const id = String(m?.id || "").trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const levels = Array.isArray(m?.runtime?.effort_levels)
            ? m.runtime.effort_levels
            : Array.isArray(m?.thinking?.effort_options)
              ? m.thinking.effort_options.map((x) => x?.id).filter(Boolean)
              : ["low", "medium", "high", "xhigh", "max"];
          const efforts = levels.map((eid) => ({
            id: String(eid),
            name: EFFORT_DISPLAY[String(eid)] || String(eid)
          }));
          models.push({
            provider: "claude-code",
            id,
            name: `Claude ${m.name || id} (独立订阅)`,
            description: String(m.description || "独立 Claude Code 订阅通道"),
            inputModalities: m?.capabilities?.mm_images !== false ? ["text", "image"] : ["text"],
            defaultEffort: configuredDefaultEffort,
            efforts,
            contextWindow: Number(m?.runtime?.max_input_tokens) || 1_000_000
          });
        }
        if (models.length > 0) return pruneAndRankClaudeModels(models, opts);
      } catch {}
    }
  } catch {}

  return [
    {
      provider: "claude-code",
      id: "opus",
      name: "Claude Opus (独立订阅 · 自动追新)",
      description: "自动追踪独立 Claude 账号最新 Opus 模型",
      inputModalities: ["text", "image"],
      defaultEffort: configuredDefaultEffort,
      efforts: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, name: EFFORT_DISPLAY[id] })),
      contextWindow: 1_000_000
    },
    {
      provider: "claude-code",
      id: "sonnet",
      name: "Claude Sonnet (独立订阅 · 自动追新)",
      description: "自动追踪独立 Claude 账号最新 Sonnet 模型",
      inputModalities: ["text", "image"],
      defaultEffort: configuredDefaultEffort,
      efforts: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, name: EFFORT_DISPLAY[id] })),
      contextWindow: 1_000_000
    }
  ];
}

/**
 * 独立 Claude Code 官方双向 `stream-json` 驱动卡：
 * - 100% 走官方 `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompts host`；
 * - 复用本机第一方 Claude.ai Pro/Max 登录态，绝不触碰凭据；
 * - 权限回调（`control_request`）交由母舰 ApprovalBridge 统一裁决；
 * - 实时监听 `rate_limit_event` 与真实账本更新 QuotaStore，绝不伪造百分比。
 */
const DEFAULT_CLAUDE_IDLE_TIMEOUT_MS = 8 * 60_000;

function terminateProcessGracefully(proc, killDelayMs = 2500, { force = false } = {}) {
  if (!proc || proc.killed) return;
  try {
    proc.stdin?.end?.();
  } catch {}
  if (force) {
    try {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    } catch {}
    return;
  }
  try {
    proc.kill("SIGTERM");
  } catch {}
  const killer = setTimeout(() => {
    try {
      if (!proc.killed && proc.exitCode === null) proc.kill("SIGKILL");
    } catch {}
  }, killDelayMs);
  killer.unref?.();
}

export function resolveClaudeAutoCompactPct({ configuredPct = 0, contextWindow = 1_000_000 } = {}) {
  const n = Number(configuredPct);
  if (Number.isFinite(n) && n >= 10 && n <= 95) return Math.round(n);
  // 1M 大窗口默认 20%（约 200k）即自动压缩，守住长上下文高倍消耗拐点；常规 200k 窗口默认 65%（约 130k）
  return Number(contextWindow) >= 500_000 ? 20 : 65;
}

const MAX_THREAD_HEADER_BYTES = 16 * 1024;
const MAX_PREVIEW_CHARS = 60;
const MAX_CWD_RESOLVE_STEPS = 512;

/**
 * 将 Claude 项目编码目录名（如 -Users-foo-dsh-muscle-go）按真实文件系统反解回原始路径。
 * 优先匹配磁盘上真实存在的带连字符目录名；无法完整匹配时兜底简单替换。
 */
export function resolveEncodedProjectCwd(encodedProj = "", { existsSync = fs.existsSync } = {}) {
  const raw = String(encodedProj || "").trim();
  if (!raw) return "";
  if (!raw.startsWith("-")) return raw.replace(/-/g, "/");
  const parts = raw.replace(/^-/, "").split("-");
  if (parts.length === 0) return "/";

  let steps = 0;
  const failed = new Set();

  const walk = (base, idx) => {
    if (idx === parts.length) return base;
    const key = `${base}\0${idx}`;
    if (failed.has(key) || steps >= MAX_CWD_RESOLVE_STEPS) return null;

    // 优先尝试最长的连字符拼接目录名，避免把 dsh-muscle-go 误拆成 dsh/muscle/go
    for (let end = parts.length; end > idx; end -= 1) {
      if (steps >= MAX_CWD_RESOLVE_STEPS) return null;
      const name = parts.slice(idx, end).join("-");
      if (!name) continue;
      steps += 1;
      const candidate = path.join(base, name);
      try {
        if (existsSync(candidate)) {
          const hit = walk(candidate, end);
          if (hit) return hit;
        }
      } catch {}
    }

    // 兼容隐藏目录被编码为 "--name"（如 /.dsh -> --dsh）
    if (parts[idx] === "" && idx + 1 < parts.length) {
      for (let end = parts.length; end > idx + 1; end -= 1) {
        if (steps >= MAX_CWD_RESOLVE_STEPS) return null;
        const hiddenName = `.${parts.slice(idx + 1, end).join("-")}`;
        if (hiddenName === ".") continue;
        steps += 1;
        const candidate = path.join(base, hiddenName);
        try {
          if (existsSync(candidate)) {
            const hit = walk(candidate, end);
            if (hit) return hit;
          }
        } catch {}
      }
    }

    failed.add(key);
    return null;
  };

  return walk("/", 0) || raw.replace(/^-/, "/").replace(/-/g, "/");
}

function cleanUserPreviewText(rawText = "") {
  let s = String(rawText || "");
  if (!s) return "";
  s = s.replace(
    /<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args|environment_context|user_instructions|available_skills|ide_opened_file|ide_selection|user_information|SYSTEM_MESSAGE)\b[^>]*>[\s\S]*?<\/\1>/gi,
    " "
  );
  s = s.replace(
    /<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|environment_context|user_instructions|available_skills|user_information|SYSTEM_MESSAGE)\b[^>]*>[\s\S]*$/gi,
    " "
  );
  s = s.replace(/<\/?[A-Za-z_][A-Za-z0-9:_-]*(?:\s+[^>]*)?>/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";
  const chars = Array.from(s);
  return chars.length > MAX_PREVIEW_CHARS
    ? `${chars.slice(0, MAX_PREVIEW_CHARS - 1).join("").trimEnd()}…`
    : s;
}

function extractUserTextFromEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.isMeta === true || entry.isCompactSummary === true) return "";
  const role = entry.message?.role || entry.type;
  if (role !== "user") return "";
  const content = entry.message?.content;
  if (typeof content === "string") return cleanUserPreviewText(content);
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return cleanUserPreviewText(parts.join(" "));
  }
  return "";
}

/**
 * 轻量定长读取会话 JSONL 头部（默认最多 16KB），提取真实 cwd 与首条用户消息摘要。
 */
export function readClaudeThreadHeader(filePath, maxBytes = MAX_THREAD_HEADER_BYTES) {
  let fd;
  let bytesRead = 0;
  const buf = Buffer.allocUnsafe(maxBytes);
  try {
    fd = fs.openSync(filePath, "r");
    bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
  } catch {
    return { cwd: "", preview: "" };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  if (bytesRead <= 0) return { cwd: "", preview: "" };

  const slice = buf.subarray(0, bytesRead);
  const raw = slice.toString("utf8");
  const lines = raw.split(/\r?\n/);
  if (bytesRead === maxBytes && slice[bytesRead - 1] !== 0x0a) {
    lines.pop();
  }

  let cwd = "";
  let preview = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!cwd && typeof entry?.cwd === "string" && entry.cwd.trim()) {
      cwd = entry.cwd.trim();
    }
    if (!preview) {
      const candidate = extractUserTextFromEntry(entry);
      if (candidate) preview = candidate;
    }
    if (cwd && preview) break;
  }

  if (!cwd) {
    const m = /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw);
    if (m) {
      try {
        const parsed = JSON.parse(`"${m[1]}"`);
        if (typeof parsed === "string" && parsed.trim()) cwd = parsed.trim();
      } catch {}
    }
  }

  return { cwd, preview };
}

/**
 * 归一化 Claude 配额快照的跨周期过期状态：
 * 周重置点已过且快照早于该重置点，或 5h 与周窗口均已过期时，标记 stale: true 与待刷新说明。
 */
export function normalizeClaudeQuotaStaleness(quota, now = Date.now()) {
  if (!quota || typeof quota !== "object") return quota;
  const updatedMs = quota.updatedAt ? Date.parse(quota.updatedAt) : NaN;
  const fiveHourResetMs = quota.fiveHourResetAt ? Date.parse(quota.fiveHourResetAt) : NaN;
  const weeklyResetMs = quota.weeklyResetAt ? Date.parse(quota.weeklyResetAt) : NaN;
  const fiveHourExpired = Number.isFinite(fiveHourResetMs) && fiveHourResetMs <= now;
  const weeklyExpired = Number.isFinite(weeklyResetMs) && weeklyResetMs <= now;
  const weeklyCrossedCycle = weeklyExpired && (!Number.isFinite(updatedMs) || updatedMs < weeklyResetMs);
  const fiveHourCrossedCycle = fiveHourExpired && (!Number.isFinite(updatedMs) || updatedMs < fiveHourResetMs);
  const bothWindowsExpired = fiveHourExpired && weeklyExpired;
  if (!weeklyCrossedCycle && !bothWindowsExpired) {
    return quota;
  }
  const prevNote = typeof quota.note === "string" ? quota.note.trim() : "";
  const expiredTag = "重置周期已过待刷新";
  const note = prevNote
    ? (prevNote.includes("待刷新") ? prevNote : `${prevNote} · ${expiredTag}`)
    : expiredTag;
  return {
    ...quota,
    stale: true,
    ...(weeklyCrossedCycle ? { weeklyExpired: true } : {}),
    ...(fiveHourCrossedCycle ? { fiveHourExpired: true } : {}),
    note
  };
}

export class ClaudeDriver {
  constructor({ getConfig, quotaStore, approvalBridge, turnIdleTimeoutMs = DEFAULT_CLAUDE_IDLE_TIMEOUT_MS, log = () => {}, spawnFn = defaultSpawn, execFileFn = execFileAsync, catalogDir, readLocalQuotaFn = null }) {
    this.id = "claude-code";
    this.displayName = "Claude Code (独立订阅)";
    this.family = "anthropic";
    this.getConfig = getConfig;
    this.quotaStore = quotaStore;
    this.approvalBridge = approvalBridge;
    this.turnIdleTimeoutMs = Math.max(100, Number(turnIdleTimeoutMs) || DEFAULT_CLAUDE_IDLE_TIMEOUT_MS);
    this.log = log;
    this.spawnFn = spawnFn;
    this.execFileFn = execFileFn;
    this.catalogDir = catalogDir;
    this.readLocalQuotaFn = readLocalQuotaFn;

    this.cachedModels = [];
    this.cachedVersion = "";
    this.subscriptionType = "";
    this.activeProcs = new Set();
  }

  isEnabled() {
    return this.getConfig?.()?.claudeEnabled !== false;
  }

  async probe() {
    if (!this.isEnabled()) {
      return { installed: false, loggedIn: false, ok: false, reason: "配置中已禁用独立 Claude 驱动" };
    }
    const bin = resolveClaudeBinary(this.getConfig?.()?.claudeBin);
    let version = "";
    try {
      const { stdout } = await this.execFileFn(bin, ["--version"], { timeout: 5000, encoding: "utf8" });
      version = String(stdout || "").trim();
    } catch {
      this.quotaStore?.removePool("claude-code");
      return { installed: false, loggedIn: false, ok: false, reason: "未检测到 claude CLI，已自动隐身" };
    }
    this.cachedVersion = version;

    try {
      const { stdout } = await this.execFileFn(bin, ["auth", "status"], { timeout: 8000, encoding: "utf8" });
      const auth = JSON.parse(String(stdout || "{}"));
      if (!auth?.loggedIn) {
        this.quotaStore?.removePool("claude-code");
        return { installed: true, loggedIn: false, version, ok: false, reason: "独立 Claude 未登录，已自动隐身" };
      }
      this.subscriptionType = String(auth.subscriptionType || "pro");
      const models = readLocalClaudeModelCatalog(this.catalogDir, {
        showLegacyModels: Boolean(this.getConfig?.()?.showLegacyModels),
        defaultEffort: this.getConfig?.()?.claudeDefaultEffort || "medium"
      });
      this.cachedModels = models;

      // 可选读取外部注入的配额快照读取器（默认无平台私有依赖）
      const rawLocalQuota = typeof this.readLocalQuotaFn === "function" ? this.readLocalQuotaFn() : null;
      const localQuota = rawLocalQuota ? normalizeClaudeQuotaStaleness(rawLocalQuota) : null;
      const prev = this.quotaStore?.read()?.pools?.["claude-code"];
      const quota = localQuota
        ? {
            ...localQuota,
            label: `Claude (独立 ${this.subscriptionType || localQuota.planType || "pro"})`,
            planType: this.subscriptionType || localQuota.planType || "pro"
          }
        : {
            key: "claude-code",
            family: "anthropic",
            provider: "claude-code",
            label: `Claude (独立 ${this.subscriptionType})`,
            available: true,
            fiveHour: typeof prev?.fiveHour === "number" ? prev.fiveHour : null,
            fiveHourResetAt: prev?.fiveHourResetAt || "",
            weekly: typeof prev?.weekly === "number" ? prev.weekly : null,
            weeklyResetAt: prev?.weeklyResetAt || "",
            planType: this.subscriptionType,
            note: prev?.rateLimited
              ? `触发限流冷却中${prev.fiveHourResetAt ? `（待重置）` : ""}`
              : `独立 ${this.subscriptionType} 订阅在线 · 实时流感知限流`,
            updatedAt: new Date().toISOString()
          };
      this.quotaStore?.setPool("claude-code", quota);

      return {
        installed: true,
        loggedIn: true,
        ok: true,
        version,
        models,
        quota,
        reason: "在线就绪"
      };
    } catch (err) {
      return {
        installed: true,
        loggedIn: false,
        version,
        ok: false,
        reason: `独立 Claude 鉴权检查失败：${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  refreshQuota(now = Date.now()) {
    if (!this.isEnabled()) return null;
    const rawLocalQuota = typeof this.readLocalQuotaFn === "function" ? this.readLocalQuotaFn(undefined, now) : null;
    const existing = this.quotaStore?.read()?.pools?.["claude-code"];
    if (!rawLocalQuota) {
      if (existing && this.quotaStore) {
        const normalizedExisting = normalizeClaudeQuotaStaleness(existing, now);
        if (normalizedExisting !== existing) {
          this.quotaStore.setPool("claude-code", normalizedExisting);
          return normalizedExisting;
        }
      }
      return null;
    }
    const localQuota = normalizeClaudeQuotaStaleness(rawLocalQuota, now);
    if (this.quotaStore) {
      const existingTs = existing?.updatedAt ? Date.parse(existing.updatedAt) : NaN;
      const incomingTs = localQuota.updatedAt ? Date.parse(localQuota.updatedAt) : NaN;
      const existingFiveHourExpired = Boolean(
        existing?.fiveHourResetAt && Date.parse(existing.fiveHourResetAt) <= now
      );
      const existingWeeklyExpired = Boolean(
        existing?.weeklyResetAt && Date.parse(existing.weeklyResetAt) <= now
      );
      const existingWindowExpired = existingFiveHourExpired || existingWeeklyExpired;
      // 防止陈旧的离线托盘缓存倒灌覆盖本进程刚收到的实时 rate_limit_event 数据；
      // 但若旧记录的 5h/周重置点已过，必须允许用新快照刷新，避免一直停留在过期旧值。
      const existingHasRealNumbers =
        existing && (typeof existing.weekly === "number" || typeof existing.fiveHour === "number" || existing.rateLimited);
      if (
        existingHasRealNumbers &&
        !existingWindowExpired &&
        Number.isFinite(existingTs) &&
        Number.isFinite(incomingTs) &&
        incomingTs < existingTs
      ) {
        return existing;
      }
      this.quotaStore.setPool("claude-code", localQuota);
    }
    return localQuota;
  }

  /**
   * 读取本机 Claude Code 近期会话（供 /omni attach 一键接管历史对话）。
   * 仅对按 mtime 降序截断后的前 limit 条文件定长读取头部 16KB，避免扫描全量长会话。
   */
  async listThreads(limit = 12, projectsDir = path.join(os.homedir(), ".claude", "projects")) {
    const maxItems = Math.max(0, Number(limit) || 0);
    if (maxItems === 0) return [];
    const candidates = [];
    try {
      if (!fs.existsSync(projectsDir)) return [];
      for (const proj of fs.readdirSync(projectsDir)) {
        const dir = path.join(projectsDir, proj);
        let st;
        try { st = fs.statSync(dir); } catch { continue; }
        if (!st.isDirectory()) continue;
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith(".jsonl")) continue;
          const full = path.join(dir, f);
          try {
            const fst = fs.statSync(full);
            candidates.push({
              full,
              id: f.replace(/\.jsonl$/, ""),
              proj,
              mtimeMs: fst.mtimeMs
            });
          } catch {}
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return candidates.slice(0, maxItems).map((item) => {
        const header = readClaudeThreadHeader(item.full);
        return {
          id: item.id,
          cwd: header.cwd || resolveEncodedProjectCwd(item.proj),
          preview: header.preview || `Claude 会话 ${item.id.slice(0, 8)}`,
          updatedAt: new Date(item.mtimeMs).toISOString()
        };
      });
    } catch {
      return [];
    }
  }

  async runTurn({
    recording,
    sessionId,
    existingThreadId = "",
    model,
    effort,
    prompt,
    developerInstructions = "",
    stagedImages = [],
    cwd,
    crossBrainDepth = 0,
    crossBrainChain = [],
    signal
  }) {
    const bin = resolveClaudeBinary(this.getConfig?.()?.claudeBin);
    const effectiveCwd = cwd || this.getConfig?.()?.defaultWorkspaceRoot || process.cwd();
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompts", "host",
      "--permission-prompt-tool", "stdio"
    ];

    if (existingThreadId) {
      args.push("--resume", existingThreadId);
    }
    if (model) {
      args.push("--model", model);
    }
    const cfg = this.getConfig?.() || {};
    const defaultEffort = ["low", "medium", "high", "xhigh", "max"].includes(String(cfg.claudeDefaultEffort || "").toLowerCase())
      ? String(cfg.claudeDefaultEffort).toLowerCase()
      : "medium";
    const resolvedEffort = effort && ["low", "medium", "high", "xhigh", "max"].includes(String(effort).toLowerCase())
      ? String(effort).toLowerCase()
      : defaultEffort;
    args.push("--effort", resolvedEffort);
    if (developerInstructions) {
      args.push("--append-system-prompt", developerInstructions);
    }
    const permMode = this.getConfig?.()?.claudePermissionMode || "acceptEdits";
    if (permMode && ["acceptEdits", "auto", "manual", "plan"].includes(permMode)) {
      args.push("--permission-mode", permMode);
    }
    const extraDirs = [];
    if (stagedImages.length > 0) {
      for (const p of stagedImages) extraDirs.push(path.dirname(p));
    }
    for (const d of Array.from(new Set(extraDirs))) {
      args.push("--add-dir", d);
    }

    const matchedModel = this.cachedModels.find((m) => m.id === model) || this.cachedModels[0] || null;
    const autoCompactPct = resolveClaudeAutoCompactPct({
      configuredPct: cfg.claudeAutoCompactPct,
      contextWindow: matchedModel?.contextWindow || 1_000_000
    });
    const childEnv = { ...process.env };
    if (!childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) {
      childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(autoCompactPct);
    }

    const child = this.spawnFn(bin, args, {
      cwd: effectiveCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv
    });
    this.activeProcs.add(child);

    let buf = "";
    let stderrTail = "";
    let externalSessionId = existingThreadId;
    let sawPartialText = false;
    let finalUsage = null;
    let lastStepUsage = null;
    let rateLimited = false;
    let idleTimer = null;
    let idleTimedOut = false;
    let childClosed = false;
    let waitingApprovals = 0;
    const pendingTools = new Map(); // tool_use_id -> { name, input }

    const sendJson = (obj) => {
      if (!childClosed && child.stdin?.writable) {
        try {
          child.stdin.write(JSON.stringify(obj) + "\n");
        } catch {}
      }
    };
    child.stdin?.on?.("error", () => {});

    const userTextParts = [];
    if (prompt) userTextParts.push(prompt);
    if (stagedImages.length > 0) {
      userTextParts.push(
        `\n[附带图片文件，请直接读取分析]\n${stagedImages.map((p, i) => `${i + 1}. ${p}`).join("\n")}`
      );
    }
    const fullPrompt = userTextParts.join("\n").trim() || "请继续。";

    // 发送标准 SDK stream-json 用户消息
    sendJson({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: fullPrompt }]
      }
    });

    const resetIdleWatchdog = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (childClosed || recording.done || waitingApprovals > 0) return;
      idleTimer = setTimeout(() => {
        if (childClosed || waitingApprovals > 0 || recording.done) return;
        idleTimedOut = true;
        this.log("claude turn idle timeout -> terminating stuck child", { sessionId, timeoutMs: this.turnIdleTimeoutMs });
        terminateProcessGracefully(child);
      }, this.turnIdleTimeoutMs);
    };
    resetIdleWatchdog();

    const onAbort = (opts = {}) => {
      terminateProcessGracefully(child, 2500, { force: Boolean(opts?.force) });
    };
    recording.setCancel(onAbort);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", () => onAbort(), { once: true });
    }

    const handleControlRequest = async (ev) => {
      waitingApprovals += 1;
      if (idleTimer) clearTimeout(idleTimer);
      try {
        const requestId = ev.request_id || ev.id;
        const req = ev.request || {};
        const toolName = String(req.tool_name || req.toolName || "tool");
        const input = req.input && typeof req.input === "object" ? req.input : {};
        const kind = /bash|shell|exec/i.test(toolName)
          ? "command"
          : /edit|write|patch/i.test(toolName)
            ? "file_change"
            : "tool";
        const command = typeof input.command === "string" ? input.command : "";
        const paths = [];
        for (const k of ["file_path", "path", "target_file", "notebook_path", "rootDir"]) {
          if (typeof input[k] === "string" && input[k]) paths.push(input[k]);
        }

        const decisionRes = await this.approvalBridge.decideAction({
          sessionId,
          driverId: this.id,
          kind,
          toolName,
          command,
          paths,
          cwd: effectiveCwd,
          workspaceRoot: effectiveCwd,
          detail: String(req.decision_reason || ""),
          signal
        });

        const allow = decisionRes.decision === "accept" || decisionRes.decision === "acceptForSession";
        sendJson({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: requestId,
            response: allow
              ? { behavior: "allow", updatedInput: input }
              : { behavior: "deny", message: decisionRes.reason || "用户或安全红线已拒绝执行" }
          }
        });
      } finally {
        waitingApprovals = Math.max(0, waitingApprovals - 1);
        resetIdleWatchdog();
      }
    };

    const handleEvent = (ev) => {
      if (!ev || typeof ev !== "object") return;
      if (typeof ev.session_id === "string" && ev.session_id) {
        externalSessionId = ev.session_id;
        recording.externalThreadId = externalSessionId;
      }

      if (ev.type === "control_request") {
        void handleControlRequest(ev);
        return;
      }

      if (ev.type === "rate_limit_event" && ev.rate_limit_info) {
        const info = ev.rate_limit_info;
        const util = Number(info.utilization);
        const remain = Number.isFinite(util) ? Math.max(0, Math.min(100, Math.round((1 - util) * 100))) : null;
        const resetSec = Number(info.resetsAt || info.resets_at);
        const resetIso = Number.isFinite(resetSec) && resetSec > 0
          ? new Date(resetSec > 1e12 ? resetSec : resetSec * 1000).toISOString()
          : "";
        const isLimited = String(info.status || "").toLowerCase() === "rejected" || remain === 0;
        if (isLimited) rateLimited = true;
        const limitType = String(info.rateLimitType || info.rate_limit_type || "").toLowerCase();
        const prev = this.quotaStore?.read()?.pools?.["claude-code"] || {};
        this.quotaStore?.setPool("claude-code", {
          ...prev,
          key: "claude-code",
          family: "anthropic",
          provider: "claude-code",
          label: `Claude (独立 ${this.subscriptionType || "pro"})`,
          available: true,
          rateLimited: isLimited,
          fiveHour: limitType.includes("five") || limitType.includes("5h") ? remain : (prev.fiveHour ?? null),
          fiveHourResetAt: limitType.includes("five") || limitType.includes("5h") ? resetIso : (prev.fiveHourResetAt || ""),
          weekly: limitType.includes("seven") || limitType.includes("week") ? remain : (prev.weekly ?? null),
          weeklyResetAt: limitType.includes("seven") || limitType.includes("week") ? resetIso : (prev.weeklyResetAt || ""),
          note: isLimited ? "独立订阅当前触发限流，已自动记录" : `独立 ${this.subscriptionType || "pro"} 订阅在线`,
          updatedAt: new Date().toISOString()
        });
        return;
      }

      if (ev.type === "stream_event" && ev.event) {
        const inner = ev.event;
        if (inner.type === "content_block_delta" && inner.delta) {
          if (inner.delta.type === "thinking_delta" && typeof inner.delta.thinking === "string") {
            recording.push({ kind: "reasoning-delta", text: inner.delta.thinking });
          } else if (inner.delta.type === "text_delta" && typeof inner.delta.text === "string") {
            sawPartialText = true;
            recording.push({ kind: "text-delta", text: inner.delta.text });
          }
        }
        return;
      }

      if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
        if (ev.message?.usage && typeof ev.message.usage === "object") {
          const u = ev.message.usage;
          const inTok = Number(u.input_tokens || 0);
          const crTok = Number(u.cache_read_input_tokens || 0);
          const cwTok = Number(u.cache_creation_input_tokens || 0);
          const outTok = Number(u.output_tokens || 0);
          if (inTok + crTok + cwTok > 0) {
            lastStepUsage = {
              inputTokens: inTok,
              outputTokens: outTok,
              ...(crTok > 0 ? { cacheReadTokens: crTok } : {}),
              ...(cwTok > 0 ? { cacheWriteTokens: cwTok } : {})
            };
          }
        }
        for (const block of ev.message.content) {
          if (block?.type === "tool_use" && block.id) {
            pendingTools.set(block.id, { name: String(block.name || "tool"), input: block.input || {} });
          } else if (!sawPartialText && block?.type === "text" && typeof block.text === "string" && block.text) {
            recording.push({ kind: "text-delta", text: block.text });
          }
        }
        return;
      }

      if (ev.type === "user" && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block?.type === "tool_result" && block.tool_use_id) {
            const meta = pendingTools.get(block.tool_use_id) || { name: "tool", input: {} };
            pendingTools.delete(block.tool_use_id);
            const rawOut = typeof block.content === "string"
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c))).join("\n")
                : JSON.stringify(block.content ?? "");
            recording.push({
              kind: "tool-step",
              tool: meta.name,
              args: meta.input,
              output: rawOut.slice(0, 4000),
              isError: Boolean(block.is_error)
            });
          }
        }
        return;
      }

      if (ev.type === "result") {
        if (!sawPartialText && typeof ev.result === "string" && ev.result && !ev.is_error) {
          recording.push({ kind: "text-delta", text: ev.result });
        }
        // Claude CLI 的 result.usage 是整轮所有内部工具调用步骤的计费累加总和（多步会放大 5~20 倍）；
        // 上报给 DSH 用于计算当前上下文占用率时，必须优先采用最后一步 assistant.message.usage（真实单次请求上下文大小）。
        if (lastStepUsage) {
          finalUsage = { ...lastStepUsage };
        } else if (ev.usage && typeof ev.usage === "object") {
          const u = ev.usage;
          finalUsage = {
            inputTokens: Number(u.input_tokens || 0),
            outputTokens: Number(u.output_tokens || 0),
            ...(Number(u.cache_read_input_tokens || 0) > 0 ? { cacheReadTokens: Number(u.cache_read_input_tokens) } : {}),
            ...(Number(u.cache_creation_input_tokens || 0) > 0 ? { cacheWriteTokens: Number(u.cache_creation_input_tokens) } : {})
          };
        }
        if (ev.is_error) {
          const rawMsg = String(ev.result || ev.error || "独立 Claude 执行报错");
          const isSessionLimit = /hit your session limit|session limit|5.?hour|five.?hour/i.test(rawMsg);
          const isWeeklyLimit = /weekly limit|7.?day|seven.?day/i.test(rawMsg);
          const isRateLimit = isSessionLimit || isWeeklyLimit || /rate.?limit|overloaded|429/i.test(rawMsg);
          if (isRateLimit) {
            rateLimited = true;
            const prev = this.quotaStore?.read()?.pools?.["claude-code"] || {};
            const resetMatch = /resets?\s+([^\n.()]+(?:\([^)]+\))?)/i.exec(rawMsg);
            const resetHint = resetMatch ? resetMatch[1].trim() : "";
            this.quotaStore?.setPool("claude-code", {
              ...prev,
              key: "claude-code",
              family: "anthropic",
              provider: "claude-code",
              label: `Claude (独立 ${this.subscriptionType || "pro"})`,
              available: true,
              rateLimited: true,
              fiveHour: isSessionLimit ? 0 : (prev.fiveHour ?? null),
              weekly: isWeeklyLimit ? 0 : (prev.weekly ?? null),
              note: resetHint
                ? `5h 额度已耗尽（${resetHint} 重置）`
                : "独立订阅当前触发限流冷却中",
              updatedAt: new Date().toISOString()
            });
          }
          const friendlyMsg = isSessionLimit
            ? `独立 Claude 5 小时额度已耗尽（${rawMsg}）。请暂时切换 Codex 或其他在线通道继续工作，重置后自动恢复。`
            : isWeeklyLimit
              ? `独立 Claude 周额度已耗尽（${rawMsg}）。请切换 Codex 或其他在线通道继续工作。`
              : rawMsg;
          recording.finish({ usage: finalUsage, error: new Error(friendlyMsg) });
        } else {
          recording.finish({ usage: finalUsage, aborted: false });
        }
        try {
          child.stdin?.end();
        } catch {}
        // 收到 result 后若子进程仍僵死不退出，3 秒后温和转强杀兜底防残留
        const postResultTimer = setTimeout(() => {
          if (!childClosed) terminateProcessGracefully(child, 1500);
        }, 3000);
        postResultTimer.unref?.();
      }
    };

    child.stdout.on("data", (chunk) => {
      resetIdleWatchdog();
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {}
      }
    });

    child.stderr.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stderrTail = (stderrTail + s).slice(-1200);
    });

    return new Promise((resolve) => {
      child.on("close", (code, sig) => {
        childClosed = true;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        this.activeProcs.delete(child);
        if (signal) signal.removeEventListener("abort", onAbort);
        const aborted = Boolean(signal?.aborted || recording.aborted);
        if (!recording.done) {
          if (idleTimedOut) {
            recording.finish({ usage: finalUsage, error: new Error(`独立 Claude 流式响应空闲超时 (${Math.round(this.turnIdleTimeoutMs / 1000)}s)，已自动终止释放子进程`) });
          } else if (aborted) {
            recording.finish({ usage: finalUsage, aborted: true });
          } else if (code !== 0) {
            const msg = stderrTail.trim() || `Claude 进程异常退出 (code=${code}, sig=${sig ?? "none"})`;
            if (/rate.?limit|429/i.test(msg)) rateLimited = true;
            recording.finish({ usage: finalUsage, error: new Error(msg) });
          } else {
            recording.finish({ usage: finalUsage, aborted: false });
          }
        }
        resolve({
          threadId: externalSessionId,
          ok: !recording.error && !aborted,
          aborted,
          rateLimited,
          error: recording.error || undefined,
          usage: finalUsage
        });
      });

      child.on("error", (err) => {
        childClosed = true;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        this.activeProcs.delete(child);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (!recording.done) {
          recording.finish({ error: err });
        }
        resolve({ threadId: externalSessionId, ok: false, aborted: false, rateLimited, error: err, usage: finalUsage });
      });
    });
  }

  async dispose() {
    for (const p of this.activeProcs) {
      terminateProcessGracefully(p, 1500);
    }
    this.activeProcs.clear();
  }
}
