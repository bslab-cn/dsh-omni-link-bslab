import path from "node:path";
import { DEFAULT_STATE_DIR, readJsonSafe, writeJsonAtomic } from "./config.js";

/**
 * 将 Claude 配额快照对象按窗口时长解析为标准双池结构（5h / 周）。
 */
export function parseClaudeSnapshotObject(snap, now = Date.now()) {
  if (!snap || typeof snap !== "object") return null;
  const bucket = snap.bucket && typeof snap.bucket === "object" ? snap.bucket : snap;
  const slots = [bucket.primary, bucket.secondary].filter((b) => b && typeof b === "object");
  if (slots.length === 0) return null;

  let fiveHour = null;
  let fiveHourResetAt = "";
  let weekly = null;
  let weeklyResetAt = "";

  for (const b of slots) {
    const used = typeof b.usedPercent === "number" ? b.usedPercent
      : typeof b.usedPercent === "string" && b.usedPercent.trim() ? Number(b.usedPercent) : NaN;
    const remain = Number.isFinite(used) ? Math.max(0, Math.min(100, Math.round(100 - used))) : null;
    const mins = Number(b.windowDurationMins);
    const resetSec = Number(b.resetsAt);
    const resetIso = Number.isFinite(resetSec) && resetSec > 0
      ? new Date(resetSec > 1e12 ? resetSec : resetSec * 1000).toISOString()
      : "";
    if (Number.isFinite(mins) && mins >= 1440) {
      weekly = remain;
      weeklyResetAt = resetIso;
    } else if (Number.isFinite(mins) && mins > 0 && mins <= 600) {
      fiveHour = remain;
      fiveHourResetAt = resetIso;
    } else if (weekly === null) {
      weekly = remain;
      weeklyResetAt = resetIso;
    }
  }

  const planType = typeof bucket.planType === "string" && bucket.planType ? bucket.planType : "pro";
  const fetchedSec = Number(snap.fetchedAt);
  // 支持 Apple CFAbsoluteTime (自 2001-01-01 起算) 与标准 Unix 秒级时间戳
  const fetchedMs = Number.isFinite(fetchedSec) && fetchedSec > 0
    ? (fetchedSec < 1_200_000_000 ? fetchedSec + 978_307_200 : fetchedSec) * 1000
    : now;
  const updatedIso = new Date(fetchedMs).toISOString();
  const fiveHourResetMs = fiveHourResetAt ? Date.parse(fiveHourResetAt) : NaN;
  const weeklyResetMs = weeklyResetAt ? Date.parse(weeklyResetAt) : NaN;
  // 若某个窗口的官方重置时间已过且旧离线快照记录为已耗尽(<=5%)，自动复原为可用
  const fiveHourResetPassed = Number.isFinite(fiveHourResetMs) && fiveHourResetMs <= now;
  const weeklyResetPassed = Number.isFinite(weeklyResetMs) && weeklyResetMs <= now;
  const weeklyCrossedCycle = weeklyResetPassed && fetchedMs < weeklyResetMs;
  const bothWindowsExpired = fiveHourResetPassed && weeklyResetPassed;
  const ageStale = (now - fetchedMs) > 2 * 3600_000;
  const stale = ageStale || weeklyCrossedCycle || bothWindowsExpired;
  if (fiveHourResetPassed && fiveHour !== null && fiveHour <= 5) {
    fiveHour = 100;
  }
  if (weeklyResetPassed && weekly !== null && weekly <= 5) {
    weekly = 100;
  }

  const noteParts = [`独立 ${planType} 订阅`];
  if (fiveHourResetPassed || weeklyResetPassed) noteParts.push("已过重置点自动复原");
  if (ageStale) noteParts.push("缓存超过2小时待刷新");
  else if (weeklyCrossedCycle || bothWindowsExpired) noteParts.push("重置周期已过待刷新");

  return {
    key: "claude-code",
    family: "anthropic",
    provider: "claude-code",
    label: `Claude (独立 ${planType})`,
    available: true,
    fiveHour,
    fiveHourResetAt,
    weekly,
    weeklyResetAt,
    planType,
    stale,
    note: noteParts.join(" · "),
    updatedAt: updatedIso
  };
}

/**
 * 将 Codex 官方 `account/rateLimits/read` 返回值按窗口时长智能解析为标准双池结构。
 *
 * 不同订阅方案中 primary 可能是周池（windowDurationMins=10080）
 * 也可能是 5 小时池（windowDurationMins=300），不能硬编码 primary=5h。
 * windowDurationMins <= 600 归为 5h 短窗；>= 1440 归为周池。
 */
export function parseCodexRateLimits(rawResponse, now = Date.now()) {
  if (!rawResponse || typeof rawResponse !== "object") return null;
  const root = rawResponse.rateLimitsByLimitId?.codex || rawResponse.rateLimits || null;
  if (!root || typeof root !== "object") return null;

  const buckets = [root.primary, root.secondary].filter((b) => b && typeof b === "object");
  let fiveHour = null;
  let fiveHourResetAt = "";
  let weekly = null;
  let weeklyResetAt = "";

  for (const b of buckets) {
    const used = typeof b.usedPercent === "number" ? b.usedPercent
      : typeof b.usedPercent === "string" && b.usedPercent.trim() ? Number(b.usedPercent) : NaN;
    const remain = Number.isFinite(used) ? Math.max(0, Math.min(100, Math.round(100 - used))) : null;
    const mins = Number(b.windowDurationMins);
    const resetSec = Number(b.resetsAt);
    const resetIso = Number.isFinite(resetSec) && resetSec > 0
      ? new Date(resetSec > 1e12 ? resetSec : resetSec * 1000).toISOString()
      : "";
    if (Number.isFinite(mins) && mins >= 1440) {
      weekly = remain;
      weeklyResetAt = resetIso;
    } else if (Number.isFinite(mins) && mins > 0 && mins <= 600) {
      fiveHour = remain;
      fiveHourResetAt = resetIso;
    } else if (weekly === null) {
      weekly = remain;
      weeklyResetAt = resetIso;
    }
  }

  const resetCreditsCount = Number(rawResponse.rateLimitResetCredits?.availableCount || 0);
  const creditsBalance = root.credits?.balance ? String(root.credits.balance) : "";
  const planType = typeof root.planType === "string" ? root.planType : "";

  const noteParts = [];
  if (planType) noteParts.push(`套餐 ${planType}`);
  if (resetCreditsCount > 0) noteParts.push(`重置券 ${resetCreditsCount} 张`);
  if (creditsBalance && Number.isFinite(Number(creditsBalance))) {
    noteParts.push(`积分 ${Math.floor(Number(creditsBalance)).toLocaleString("en-US")}`);
  }

  return {
    key: "codex",
    family: "openai",
    provider: "codex",
    label: "OpenAI (Codex)",
    available: true,
    ordinaryUsageAllowed: rawResponse.ordinaryUsageAllowed !== false,
    fiveHour,
    fiveHourResetAt,
    weekly,
    weeklyResetAt,
    planType,
    resetCreditsCount,
    creditsBalance,
    note: noteParts.join(" · "),
    updatedAt: new Date(now).toISOString()
  };
}

/**
 * 统一多池余量注册表（~/.dsh/omni-link/quotas.json）
 * 供桌面弹层与手机端 DSH Go 零轮询直读，按实际存活驱动动态增删。
 */
export class QuotaStore {
  constructor(stateDir = DEFAULT_STATE_DIR) {
    this.filePath = path.join(stateDir, "quotas.json");
  }

  read() {
    const raw = readJsonSafe(this.filePath, null);
    if (!raw || typeof raw !== "object") {
      return { version: 1, updatedAt: "", pools: {} };
    }
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      pools: raw.pools && typeof raw.pools === "object" ? { ...raw.pools } : {}
    };
  }

  setPool(poolKey, snapshot) {
    const cur = this.read();
    if (!snapshot) {
      delete cur.pools[poolKey];
    } else {
      cur.pools[poolKey] = {
        ...snapshot,
        key: poolKey,
        updatedAt: snapshot.updatedAt || new Date().toISOString()
      };
    }
    cur.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.filePath, cur);
    return cur;
  }

  removePool(poolKey) {
    return this.setPool(poolKey, null);
  }

  listAvailablePools() {
    const cur = this.read();
    return Object.values(cur.pools).filter((p) => p && p.available !== false);
  }
}
