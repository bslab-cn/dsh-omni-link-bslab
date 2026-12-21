import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let _atomicWriteSeq = 0;

export const DEFAULT_STATE_DIR = path.join(os.homedir(), ".dsh", "omni-link");

export function resolveStateDir(cfg = {}) {
  const custom = typeof cfg?.stateDir === "string" && cfg.stateDir.trim() ? cfg.stateDir.trim() : "";
  return custom || DEFAULT_STATE_DIR;
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function writeJsonAtomic(filePath, data, mode = 0o600) {
  ensureDir(path.dirname(filePath));
  _atomicWriteSeq = (_atomicWriteSeq + 1) % 1_000_000;
  const nonce = crypto.randomBytes(3).toString("hex");
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${_atomicWriteSeq}.${nonce}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  stateDir: DEFAULT_STATE_DIR,
  approvalMode: "workspace-auto", // "workspace-auto" | "strict" | "auto-safe"
  codexEnabled: true,
  codexBin: "",
  codexServiceTier: "default",
  claudeEnabled: true,
  claudeBin: "",
  claudePermissionMode: "acceptEdits",
  claudeDefaultEffort: "medium",
  claudeAutoCompactPct: 0, // 0 = auto by context window (>=500k -> 20%; 200k -> 65%)
  idleTimeoutMs: 15 * 60_000,
  quotaPollIntervalMs: 5 * 60_000,
  probeIntervalMs: 5 * 60_000,
  maxRecordedRuns: 48,
  defaultWorkspaceRoot: "",
  extraAllowedRoots: [],
  ffmpegBin: "",
  showLegacyModels: false
});

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const approvalModeRaw = String(src.approvalMode || DEFAULT_CONFIG.approvalMode).trim().toLowerCase();
  const approvalMode = ["workspace-auto", "strict", "auto-safe"].includes(approvalModeRaw)
    ? approvalModeRaw
    : DEFAULT_CONFIG.approvalMode;
  const idleTimeoutMs = Number.isFinite(Number(src.idleTimeoutMs)) && Number(src.idleTimeoutMs) >= 30_000
    ? Math.floor(Number(src.idleTimeoutMs))
    : DEFAULT_CONFIG.idleTimeoutMs;
  const quotaPollIntervalMs = Number.isFinite(Number(src.quotaPollIntervalMs)) && Number(src.quotaPollIntervalMs) >= 15_000
    ? Math.floor(Number(src.quotaPollIntervalMs))
    : DEFAULT_CONFIG.quotaPollIntervalMs;
  const probeIntervalMs = Number.isFinite(Number(src.probeIntervalMs)) && Number(src.probeIntervalMs) >= 15_000
    ? Math.floor(Number(src.probeIntervalMs))
    : DEFAULT_CONFIG.probeIntervalMs;
  const stateDir = resolveStateDir(src);
  return {
    enabled: src.enabled !== false,
    stateDir,
    approvalMode,
    codexEnabled: src.codexEnabled !== false,
    codexBin: typeof src.codexBin === "string" ? src.codexBin.trim() : "",
    codexServiceTier: typeof src.codexServiceTier === "string" ? src.codexServiceTier.trim() : DEFAULT_CONFIG.codexServiceTier,
    claudeEnabled: src.claudeEnabled !== false,
    claudeBin: typeof src.claudeBin === "string" ? src.claudeBin.trim() : "",
    claudePermissionMode: typeof src.claudePermissionMode === "string" && src.claudePermissionMode.trim()
      ? src.claudePermissionMode.trim()
      : DEFAULT_CONFIG.claudePermissionMode,
    claudeDefaultEffort: ["low", "medium", "high", "xhigh", "max"].includes(String(src.claudeDefaultEffort || "").trim().toLowerCase())
      ? String(src.claudeDefaultEffort).trim().toLowerCase()
      : DEFAULT_CONFIG.claudeDefaultEffort,
    claudeAutoCompactPct: Number.isFinite(Number(src.claudeAutoCompactPct)) && Number(src.claudeAutoCompactPct) >= 10 && Number(src.claudeAutoCompactPct) <= 95
      ? Math.round(Number(src.claudeAutoCompactPct))
      : DEFAULT_CONFIG.claudeAutoCompactPct,
    idleTimeoutMs,
    quotaPollIntervalMs,
    probeIntervalMs,
    maxRecordedRuns: Number.isFinite(Number(src.maxRecordedRuns)) && Number(src.maxRecordedRuns) >= 8
      ? Math.floor(Number(src.maxRecordedRuns))
      : DEFAULT_CONFIG.maxRecordedRuns,
    defaultWorkspaceRoot: typeof src.defaultWorkspaceRoot === "string" ? src.defaultWorkspaceRoot.trim() : "",
    extraAllowedRoots: Array.isArray(src.extraAllowedRoots)
      ? src.extraAllowedRoots.map((x) => String(x || "").trim()).filter(Boolean)
      : [],
    ffmpegBin: typeof src.ffmpegBin === "string" ? src.ffmpegBin.trim() : "",
    showLegacyModels: src.showLegacyModels === true
  };
}

export const DEFAULT_SLOTS = Object.freeze({
  version: 1,
  updatedAt: "",
  ranking: ["codex", "claude-code"],
  slots: {
    primary: [],
    coding: [],
    review: []
  },
  overrides: {}
});

export class SlotsStore {
  constructor(stateDir = DEFAULT_STATE_DIR) {
    this.filePath = path.join(stateDir, "slots.json");
  }

  read() {
    const raw = readJsonSafe(this.filePath, null);
    if (!raw || typeof raw !== "object") {
      return {
        version: 1,
        updatedAt: "",
        ranking: [...DEFAULT_SLOTS.ranking],
        slots: {
          primary: [],
          coding: [],
          review: []
        },
        overrides: {}
      };
    }
    const ranking = Array.isArray(raw.ranking) && raw.ranking.length > 0
      ? raw.ranking.map((x) => String(x || "").trim()).filter(Boolean)
      : [...DEFAULT_SLOTS.ranking];
    const slots = raw.slots && typeof raw.slots === "object" ? raw.slots : {};
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      ranking,
      slots: {
        primary: Array.isArray(slots.primary) ? slots.primary.map(String).filter(Boolean) : [],
        coding: Array.isArray(slots.coding) ? slots.coding.map(String).filter(Boolean) : [],
        review: Array.isArray(slots.review) ? slots.review.map(String).filter(Boolean) : []
      },
      overrides: raw.overrides && typeof raw.overrides === "object" ? { ...raw.overrides } : {}
    };
  }

  write(next) {
    const payload = {
      ...this.read(),
      ...next,
      updatedAt: new Date().toISOString()
    };
    writeJsonAtomic(this.filePath, payload);
    return payload;
  }

  setRanking(order) {
    const cleaned = Array.from(new Set(order.map((x) => String(x || "").trim()).filter(Boolean)));
    if (cleaned.length === 0) throw new Error("顺位列表不能为空");
    return this.write({ ranking: cleaned });
  }

  setSlot(slotName, providers) {
    const key = String(slotName || "").trim();
    if (!key) throw new Error("插槽名不能为空");
    const cur = this.read();
    const cleaned = Array.from(new Set(providers.map((x) => String(x || "").trim()).filter(Boolean)));
    cur.slots[key] = cleaned;
    return this.write({ slots: cur.slots });
  }

  /**
   * 按动态活体池解析指定插槽的实际胜出驱动（退订/离线自动顺延，零报错）
   */
  resolveForSlot(slotName, activeProviders = [], opts = {}) {
    const alive = Array.from(new Set(activeProviders.map((x) => String(x || "").trim()).filter(Boolean)));
    if (alive.length === 0) return null;
    const data = this.read();
    const excludeFamily = opts.excludeFamily ? String(opts.excludeFamily).toLowerCase() : "";
    const familyOf = typeof opts.familyOf === "function" ? opts.familyOf : () => "";
    const candidates = [
      ...(Array.isArray(data.slots?.[slotName]) ? data.slots[slotName] : []),
      ...data.ranking,
      ...alive
    ];
    const seen = new Set();
    let fallbackSameFamily = null;
    for (const id of candidates) {
      if (seen.has(id) || !alive.includes(id)) continue;
      seen.add(id);
      const fam = String(familyOf(id) || "").toLowerCase();
      if (excludeFamily && fam && fam === excludeFamily) {
        if (!fallbackSameFamily) fallbackSameFamily = id;
        continue;
      }
      return { provider: id, degradedSameFamily: false };
    }
    if (fallbackSameFamily) {
      return { provider: fallbackSameFamily, degradedSameFamily: true };
    }
    return { provider: alive[0], degradedSameFamily: false };
  }
}
