import path from "node:path";
import { DEFAULT_STATE_DIR, readJsonSafe, writeJsonAtomic } from "./config.js";

function currentMonthKey(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/**
 * 纯本地月度战绩账本（~/.dsh/omni-link/ledger.json）：
 * 按自然月记录各驱动卡的出工数、成功率、平均首字耗时、平均总耗时与限流次数，
 * 供 `/omni report` 查看，绝不上传。
 */
export class LedgerStore {
  constructor(stateDir = DEFAULT_STATE_DIR) {
    this.filePath = path.join(stateDir, "ledger.json");
  }

  read() {
    const raw = readJsonSafe(this.filePath, null);
    if (!raw || typeof raw !== "object" || !raw.months || typeof raw.months !== "object") {
      return { version: 1, months: {} };
    }
    return { version: 1, months: { ...raw.months } };
  }

  recordRun({ driverId, model, ok, rateLimited = false, aborted = false, firstTokenMs = null, durationMs = 0, inputTokens = 0, outputTokens = 0, now = Date.now() }) {
    const did = String(driverId || "").trim();
    if (!did) return;
    const data = this.read();
    const month = currentMonthKey(now);
    const bucket = data.months[month] && typeof data.months[month] === "object"
      ? { ...data.months[month] }
      : {};
    const cur = bucket[did] && typeof bucket[did] === "object"
      ? { ...bucket[did], models: { ...(bucket[did].models || {}) } }
      : {
          runs: 0,
          okRuns: 0,
          errorRuns: 0,
          abortedRuns: 0,
          rateLimits: 0,
          totalDurationMs: 0,
          firstTokenCount: 0,
          totalFirstTokenMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          lastUsedAt: "",
          models: {}
        };
    cur.runs += 1;
    if (ok) cur.okRuns += 1;
    else if (aborted) cur.abortedRuns += 1;
    else cur.errorRuns += 1;
    if (rateLimited) cur.rateLimits += 1;
    cur.totalDurationMs += Math.max(0, Math.round(Number(durationMs) || 0));
    if (typeof firstTokenMs === "number" && Number.isFinite(firstTokenMs) && firstTokenMs >= 0) {
      cur.firstTokenCount += 1;
      cur.totalFirstTokenMs += Math.round(firstTokenMs);
    }
    cur.inputTokens += Math.max(0, Math.round(Number(inputTokens) || 0));
    cur.outputTokens += Math.max(0, Math.round(Number(outputTokens) || 0));
    cur.lastUsedAt = new Date(now).toISOString();
    if (model) {
      cur.models[model] = (cur.models[model] || 0) + 1;
    }
    bucket[did] = cur;
    data.months[month] = bucket;
    writeJsonAtomic(this.filePath, data);
  }

  getMonthReport(month = currentMonthKey()) {
    const data = this.read();
    const bucket = data.months[month] || {};
    let totalRuns = 0;
    let okRuns = 0;
    let errorRuns = 0;
    let rateLimits = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    const rows = Object.entries(bucket).map(([driverId, st]) => {
      const successRate = st.runs > 0 ? Math.round((st.okRuns / st.runs) * 100) : 0;
      const avgFirstTokenMs = st.firstTokenCount > 0 ? Math.round(st.totalFirstTokenMs / st.firstTokenCount) : null;
      const avgDurationMs = st.runs > 0 ? Math.round(st.totalDurationMs / st.runs) : 0;
      const inTok = st.inputTokens || 0;
      const outTok = st.outputTokens || 0;
      totalRuns += st.runs;
      okRuns += st.okRuns || 0;
      errorRuns += st.errorRuns || 0;
      rateLimits += st.rateLimits || 0;
      totalInputTokens += inTok;
      totalOutputTokens += outTok;
      return {
        driverId,
        runs: st.runs,
        okRuns: st.okRuns,
        errorRuns: st.errorRuns,
        abortedRuns: st.abortedRuns,
        rateLimits: st.rateLimits,
        successRate,
        avgFirstTokenMs,
        avgDurationMs,
        inputTokens: inTok,
        outputTokens: outTok,
        lastUsedAt: st.lastUsedAt || "",
        models: st.models || {}
      };
    });
    rows.sort((a, b) => b.runs - a.runs);
    return {
      month,
      rows,
      summary: {
        totalRuns,
        okRuns,
        errorRuns,
        rateLimits,
        totalInputTokens,
        totalOutputTokens
      }
    };
  }
}
