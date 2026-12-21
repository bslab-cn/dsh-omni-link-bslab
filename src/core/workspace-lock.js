import { resolveCanonicalPath } from "./safety-gate.js";

const DEFAULT_LOCK_TTL_MS = 30 * 60_000;

/**
 * 工作区并发写入互斥追踪器 v3（多租约全追踪 + 唯一 leaseId 精确释放 + 软链等价 + TTL 防僵尸）：
 * - 按目录维护 Map<leaseId, holder>，避免同会话同毫秒互删或冲突会话漏追踪；
 * - 超时未释放的僵尸租约自动驱逐。
 */
export class WorkspaceLockManager {
  constructor({ lockTtlMs = DEFAULT_LOCK_TTL_MS } = {}) {
    this.lockTtlMs = Math.max(5_000, Number(lockTtlMs) || DEFAULT_LOCK_TTL_MS);
    this.leasesByRoot = new Map(); // root -> Map<leaseId, holder>
    this._leaseSeq = 0;
  }

  normalizeRoot(cwd) {
    const s = String(cwd || "").trim();
    return s ? resolveCanonicalPath(s) : "";
  }

  sweepExpired(now = Date.now()) {
    let swept = 0;
    for (const [root, map] of this.leasesByRoot) {
      for (const [leaseId, holder] of map) {
        if (now - holder.acquiredAt > this.lockTtlMs) {
          map.delete(leaseId);
          swept += 1;
        }
      }
      if (map.size === 0) this.leasesByRoot.delete(root);
    }
    return swept;
  }

  acquire(cwd, { sessionId, driverId, model }, now = Date.now()) {
    this.sweepExpired(now);
    const root = this.normalizeRoot(cwd);
    if (!root) return { conflict: null, release: () => {} };

    let map = this.leasesByRoot.get(root);
    if (!map) {
      map = new Map();
      this.leasesByRoot.set(root, map);
    }

    const sid = String(sessionId || "");
    let conflict = null;
    for (const existing of map.values()) {
      if (existing.sessionId !== sid) {
        conflict = { ...existing };
        break;
      }
    }

    const leaseId = ++this._leaseSeq;
    const holder = {
      leaseId,
      root,
      sessionId: sid,
      driverId: String(driverId || ""),
      model: String(model || ""),
      acquiredAt: now
    };
    map.set(leaseId, holder);

    let released = false;
    return {
      conflict,
      release: () => {
        if (released) return;
        released = true;
        const curMap = this.leasesByRoot.get(root);
        if (!curMap) return;
        curMap.delete(leaseId);
        if (curMap.size === 0) this.leasesByRoot.delete(root);
      }
    };
  }

  listActive(now = Date.now()) {
    this.sweepExpired(now);
    const all = [];
    for (const map of this.leasesByRoot.values()) {
      for (const h of map.values()) all.push({ ...h });
    }
    return all;
  }
}
