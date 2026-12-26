import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createOmniCommandDefinition,
  defineOmniMirrorTool,
  DriverRegistry,
  LedgerStore,
  OmniAdapter,
  QuotaStore,
  RunRegistry,
  SessionStore,
  SlotsStore,
  WorkspaceLockManager
} from "../index.js";

test("OmniAdapter：流式输出 + omni_tool 原生工具卡片切分与跨 span 无损续接", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-adapter-"));
  const runs = new RunRegistry();
  const sessions = new SessionStore(dir);
  const ledger = new LedgerStore(dir);
  const workspaceLock = new WorkspaceLockManager();
  const registry = new DriverRegistry();

  registry.register({
    id: "codex",
    displayName: "Codex",
    family: "openai",
    probe: async () => ({
      installed: true,
      loggedIn: true,
      ok: true,
      version: "0.177.1",
      models: [
        {
          provider: "codex",
          id: "gpt-6.3-astra",
          name: "GPT-6.3-Astra",
          efforts: [{ id: "high", name: "高 (high)" }],
          defaultEffort: "high",
          contextWindow: 400_000
        }
      ]
    }),
    runTurn: async ({ recording }) => {
      recording.push({ kind: "reasoning-delta", text: "先查文件" });
      recording.push({
        kind: "tool-step",
        tool: "commandExecution",
        args: { command: "ls -la", cwd: "/tmp/p" },
        output: "index.js",
        isError: false
      });
      recording.push({ kind: "text-delta", text: "目录里只有 index.js。" });
      recording.finish({ usage: { inputTokens: 10, outputTokens: 8 } });
      return { threadId: "thr_span_1", ok: true, aborted: false, usage: { inputTokens: 10, outputTokens: 8 } };
    }
  });
  await registry.probeAll();

  const adapter = new OmniAdapter({
    registry,
    runs,
    sessions,
    ledger,
    workspaceLock,
    getConfig: () => ({}),
    isMirrorToolAvailable: () => true
  });

  const prepared = await adapter.prepareCall("codex", "gpt-6.3-astra");
  assert.equal(prepared.model.id, "gpt-6.3-astra");
  assert.equal(prepared.model.reasoning.efforts[0].id, "high");

  const chunks1 = [];
  for await (const ch of prepared.stream({
    provider: "codex",
    model: "gpt-6.3-astra",
    sessionId: "sess_1",
    messages: [{ role: "user", content: [{ type: "text", text: "看看目录" }] }]
  })) {
    chunks1.push(ch);
  }
  const toolEnd = chunks1.find((c) => c.type === "block-end" && c.block?.type === "tool-call");
  assert.ok(toolEnd);
  assert.equal(toolEnd.block.name, "omni_tool");
  assert.equal(chunks1[chunks1.length - 1].reason.kind, "tool-calls");

  const mirrorTool = defineOmniMirrorTool({ runs });
  const parsedArgs = JSON.parse(toolEnd.block.arguments);
  const card = mirrorTool.presentCall(parsedArgs);
  assert.equal(card.card, "terminal");
  assert.equal(card.title, "ls -la");
  const toolOutput = await mirrorTool.execute(parsedArgs);
  assert.equal(toolOutput, "index.js");

  const chunks2 = [];
  for await (const ch of adapter.stream({
    provider: "codex",
    model: "gpt-6.3-astra",
    sessionId: "sess_1",
    messages: [
      { role: "user", content: [{ type: "text", text: "看看目录" }] },
      { role: "assistant", content: [toolEnd.block] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: toolEnd.block.id, content: [{ type: "text", text: toolOutput }] }] }
    ]
  })) {
    chunks2.push(ch);
  }
  assert.ok(chunks2.some((c) => c.type === "text-delta" && c.text.includes("index.js")));
  assert.equal(chunks2[chunks2.length - 1].reason.kind, "stop");
  assert.equal(sessions.getBinding("sess_1", "codex").threadId, "thr_span_1");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("/omni 斜杠命令：status / rank / mode / attach / report / doctor / clear 全链路可用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-cmd-"));
  const slotsStore = new SlotsStore(dir);
  const quotaStore = new QuotaStore(dir);
  const sessions = new SessionStore(dir);
  const ledger = new LedgerStore(dir);
  const registry = new DriverRegistry();
  const cfg = { approvalMode: "workspace-auto" };

  let listCalls = 0;
  let threads = [{ id: "thr_abc123456789", cwd: "/tmp/p", preview: "优化项目", updatedAt: "" }];
  const codexDriver = {
    id: "codex",
    displayName: "Codex",
    family: "openai",
    getServiceTier: () => "priority",
    setServiceTier: (v) => v,
    listThreads: async () => { listCalls++; return threads; },
    probe: async () => ({ installed: true, loggedIn: true, ok: true, version: "0.177.1", models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }] })
  };
  registry.register(codexDriver);
  await registry.probeAll();

  const cmd = createOmniCommandDefinition({
    registry,
    slotsStore,
    quotaStore,
    sessions,
    ledger,
    getConfig: () => cfg,
    setRuntimeOverride: (k, v) => { cfg[k] = v; },
    codexDriver,
    claudeDriver: { listThreads: async () => [] },
    syncAdapters: () => {}
  });

  const r1 = await cmd.handler({ rawInput: "status", sessionId: "s1" });
  assert.equal(r1.kind, "success");
  assert.ok(r1.text.includes("dsh-omni-link-bslab"));

  const r2 = await cmd.handler({ rawInput: "rank claude-code codex", sessionId: "s1" });
  assert.equal(r2.kind, "success");
  assert.deepEqual(slotsStore.read().ranking, ["claude-code", "codex"]);

  await cmd.handler({ rawInput: "attach codex", sessionId: "s1" });
  threads = [{ id: "newer-thread", cwd: "/tmp/new", preview: "新列表", updatedAt: "" }];
  const r3 = await cmd.handler({ rawInput: "attach codex 1", sessionId: "s1" });
  assert.equal(listCalls, 1, "编号接管沿用当前会话已展示的快照");
  assert.equal(r3.kind, "success");
  assert.ok(r3.text.includes("thr_abc123456789"));
  assert.equal(sessions.getBinding("s1", "codex").threadId, "thr_abc123456789");
  const rangeFail = await cmd.handler({ rawInput: "attach codex 99", sessionId: "s1" });
  assert.equal(rangeFail.kind, "error");
  const outOfRange = await cmd.handler({ rawInput: "attach codex 9", sessionId: "s1" });
  assert.match(outOfRange.text, /未修改绑定/);
  assert.equal(sessions.getBinding("s1", "codex").threadId, "thr_abc123456789");
  const unknownClear = await cmd.handler({ rawInput: "clear nope", sessionId: "s1" });
  assert.equal(unknownClear.kind, "error");
  assert.match(unknownClear.text, /未知驱动名/);
  assert.equal(sessions.getBinding("s1", "codex").threadId, "thr_abc123456789");
  sessions.setBinding("s1", "claude-code", { threadId: "claude-old" });
  await cmd.handler({ rawInput: "clear claude", sessionId: "s1" });
  assert.equal(sessions.getBinding("s1", "claude-code"), null);
  threads = [{ id: "changed-thread", cwd: "/tmp/c", preview: "C", updatedAt: "" }];
  const prefix = await cmd.handler({ rawInput: "attach codex changed", sessionId: "s1" });
  assert.equal(prefix.kind, "success");
  assert.equal(sessions.getBinding("s1", "codex").threadId, "changed-thread");

  const r4 = await cmd.handler({ rawInput: "mode strict", sessionId: "s1" });
  assert.equal(r4.kind, "success");
  assert.equal(cfg.approvalMode, "strict");

  ledger.recordRun({ driverId: "codex", model: "gpt-6.3-astra", ok: true, durationMs: 1200 });
  const rReport = await cmd.handler({ rawInput: "report", sessionId: "s1" });
  assert.equal(rReport.kind, "success");
  assert.ok(rReport.text.includes("codex"));

  const rDoctor = await cmd.handler({ rawInput: "doctor", sessionId: "s1" });
  assert.equal(rDoctor.kind, "success");
  assert.ok(rDoctor.text.includes("体检"));

  const rHelp = await cmd.handler({ rawInput: "help", sessionId: "s1" });
  assert.equal(rHelp.kind, "success");
  assert.ok(!/免费|人设|武器库|dual|xreview/.test(rHelp.text));

  const rClear = await cmd.handler({ rawInput: "clear codex", sessionId: "s1" });
  assert.equal(rClear.kind, "success");
  assert.equal(sessions.getBinding("s1", "codex"), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("OmniAdapter providerInfo 动态携带真实余量且零成本处理 session-title 请求", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-pinfo-"));
  try {
    const quotaStore = new QuotaStore(dir);
    quotaStore.setPool("codex", { key: "codex", provider: "codex", family: "openai", fiveHour: null, weekly: 87, available: true });
    quotaStore.setPool("claude-code", { key: "claude-code", provider: "claude-code", family: "anthropic", fiveHour: 100, weekly: 95, available: true });
    let runTurnCalls = 0;
    const registry = new DriverRegistry();
    registry.register({
      id: "codex",
      displayName: "Codex (官方应用服务)",
      family: "openai",
      probe: async () => ({ installed: true, loggedIn: true, ok: true, models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }] }),
      runTurn: async () => { runTurnCalls += 1; return { ok: true }; }
    });
    registry.register({
      id: "claude-code",
      displayName: "Claude Code (独立订阅)",
      family: "anthropic",
      probe: async () => ({ installed: true, loggedIn: true, ok: true, models: [{ id: "claude-opus-5-5", name: "Opus 5.5" }] })
    });
    await registry.probeAll();

    const adapter = new OmniAdapter({
      registry,
      runs: new RunRegistry(),
      sessions: new SessionStore(dir),
      ledger: new LedgerStore(dir),
      workspaceLock: new WorkspaceLockManager(),
      quotaStore,
      getConfig: () => ({ stateDir: dir })
    });

    assert.equal(adapter.providerInfo("codex").name, "Codex (官方应用服务) (周 87%)");
    assert.equal(adapter.providerInfo("claude-code").name, "Claude Code (独立订阅) (5h 100% · 周 95%)");

    const titleEvents = [];
    for await (const ev of adapter.stream({
      provider: "codex",
      model: "gpt-6.3-astra",
      purpose: "session-title",
      messages: [{ role: "user", content: 'Generate the session title from this JSON array of human messages: ["优化插件测试速度"]' }]
    })) {
      titleEvents.push(ev);
    }
    assert.equal(runTurnCalls, 0, "session-title 请求绝不能消耗主驱动回合");
    assert.equal(titleEvents.find((e) => e.type === "text-delta")?.text, "优化插件测试速度");
    assert.equal(titleEvents.at(-1).reason.kind, "stop");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OmniAdapter：tool-result 后追加 <system-reminder> 时仍精准续接原 RunRecording", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-reminder-cont-"));
  try {
    const runs = new RunRegistry();
    const sessions = new SessionStore(dir);
    const ledger = new LedgerStore(dir);
    const workspaceLock = new WorkspaceLockManager();
    const registry = new DriverRegistry();

    let runTurnCalls = 0;
    let releaseTail = null;

    registry.register({
      id: "claude-code",
      displayName: "Claude Code",
      family: "anthropic",
      probe: async () => ({
        installed: true,
        loggedIn: true,
        ok: true,
        models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }]
      }),
      runTurn: async ({ recording }) => {
        runTurnCalls += 1;
        recording.push({ kind: "text-delta", text: "第一步排查。" });
        recording.push({
          kind: "tool-step",
          tool: "Bash",
          args: { command: "git status" },
          output: "clean",
          isError: false
        });
        await new Promise((resolve) => {
          releaseTail = resolve;
        });
        recording.push({ kind: "text-delta", text: "续接后完成。" });
        recording.finish({ usage: { inputTokens: 100, outputTokens: 50 } });
        return { threadId: "thr_claude_single", ok: true };
      }
    });
    await registry.probeAll();

    const adapter = new OmniAdapter({
      registry,
      runs,
      sessions,
      ledger,
      workspaceLock,
      getConfig: () => ({ defaultWorkspaceRoot: dir }),
      isMirrorToolAvailable: () => true
    });

    const span1 = [];
    for await (const ev of adapter.stream({
      provider: "claude-code",
      model: "claude-opus-5-5",
      sessionId: "sess_race_guard",
      messages: [{ role: "user", content: [{ type: "text", text: "检查仓库" }] }]
    })) {
      span1.push(ev);
    }
    const callEv = span1.find((e) => e.type === "block-end" && e.block?.type === "tool-call");
    assert.ok(callEv);
    assert.equal(runTurnCalls, 1);

    const span2Promise = (async () => {
      const evs = [];
      for await (const ev of adapter.stream({
        provider: "claude-code",
        model: "claude-opus-5-5",
        sessionId: "sess_race_guard",
        messages: [
          { role: "user", content: [{ type: "text", text: "检查仓库" }] },
          { role: "assistant", content: [callEv.block] },
          { role: "tool", content: [{ type: "tool-result", callId: callEv.block.id, output: "clean" }] },
          {
            role: "user",
            content: [{ type: "text", text: "<system-reminder>\nTime: 2026-12-21T10:00:00Z\n</system-reminder>" }]
          }
        ]
      })) {
        evs.push(ev);
      }
      return evs;
    })();

    releaseTail();
    const span2 = await span2Promise;
    assert.equal(runTurnCalls, 1);
    assert.equal(span2.filter((e) => e.type === "text-delta").map((e) => e.text).join(""), "续接后完成。");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OmniAdapter：同会话旧子进程未结束时收到新用户指令，先中止旧进程再启动新回合", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-singleflight-"));
  try {
    const runs = new RunRegistry();
    const sessions = new SessionStore(dir);
    const ledger = new LedgerStore(dir);
    const workspaceLock = new WorkspaceLockManager();
    const registry = new DriverRegistry();

    let activeConcurrent = 0;
    let maxConcurrent = 0;
    let firstCancelled = false;

    registry.register({
      id: "claude-code",
      displayName: "Claude Code",
      family: "anthropic",
      probe: async () => ({
        installed: true,
        loggedIn: true,
        ok: true,
        models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }]
      }),
      runTurn: async ({ recording, prompt }) => {
        activeConcurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
        if (prompt.includes("任务A")) {
          recording.push({
            kind: "tool-step",
            tool: "Bash",
            args: { command: "echo hi" },
            output: "hi",
            isError: false
          });
          await new Promise((resolve) => {
            recording.setCancel(() => {
              firstCancelled = true;
              recording.finish({ aborted: true });
              resolve();
            });
          });
          activeConcurrent -= 1;
          return { threadId: "thr_1", ok: false, aborted: true };
        }
        recording.push({ kind: "text-delta", text: "任务B独立完成" });
        recording.finish({ usage: { inputTokens: 10, outputTokens: 10 } });
        activeConcurrent -= 1;
        return { threadId: "thr_1", ok: true };
      }
    });
    await registry.probeAll();

    const adapter = new OmniAdapter({
      registry,
      runs,
      sessions,
      ledger,
      workspaceLock,
      getConfig: () => ({ defaultWorkspaceRoot: dir }),
      isMirrorToolAvailable: () => true
    });

    for await (const _ of adapter.stream({
      provider: "claude-code",
      model: "claude-opus-5-5",
      sessionId: "sess_mutex",
      messages: [{ role: "user", content: [{ type: "text", text: "执行任务A" }] }]
    })) {}

    const spanB = [];
    for await (const ev of adapter.stream({
      provider: "claude-code",
      model: "claude-opus-5-5",
      sessionId: "sess_mutex",
      messages: [{ role: "user", content: [{ type: "text", text: "改做任务B" }] }]
    })) {
      spanB.push(ev);
    }

    assert.equal(firstCancelled, true);
    assert.equal(maxConcurrent, 1);
    assert.equal(spanB.filter((e) => e.type === "text-delta").map((e) => e.text).join(""), "任务B独立完成");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("解绑与改绑都会递增绑定世代以拦截迟到回调", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-binding-epoch-"));
  try {
    const sessions = new SessionStore(dir);
    const first = sessions.getBindingVersion("s");
    sessions.setBinding("s", "codex", { threadId: "old" });
    const attached = sessions.getBindingVersion("s");
    sessions.clearBinding("s", "codex");
    assert.ok(attached > first);
    assert.ok(sessions.getBindingVersion("s") > attached);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("OmniAdapter：跨驱动切脑自动带入前序改动与报错足迹", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-handoff-"));
  try {
    const runs = new RunRegistry();
    const sessions = new SessionStore(dir);
    const ledger = new LedgerStore(dir);
    const workspaceLock = new WorkspaceLockManager();
    const registry = new DriverRegistry();
    let capturedPrompt = "";

    registry.register({
      id: "codex",
      displayName: "Codex",
      family: "openai",
      probe: async () => ({ installed: true, loggedIn: true, ok: true, models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }] }),
      runTurn: async ({ recording }) => {
        recording.push({
          kind: "tool-step",
          tool: "fileChange",
          args: { paths: [path.join(dir, "src/index.js")] },
          output: "ok",
          isError: false
        });
        recording.push({
          kind: "tool-step",
          tool: "commandExecution",
          args: { command: "npm test" },
          output: "Error: assertion failed",
          isError: true
        });
        recording.push({ kind: "text-delta", text: "发现测试失败。" });
        recording.finish({ usage: { inputTokens: 10, outputTokens: 5 } });
        return { threadId: "codex_t1", ok: true };
      }
    });

    registry.register({
      id: "claude-code",
      displayName: "Claude Code",
      family: "anthropic",
      probe: async () => ({ installed: true, loggedIn: true, ok: true, models: [{ id: "claude-opus-5-5", name: "Opus 5.5" }] }),
      runTurn: async ({ recording, prompt }) => {
        capturedPrompt = prompt;
        recording.push({ kind: "text-delta", text: "已接手修复。" });
        recording.finish({ usage: { inputTokens: 10, outputTokens: 5 } });
        return { threadId: "claude_t1", ok: true };
      }
    });
    await registry.probeAll();

    const adapter = new OmniAdapter({
      registry,
      runs,
      sessions,
      ledger,
      workspaceLock,
      sessionCwd: () => dir,
      getConfig: () => ({ defaultWorkspaceRoot: dir }),
      isMirrorToolAvailable: () => false
    });

    for await (const _ of adapter.stream({
      provider: "codex",
      model: "gpt-6.3-astra",
      sessionId: "sess_cross",
      messages: [{ role: "user", content: [{ type: "text", text: "先跑测试" }] }]
    })) {}
    await new Promise((r) => setTimeout(r, 20));

    for await (const _ of adapter.stream({
      provider: "claude-code",
      model: "claude-opus-5-5",
      sessionId: "sess_cross",
      messages: [
        { role: "user", content: [{ type: "text", text: "先跑测试" }] },
        { role: "assistant", content: [{ type: "text", text: "发现测试失败。" }] },
        { role: "user", content: [{ type: "text", text: "你接着修好" }] }
      ]
    })) {}

    assert.ok(capturedPrompt.includes("### 工作区与前序操作现场"));
    assert.ok(capturedPrompt.includes("src/index.js"));
    assert.ok(capturedPrompt.includes("npm test"));
    assert.ok(capturedPrompt.includes("assertion failed"));
    assert.ok(capturedPrompt.includes("你接着修好"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("/omni 交接单：0ms 生成并暂存，且支持跨会话取回", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-cmd-handoff-"));
  try {
    const slotsStore = new SlotsStore(dir);
    const quotaStore = new QuotaStore(dir);
    const sessions = new SessionStore(dir);
    const ledger = new LedgerStore(dir);
    const registry = new DriverRegistry();

    sessions.recordTurnFootprint("s_old", {
      driverId: "codex",
      model: "gpt-6.3-astra",
      touchedFiles: ["src/handoff.js"],
      commands: [{ cmd: "npm test", ok: true, exitCode: 0 }],
      lastError: ""
    });

    const cmd = createOmniCommandDefinition({
      registry,
      slotsStore,
      quotaStore,
      sessions,
      ledger,
      getConfig: () => ({ approvalMode: "workspace-auto", defaultWorkspaceRoot: dir }),
      setRuntimeOverride: () => {},
      codexDriver: { getServiceTier: () => "default" },
      claudeDriver: {},
      getHostSessionSnapshot: (sid) => ({
        cwd: dir,
        events: sid === "s_old"
          ? [
              { type: "user/message", content: "实现跨脑交接单功能" },
              { type: "assistant/message", content: "已完成核心模块编写。" }
            ]
          : [],
        messages: []
      })
    });

    const created = await cmd.handler({ rawInput: "交接单 核对边界用例", sessionId: "s_old" });
    assert.equal(created.kind, "success");
    assert.ok(created.text.includes("```markdown"));
    assert.ok(created.text.includes("## 任务接力背景"));
    assert.ok(created.text.includes("实现跨脑交接单功能"));
    assert.ok(created.text.includes("src/handoff.js"));
    assert.ok(created.text.includes("核对边界用例"));

    const loaded = await cmd.handler({ rawInput: "交接单 取回", sessionId: "s_new" });
    assert.equal(loaded.kind, "success");
    assert.ok(loaded.text.includes("已取回最近暂存的交接单"));
    assert.ok(loaded.text.includes("实现跨脑交接单功能"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
