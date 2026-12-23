import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DriverRegistry,
  evaluateSafetyAction,
  LedgerStore,
  parseClaudeSnapshotObject,
  parseCodexRateLimits,
  QuotaStore,
  SessionStore,
  SlotsStore,
  WorkspaceLockManager
} from "../index.js";
import {
  deriveDeterministicSessionTitle,
  isSessionTitleRequest,
  sanitizeSessionTitle
} from "../src/core/prompt-utils.js";

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-core-"));
}

test("安全红线：代理/断网/破坏性命令/密钥路径无论何种模式均强制拦截", () => {
  for (const mode of ["workspace-auto", "strict", "auto-safe"]) {
    const netHit = evaluateSafetyAction({
      kind: "command",
      command: "networksetup -setdnsservers Wi-Fi 8.8.8.8",
      cwd: "/tmp/proj",
      workspaceRoot: "/tmp/proj",
      approvalMode: mode
    });
    assert.equal(netHit.decision, "hard_block");
    assert.equal(netHit.hardRedline, true);
    assert.equal(netHit.requiresUserApproval, true);

    const rmHit = evaluateSafetyAction({
      kind: "command",
      command: "rm -rf /tmp/proj/data",
      cwd: "/tmp/proj",
      workspaceRoot: "/tmp/proj",
      approvalMode: mode
    });
    assert.equal(rmHit.decision, "hard_block");
    assert.equal(rmHit.hardRedline, true);

    const splitRmHit = evaluateSafetyAction({
      kind: "command",
      command: "rm -r -f /tmp/proj/data",
      cwd: "/tmp/proj",
      workspaceRoot: "/tmp/proj",
      approvalMode: mode
    });
    assert.equal(splitRmHit.decision, "hard_block");

    const pushHit = evaluateSafetyAction({
      kind: "command",
      command: "git push origin main",
      cwd: "/tmp/proj",
      workspaceRoot: "/tmp/proj",
      approvalMode: mode
    });
    assert.equal(pushHit.decision, "hard_block");

    const sshHit = evaluateSafetyAction({
      kind: "file_change",
      paths: ["~/.ssh/id_ed25519"],
      cwd: "/tmp/proj",
      workspaceRoot: "/tmp/proj",
      approvalMode: mode
    });
    assert.equal(sshHit.decision, "hard_block");
  }
});

test("安全红线：工作区内正常写文件在 workspace-auto 自动放行，越出工作区则强制拦截", () => {
  const inside = evaluateSafetyAction({
    kind: "file_change",
    paths: ["/tmp/proj/src/app.js"],
    cwd: "/tmp/proj",
    workspaceRoot: "/tmp/proj",
    approvalMode: "workspace-auto"
  });
  assert.equal(inside.decision, "allow");
  assert.equal(inside.requiresUserApproval, false);

  const outside = evaluateSafetyAction({
    kind: "file_change",
    paths: ["/opt/other-repo/secret.txt"],
    cwd: "/tmp/proj",
    workspaceRoot: "/tmp/proj",
    approvalMode: "workspace-auto"
  });
  assert.equal(outside.decision, "hard_block");
  assert.equal(outside.requiresUserApproval, true);
  assert.ok(outside.ruleIds.includes("path_outside_workspace"));

  const strictEdit = evaluateSafetyAction({
    kind: "file_change",
    paths: ["/tmp/proj/src/app.js"],
    cwd: "/tmp/proj",
    workspaceRoot: "/tmp/proj",
    approvalMode: "strict"
  });
  assert.equal(strictEdit.decision, "ask");
  assert.equal(strictEdit.hardRedline, false);
});

test("动态顺位表与退订隐身：任一驱动下线自动顺延，跨家族审查降级安全", () => {
  const dir = mkTempDir();
  const slots = new SlotsStore(dir);
  slots.setRanking(["claude-code", "codex", "antigravity"]);

  const picked = slots.resolveForSlot("primary", ["codex", "antigravity"]);
  assert.equal(picked.provider, "codex");
  assert.equal(picked.degradedSameFamily, false);

  const familyOf = (id) => (id === "codex" ? "openai" : id === "claude-code" ? "anthropic" : "google");
  const reviewPick = slots.resolveForSlot("review", ["codex", "antigravity"], {
    excludeFamily: "openai",
    familyOf
  });
  assert.equal(reviewPick.provider, "antigravity");
  assert.equal(reviewPick.degradedSameFamily, false);

  const singleReview = slots.resolveForSlot("review", ["codex"], {
    excludeFamily: "openai",
    familyOf
  });
  assert.equal(singleReview.provider, "codex");
  assert.equal(singleReview.degradedSameFamily, true);
});

test("Codex 与 Claude 余量解析：按 windowDurationMins 智能区分 5 小时短窗与 7 天周池", () => {
  const prolite = parseCodexRateLimits({
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797494174 },
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: "59838.15" },
      planType: "prolite"
    },
    rateLimitResetCredits: { availableCount: 2 }
  });
  assert.equal(prolite.fiveHour, null);
  assert.equal(prolite.weekly, 90);
  assert.equal(prolite.resetCreditsCount, 2);
  assert.ok(prolite.note.includes("重置券 2 张"));

  const dualBucket = parseCodexRateLimits({
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797400000 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797494174 },
      planType: "pro"
    }
  });
  assert.equal(dualBucket.fiveHour, 75);
  assert.equal(dualBucket.weekly, 60);

  const claudeSnap = parseClaudeSnapshotObject({
    fetchedAt: 818748182.42,
    bucket: {
      planType: "pro",
      primary: { windowDurationMins: 300, usedPercent: 0 },
      secondary: { windowDurationMins: 10080, usedPercent: 5, resetsAt: 1797087600 }
    }
  });
  assert.equal(claudeSnap.family, "anthropic");
  assert.equal(claudeSnap.fiveHour, 100);
  assert.equal(claudeSnap.weekly, 95);
  assert.ok(claudeSnap.weeklyResetAt.startsWith("2026-12-12T15:00:00"));
});

test("缺失用量保持未知而真实 0% 已用仍显示 100%余量", () => {
  const codex = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: null, windowDurationMins: 300 }, secondary: { usedPercent: 0, windowDurationMins: 10080 } } });
  assert.equal(codex.fiveHour, null);
  assert.equal(codex.weekly, 100);
  const claude = parseClaudeSnapshotObject({ bucket: { primary: { usedPercent: "", windowDurationMins: 300 }, secondary: { usedPercent: 0, windowDurationMins: 10080 } } });
  assert.equal(claude.fiveHour, null);
  assert.equal(claude.weekly, 100);
});

test("较早的驱动探测不能覆盖较新的在线结果", async () => {
  let releaseOld; let calls = 0;
  const reg = new DriverRegistry();
  reg.register({ id: "codex", probe: () => { calls++; return calls === 1 ? new Promise((r) => { releaseOld = r; }) : Promise.resolve({ installed: true, loggedIn: true, models: [{ id: "new" }] }); } });
  const old = reg.probeOne("codex");
  await reg.probeOne("codex", { force: true });
  releaseOld({ installed: false, loggedIn: false, reason: "stale offline" });
  await old;
  assert.equal(reg.getState("codex").status, "online");
  assert.equal(reg.getState("codex").models[0].id, "new");
});

test("活体探测注册表：退订自动隐身 + 连续异常 3 次熔断隔离且互不影响", async () => {
  const topologyHistory = [];
  const reg = new DriverRegistry({
    onTopologyChange: (ids) => topologyHistory.push([...ids])
  });

  let claudeLoggedIn = true;
  reg.register({
    id: "codex",
    displayName: "Codex",
    family: "openai",
    probe: async () => ({ installed: true, loggedIn: true, ok: true, version: "0.177.1", models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }] })
  });
  reg.register({
    id: "claude-code",
    displayName: "Claude",
    family: "anthropic",
    probe: async () => ({ installed: true, loggedIn: claudeLoggedIn, ok: claudeLoggedIn, version: "2.1.292", models: claudeLoggedIn ? [{ id: "opus", name: "Opus" }] : [] })
  });

  await reg.probeAll();
  assert.deepEqual(reg.listOnlineIds().sort(), ["claude-code", "codex"]);

  claudeLoggedIn = false;
  await reg.probeOne("claude-code");
  assert.deepEqual(reg.listOnlineIds(), ["codex"]);
  assert.equal(reg.getState("claude-code").status, "offline");

  reg.markRuntimeFailure("codex", "err1");
  reg.markRuntimeFailure("codex", "err2");
  assert.equal(reg.getState("codex").status, "online");
  reg.markRuntimeFailure("codex", "err3");
  assert.equal(reg.getState("codex").status, "circuit-open");
  assert.deepEqual(reg.listOnlineIds(), []);
  assert.ok(topologyHistory.length >= 2);
});

test("会话绑定、余量注册表、工作区写锁、战绩账本与确定性标题提炼闭环", () => {
  const dir = mkTempDir();
  const sessions = new SessionStore(dir);
  sessions.setBinding("s1", "codex", { threadId: "thr_1", cwd: "/tmp/a" });
  sessions.setBinding("s1", "claude-code", { threadId: "cl_1", cwd: "/tmp/a" });
  assert.equal(sessions.getBinding("s1", "codex").threadId, "thr_1");
  assert.equal(sessions.getBinding("s1", "claude-code").threadId, "cl_1");

  const imgPath = sessions.stageImageBytes(Buffer.from("pngbytes"), "image/png", "s1");
  assert.ok(fs.existsSync(imgPath));

  const qs = new QuotaStore(dir);
  qs.setPool("codex", { label: "OpenAI (Codex)", weekly: 90, available: true });
  assert.equal(qs.listAvailablePools().length, 1);
  qs.removePool("codex");
  assert.equal(qs.listAvailablePools().length, 0);

  const lock = new WorkspaceLockManager();
  const a = lock.acquire("/tmp/repo", { sessionId: "s1", driverId: "codex", model: "gpt-6.3-astra" });
  assert.equal(a.conflict, null);
  const b = lock.acquire("/tmp/repo", { sessionId: "s2", driverId: "claude-code", model: "opus" });
  assert.equal(b.conflict.sessionId, "s1");
  a.release();
  const c = lock.acquire("/tmp/repo", { sessionId: "s2", driverId: "claude-code", model: "opus" });
  assert.equal(c.conflict, null);
  c.release();

  const ledger = new LedgerStore(dir);
  ledger.recordRun({ driverId: "codex", model: "gpt-6.3-astra", ok: true, firstTokenMs: 600, durationMs: 2400 });
  ledger.recordRun({ driverId: "codex", model: "gpt-6.3-astra", ok: false, rateLimited: true, durationMs: 800 });
  const rep = ledger.getMonthReport();
  assert.equal(rep.rows.length, 1);
  assert.equal(rep.rows[0].runs, 2);
  assert.equal(rep.rows[0].successRate, 50);
  assert.equal(rep.rows[0].rateLimits, 1);
  assert.equal(rep.summary.totalRuns, 2);
  assert.equal(rep.summary.okRuns, 1);
  assert.equal(rep.summary.errorRuns, 1);

  assert.equal(isSessionTitleRequest({ purpose: "session-title" }), true);
  assert.equal(sanitizeSessionTitle('标题："修复登录页样式错误"'), "修复登录页样式错误");
  const title = deriveDeterministicSessionTitle({
    messages: [{ content: 'Generate the session title from this JSON array of human messages: ["请帮我排查音频转码失败的问题"]' }]
  });
  assert.equal(title, "排查音频转码失败的问题");
});
