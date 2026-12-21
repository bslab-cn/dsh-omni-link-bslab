import crypto from "node:crypto";

/**
 * 统一回合录制器（RunRecording）：
 * 用于流式承接任意驱动卡（Codex / Claude / 未来新驱动）推送的思考、正文、工具调用与用量事件，
 * 并支持 DSH 的多 span `omni_tool` 原生工具卡片镜像回放。
 */
export class RunRecording {
  constructor({ driverId, model, sessionId, cwd = "" }) {
    this.id = `omni_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    this.driverId = driverId;
    this.model = model;
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.startedAt = Date.now();
    this.firstTokenAt = null;
    this.events = [];
    this.done = false;
    this.aborted = false;
    this.error = null;
    this.usage = null;
    this.externalThreadId = "";
    this.cancelFn = null;
    this.lastDeliveredCursor = 0;
    this.totalChars = 0;
    this.maxChars = 4 * 1024 * 1024;
    this.truncated = false;
    this.#waiters = [];
  }

  #waiters;

  push(event) {
    if (this.done) return -1;
    if (
      this.firstTokenAt === null &&
      (event.kind === "text-delta" || event.kind === "reasoning-delta") &&
      event.text
    ) {
      this.firstTokenAt = Date.now();
    }
    const evCopy = { ...event };
    const evSize = typeof evCopy.text === "string"
      ? evCopy.text.length
      : (typeof evCopy.output === "string" ? evCopy.output.length : 0);
    if (evSize > 0) {
      if (this.totalChars >= this.maxChars) {
        this.truncated = true;
        if (evCopy.kind === "reasoning-delta") return this.events.length - 1;
        if (typeof evCopy.text === "string" && evCopy.text.length > 512) {
          evCopy.text = `${evCopy.text.slice(0, 512)}...(超出录播内存上限已截断)`;
        }
        if (typeof evCopy.output === "string" && evCopy.output.length > 512) {
          evCopy.output = `${evCopy.output.slice(0, 512)}...(超出录播内存上限已截断)`;
        }
      }
      this.totalChars += Math.min(evSize, this.maxChars);
    }
    const idx = this.events.length;
    this.events.push({ ...evCopy, index: idx, at: Date.now() });
    this.#wakeAll();
    return idx;
  }

  /**
   * 回合完结且超过保留窗口后，按原下标原地释放大段非 tool-step 文本缓冲（保留下标不变式，绝不破坏 toolEventAt(step) 索引）。
   */
  compactDoneMemory() {
    if (!this.done || this.events.length <= 32) return;
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev && ev.kind !== "tool-step") {
        this.events[i] = null;
      }
    }
  }

  finish({ usage = null, error = null, aborted = false } = {}) {
    if (this.done) return;
    if (usage) this.usage = usage;
    if (error) this.error = error;
    this.aborted = Boolean(aborted);
    this.done = true;
    this.finishedAt = Date.now();
    this.#wakeAll();
  }

  setCancel(fn) {
    this.cancelFn = typeof fn === "function" ? fn : null;
  }

  cancel(opts = {}) {
    this.aborted = true;
    try {
      this.cancelFn?.(opts);
    } catch {}
    this.#wakeAll();
  }

  get length() {
    return this.events.length;
  }

  eventAt(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.events.length) return undefined;
    return this.events[index] ?? undefined;
  }

  toolEventAt(index) {
    const ev = this.eventAt(index);
    return ev && ev.kind === "tool-step" ? ev : null;
  }

  waitForEventAfter(cursor, signal) {
    if (cursor < this.events.length || this.done) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => done();
      if (signal) {
        if (signal.aborted) return done();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.#waiters.push(done);
    });
  }

  waitForDone(timeoutMs = 2500) {
    if (this.done) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      const check = () => {
        if (this.done) finish(true);
        else if (!settled) this.#waiters.push(check);
      };
      this.#waiters.push(check);
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(this.done), timeoutMs);
        timer.unref?.();
      }
    });
  }

  #wakeAll() {
    const list = this.#waiters.splice(0, this.#waiters.length);
    for (const fn of list) {
      try {
        fn();
      } catch {}
    }
  }
}

export class RunRegistry {
  constructor(maxRuns = 48) {
    this.maxRuns = Math.max(8, maxRuns);
    this.runs = new Map();
    this.activeBySession = new Map();
  }

  register(rec) {
    this.runs.set(rec.id, rec);
    if (rec.sessionId) {
      this.activeBySession.set(rec.sessionId, rec);
    }
    this.#evictOld();
    return rec;
  }

  get(runId) {
    return this.runs.get(String(runId || ""));
  }

  getActiveForSession(sessionId) {
    const rec = this.activeBySession.get(String(sessionId || ""));
    if (!rec || rec.done) return undefined;
    return rec;
  }

  clearActiveForSession(sessionId, runId) {
    const cur = this.activeBySession.get(String(sessionId || ""));
    if (cur && (!runId || cur.id === runId)) {
      this.activeBySession.delete(String(sessionId || ""));
    }
  }

  activeCount() {
    let n = 0;
    for (const rec of this.runs.values()) {
      if (!rec.done) n += 1;
    }
    return n;
  }

  #evictOld() {
    const finished = Array.from(this.runs.values())
      .filter((r) => r.done)
      .sort((a, b) => (a.finishedAt || a.startedAt) - (b.finishedAt || b.startedAt));
    // 较早已完结回合优先瘦身释放大段文本 delta 内存，仅保留工具步骤与最近 8 条完整录播
    if (finished.length > 8) {
      for (const oldRec of finished.slice(0, finished.length - 8)) {
        oldRec.compactDoneMemory?.();
      }
    }
    if (this.runs.size <= this.maxRuns) return;
    while (this.runs.size > this.maxRuns && finished.length > 0) {
      const oldest = finished.shift();
      this.runs.delete(oldest.id);
    }
  }
}
