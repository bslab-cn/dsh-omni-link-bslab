import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDeterministicRelayCard,
  buildWorkspaceAndFootprintDigest,
  collectWorkspaceSnapshot,
  DriverRegistry,
  evaluateSafetyAction,
  extractMessagesFootprint,
  extractSessionRelayFacts,
  formatFootprintLines,
  LedgerStore,
  parseClaudeSnapshotObject,
  parseCodexRateLimits,
  QuotaStore,
  RunRecording,
  SessionStore,
  SlotsStore,
  summarizeRecordingFootprint,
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

test("工作区 Git 快照：包含最近提交与未提交变更，非 Git 目录静默降级", () => {
  const repo = mkTempDir();
  const nonGit = mkTempDir();
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "app.js"), "console.log('hi');\n", "utf8");
    execFileSync("git", ["add", "app.js"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init repo"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "app.js"), "console.log('changed');\n", "utf8");

    const snap = collectWorkspaceSnapshot(repo);
    assert.ok(snap.includes("Git 分支：`main`"));
    assert.ok(snap.includes("最近提交：`"));
    assert.ok(snap.includes("init repo"));
    assert.ok(snap.includes("未提交变更："));

    const plainSnap = collectWorkspaceSnapshot(nonGit);
    assert.ok(plainSnap.includes(nonGit));
    assert.ok(!plainSnap.includes("最近提交"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGit, { recursive: true, force: true });
  }
});

test("回合足迹提取与命令脱敏：支持 Codex/Claude 工具、相对路径与 ANSI 报错清理", () => {
  const cwd = "/tmp/demo-repo";
  const rec = new RunRecording({ driverId: "codex", model: "gpt-6.3-astra", sessionId: "s1", cwd });
  rec.push({
    kind: "tool-step",
    tool: "fileChange",
    args: { changes: [{ path: "/tmp/demo-repo/src/a.js" }], paths: ["/tmp/demo-repo/src/b.js"] },
    output: "ok",
    isError: false
  });
  rec.push({
    kind: "tool-step",
    tool: "Edit",
    args: { file_path: "/tmp/demo-repo/src/c.js" },
    output: "ok",
    isError: false
  });
  rec.push({
    kind: "tool-step",
    tool: "Bash",
    args: { command: "curl -H 'Authorization: Bearer secret123' https://api.example.com?token=abc999" },
    output: "\u001b[31mError:\u001b[0m build failed\nline2",
    isError: true
  });
  rec.finish({ error: new Error("\u001b[31mexit 1\u001b[0m") });

  const fp = summarizeRecordingFootprint(rec);
  assert.deepEqual(fp.touchedFiles, ["src/b.js", "src/a.js", "src/c.js"]);
  assert.equal(fp.commands.length, 1);
  assert.ok(!fp.commands[0].cmd.includes("secret123"));
  assert.ok(!fp.commands[0].cmd.includes("abc999"));
  assert.ok(fp.commands[0].cmd.includes("***"));
  assert.equal(fp.commands[0].ok, false);
  assert.ok(!fp.lastError.includes("\u001b["));

  const msgFp = extractMessagesFootprint([
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          id: "c1",
          name: "omni_tool",
          arguments: JSON.stringify({
            run: "r1",
            step: 0,
            tool: "Write",
            input: { file_path: "/tmp/demo-repo/src/d.js" }
          })
        }
      ]
    },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "c1", isError: true, output: "permission denied" }]
    }
  ], cwd);
  assert.deepEqual(msgFp.touchedFiles, ["src/d.js"]);
  assert.ok(msgFp.lastError.includes("permission denied"));

  const lines = formatFootprintLines([fp, msgFp]);
  assert.ok(lines.length <= 320);
  assert.ok(lines.includes("- 前序触碰文件："));
  assert.ok(lines.includes("- 最近执行命令："));
  assert.ok(lines.includes("- 待留意报错："));

  const digest = buildWorkspaceAndFootprintDigest({ cwd, messages: [], sessionFootprint: fp });
  assert.ok(digest.includes("### 工作区与前序操作现场"));
});

test("SessionStore 足迹持久化与交接包读写（含 cwd 匹配与 latestKey 回退）", () => {
  const dir = mkTempDir();
  try {
    const sessions = new SessionStore(dir);
    sessions.recordTurnFootprint("s1", {
      driverId: "codex",
      model: "gpt-6.3-astra",
      touchedFiles: ["a.js", "b.js"],
      commands: [{ cmd: "npm test", ok: true, exitCode: 0 }],
      lastError: ""
    });
    const fp = sessions.getTurnFootprint("s1");
    assert.deepEqual(fp.recentFiles, ["a.js", "b.js"]);

    sessions.saveRelayPack({ cwd: "/tmp/proj-a", sessionId: "s1", markdown: "pack A" });
    sessions.saveRelayPack({ cwd: "/tmp/proj-b", sessionId: "s2", markdown: "pack B" });
    assert.equal(sessions.getRelayPack({ cwd: "/tmp/proj-a" }).markdown, "pack A");
    assert.equal(sessions.getRelayPack({ cwd: "/tmp/unknown" }).markdown, "pack B");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("交接单提炼：兼容 snapshotEvents 与普通消息，0ms 生成四段式纯净接力卡", () => {
  const facts = extractSessionRelayFacts({
    cwd: "/tmp/demo",
    events: [
      { type: "user/message", content: "<system-reminder>time</system-reminder>" },
      { type: "user/message", content: "修复登录接口超时问题" },
      { type: "tool/call", id: "t1", name: "omni_tool", arguments: JSON.stringify({ tool: "Edit", input: { file_path: "/tmp/demo/src/auth.js" } }) },
      { type: "tool/call", id: "t2", name: "todo_write", arguments: JSON.stringify({ todos: [{ content: "补充单测", status: "pending" }] }) },
      { type: "tool/call", id: "t3", name: "Bash", arguments: JSON.stringify({ command: "npm test --token=xyz123" }) },
      { type: "tool/result", toolCallId: "t3", isError: true, output: "AssertionError: timeout" },
      { type: "assistant/message", content: "已定位到连接池泄漏。" },
      { type: "user/message", content: "/omni 交接单" }
    ],
    extraNote: "优先验证超时回退逻辑"
  });
  assert.equal(facts.goal, "修复登录接口超时问题");
  assert.ok(facts.touchedFiles.includes("src/auth.js"));
  assert.ok(!facts.commands[0].cmd.includes("xyz123"));
  assert.ok(facts.lastError.includes("timeout"));

  const card = buildDeterministicRelayCard(facts, { maxChars: 760 });
  assert.ok(card.length <= 760);
  assert.ok(card.includes("## 任务接力背景"));
  assert.ok(card.includes("## 工作区与改动现场"));
  assert.ok(card.includes("## 已验证进展与排雷"));
  assert.ok(card.includes("## 下一步推进要求"));
  assert.ok(!/极简版|终版|核心速览|陛下|微臣/.test(card));

  const nestedFacts = extractSessionRelayFacts({
    cwd: "/tmp/demo",
    events: [
      { type: "user/message", data: { message: { role: "user", content: [{ type: "text", text: "验证 DSH 原生嵌套事件解包" }] } } },
      { type: "tool/call", data: { callId: "c-fail", name: "Bash", arguments: JSON.stringify({ command: "npm test" }) } },
      { type: "tool/result", data: { message: { source: { callId: "c-fail" }, isError: true, content: [{ type: "text", text: "old error" }] } } },
      { type: "tool/call", data: { callId: "c-pass", name: "Bash", arguments: JSON.stringify({ command: "npm test" }) } },
      { type: "tool/result", data: { message: { source: { callId: "c-pass" }, isError: false, content: [{ type: "text", text: "all pass" }] } } },
      { type: "tool/call", data: { callId: "c-todo", name: "update_steps", arguments: JSON.stringify({ steps: [{ title: "已完成项", status: "done" }, { title: "仅保留未完项", status: "in_progress" }] }) } },
      { type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "已修复并验证通过。" }] } } }
    ]
  });
  assert.equal(nestedFacts.goal, "验证 DSH 原生嵌套事件解包");
  assert.equal(nestedFacts.lastAssistantSummary, "已修复并验证通过。");
  assert.equal(nestedFacts.lastError, "");
  assert.deepEqual(nestedFacts.todos, ["仅保留未完项"]);
});
