import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  ApprovalBridge,
  ClaudeDriver,
  CodexDriver,
  QuotaStore,
  readLocalClaudeModelCatalog,
  RunRecording
} from "../index.js";

function createFakeChild(onStdinLine) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      child.emit("exit", 0, "SIGTERM");
      child.emit("close", 0, "SIGTERM");
    }
  };
  let buf = "";
  child.stdin.on("data", (d) => {
    buf += d.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onStdinLine(JSON.parse(line), child);
    }
  });
  return child;
}

test("CodexDriver：完整模拟 JSON-RPC 握手、model/list、余量解析、流式正文、工具与高危审批拦截", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-codex-"));
  const quotaStore = new QuotaStore(stateDir);
  const askedQuestions = [];
  const approvalBridge = new ApprovalBridge({
    getConfig: () => ({ approvalMode: "workspace-auto" }),
    getUserQuestions: () => ({
      ask: async (req) => {
        askedQuestions.push(req);
        return { answers: [{ id: "omni_approval", selected: ["拒绝执行（推荐）"] }] };
      }
    })
  });

  const serverResponses = [];
  const driver = new CodexDriver({
    getConfig: () => ({ codexEnabled: true, codexServiceTier: "priority", idleTimeoutMs: 60_000 }),
    quotaStore,
    approvalBridge,
    execFileFn: async () => ({ stdout: "codex-cli 0.177.1\n" }),
    spawnFn: () =>
      createFakeChild((msg, child) => {
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.177.1" } }) + "\n");
        } else if (msg.method === "getAuthStatus") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { authMethod: "chatgpt" } }) + "\n");
        } else if (msg.method === "model/list") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                data: [
                  {
                    id: "gpt-6.3-astra",
                    model: "gpt-6.3-astra",
                    displayName: "GPT-6.3-Astra",
                    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "max" }, { reasoningEffort: "ultra" }],
                    defaultReasoningEffort: "medium",
                    inputModalities: ["text", "image"]
                  }
                ]
              }
            }) + "\n"
          );
        } else if (msg.method === "account/rateLimits/read") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                ordinaryUsageAllowed: true,
                rateLimits: {
                  primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797494174 },
                  planType: "prolite"
                }
              }
            }) + "\n"
          );
        } else if (msg.method === "experimentalFeature/list") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { data: [{ name: "daemon_auto_start", stage: "stable", enabled: true }] }
            }) + "\n"
          );
        } else if (msg.method === "collaborationMode/list") {
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { data: [{ name: "Plan", mode: "plan" }, { name: "Default", mode: "default" }] }
            }) + "\n"
          );
        } else if (msg.method === "thread/start") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_mock_1" } } }) + "\n");
        } else if (msg.method === "turn/start") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } }) + "\n");
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 9001,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "thr_mock_1", command: "networksetup -setdnsservers Wi-Fi 1.1.1.1", cwd: "/tmp/demo" }
            }) + "\n"
          );
        } else if (msg.id === 9001) {
          serverResponses.push(msg.result);
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { threadId: "thr_mock_1", delta: "正在思考..." } }) + "\n");
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_mock_1", item: { type: "commandExecution", command: "git status", cwd: "/tmp/demo", exitCode: 0, aggregatedOutput: "clean" } } }) + "\n");
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", delta: "已完成检查。" } }) + "\n");
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "thr_mock_1", turnId: "turn_1", tokenUsage: { last: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 } } } }) + "\n");
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: "turn_1", status: "completed" } } }) + "\n");
        }
      })
  });

  const probe = await driver.probe();
  assert.equal(probe.ok, true);
  assert.equal(probe.models[0].id, "gpt-6.3-astra");
  assert.equal(quotaStore.read().pools.codex.weekly, 90);

  const rec = new RunRecording({ driverId: "codex", model: "gpt-6.3-astra", sessionId: "s1", cwd: "/tmp/demo" });
  const res = await driver.runTurn({
    recording: rec,
    sessionId: "s1",
    model: "gpt-6.3-astra",
    effort: "high",
    prompt: "检查状态",
    cwd: "/tmp/demo"
  });

  assert.equal(res.ok, true);
  assert.equal(res.threadId, "thr_mock_1");
  assert.equal(askedQuestions.length, 1);
  assert.equal(serverResponses[0].decision, "decline");
  assert.equal(rec.usage.inputTokens, 60);
  assert.equal(rec.usage.cacheReadTokens, 40);
  assert.ok(rec.events.some((e) => e.kind === "tool-step" && e.tool === "commandExecution"));
  assert.ok(rec.events.some((e) => e.kind === "text-delta" && e.text === "已完成检查。"));

  await driver.dispose();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("ClaudeDriver：完整模拟 stream-json 双向流、control_request 权限桥接与本地目录读取", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-claude-"));
  const catDir = path.join(stateDir, "cat");
  fs.mkdirSync(catDir, { recursive: true });
  fs.writeFileSync(
    path.join(catDir, "org-cc.json"),
    JSON.stringify({
      catalog: {
        config: {
          models: [
            {
              id: "claude-opus-5-5",
              name: "Opus 5.5",
              runtime: { max_input_tokens: 1000000, effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "medium" }
            }
          ]
        }
      }
    }),
    "utf8"
  );

  const models = readLocalClaudeModelCatalog(catDir);
  assert.equal(models[0].id, "claude-opus-5-5");
  assert.equal(models[0].efforts.length, 5);

  const quotaStore = new QuotaStore(stateDir);
  const approvalBridge = new ApprovalBridge({
    getConfig: () => ({ approvalMode: "workspace-auto" }),
    getUserQuestions: () => null
  });

  const controlReplies = [];
  const driver = new ClaudeDriver({
    getConfig: () => ({ claudeEnabled: true, claudePermissionMode: "acceptEdits" }),
    quotaStore,
    approvalBridge,
    catalogDir: catDir,
    execFileFn: async (_bin, args) => {
      if (args[0] === "--version") return { stdout: "2.1.292 (Claude Code)\n" };
      return { stdout: JSON.stringify({ loggedIn: true, subscriptionType: "pro" }) };
    },
    spawnFn: () =>
      createFakeChild((msg, child) => {
        if (msg.type === "user") {
          child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_sess_99" }) + "\n");
          child.stdout.write(
            JSON.stringify({
              type: "control_request",
              request_id: "cr_1",
              request: { subtype: "can_use_tool", tool_name: "Edit", input: { file_path: "/tmp/work/a.js" } }
            }) + "\n"
          );
        } else if (msg.type === "control_response") {
          controlReplies.push(msg.response.response);
          child.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "分析中" } } }) + "\n");
          child.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "改好了。" } } }) + "\n");
          child.stdout.write(JSON.stringify({ type: "result", is_error: false, session_id: "cl_sess_99", usage: { input_tokens: 50, output_tokens: 15, cache_read_input_tokens: 20 } }) + "\n");
          child.emit("close", 0, null);
        }
      })
  });

  const probe = await driver.probe();
  assert.equal(probe.ok, true);
  assert.equal(probe.models[0].id, "claude-opus-5-5");

  const rec = new RunRecording({ driverId: "claude-code", model: "claude-opus-5-5", sessionId: "s2", cwd: "/tmp/work" });
  const res = await driver.runTurn({
    recording: rec,
    sessionId: "s2",
    model: "claude-opus-5-5",
    effort: "xhigh",
    prompt: "改一下 a.js",
    cwd: "/tmp/work"
  });

  assert.equal(res.ok, true);
  assert.equal(res.threadId, "cl_sess_99");
  assert.equal(controlReplies[0].behavior, "allow");
  assert.equal(rec.usage.cacheReadTokens, 20);
  assert.ok(rec.events.some((e) => e.kind === "text-delta" && e.text === "改好了。"));

  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("ClaudeDriver：多步工具调用时上报最后一步单次上下文 usage，避免 result 累计和虚报", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-claude-ctx-"));
  const driver = new ClaudeDriver({
    getConfig: () => ({ claudeEnabled: true, claudeBin: "/bin/echo" }),
    quotaStore: new QuotaStore(dir),
    approvalBridge: new ApprovalBridge({ getConfig: () => ({ approvalMode: "workspace-auto" }) }),
    spawnFn: () =>
      createFakeChild((msg, child) => {
        if (msg.type === "user") {
          child.stdout.write(
            JSON.stringify({
              type: "assistant",
              session_id: "cl_ctx_1",
              message: {
                content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.kt" } }],
                usage: { input_tokens: 2, cache_read_input_tokens: 28000, cache_creation_input_tokens: 2000, output_tokens: 120 }
              }
            }) + "\n"
          );
          child.stdout.write(
            JSON.stringify({
              type: "assistant",
              session_id: "cl_ctx_1",
              message: {
                content: [{ type: "text", text: "已看完。" }],
                usage: { input_tokens: 3, cache_read_input_tokens: 34500, cache_creation_input_tokens: 500, output_tokens: 260 }
              }
            }) + "\n"
          );
          child.stdout.write(
            JSON.stringify({
              type: "result",
              is_error: false,
              session_id: "cl_ctx_1",
              usage: { input_tokens: 50, cache_read_input_tokens: 720000, cache_creation_input_tokens: 30000, output_tokens: 5000 }
            }) + "\n"
          );
          child.emit("close", 0, null);
        }
      })
  });

  const rec = new RunRecording({ driverId: "claude-code", model: "claude-opus-5-5", sessionId: "s_ctx", cwd: dir });
  const res = await driver.runTurn({
    recording: rec,
    sessionId: "s_ctx",
    model: "claude-opus-5-5",
    prompt: "看一下这个目录",
    cwd: dir
  });

  assert.equal(res.ok, true);
  assert.equal(rec.usage.inputTokens, 3);
  assert.equal(rec.usage.cacheReadTokens, 34500);
  assert.equal(rec.usage.cacheWriteTokens, 500);
  assert.equal(rec.usage.outputTokens, 260);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ClaudeDriver：启用 --permission-prompt-tool stdio 并在触发 session limit 时同步 5h 归零与中文提示", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-claude-limit-"));
  const quotaStore = new QuotaStore(dir);
  let capturedArgs = [];
  const driver = new ClaudeDriver({
    getConfig: () => ({ claudeEnabled: true, claudeBin: "/bin/echo" }),
    quotaStore,
    approvalBridge: new ApprovalBridge({ getConfig: () => ({ approvalMode: "workspace-auto" }) }),
    spawnFn: (_bin, args) => {
      capturedArgs = [...args];
      return createFakeChild((msg, child) => {
        if (msg.type === "user") {
          child.stdout.write(
            JSON.stringify({
              type: "result",
              is_error: true,
              session_id: "cl_limit_1",
              result: "You've hit your session limit · resets 9pm (UTC)"
            }) + "\n"
          );
          child.emit("close", 0, null);
        }
      });
    }
  });

  const rec = new RunRecording({ driverId: "claude-code", model: "claude-opus-5-5", sessionId: "s_lim", cwd: dir });
  const res = await driver.runTurn({
    recording: rec,
    sessionId: "s_lim",
    model: "claude-opus-5-5",
    prompt: "继续",
    cwd: dir
  });

  assert.equal(capturedArgs.includes("--permission-prompt-tool"), true);
  assert.equal(capturedArgs[capturedArgs.indexOf("--permission-prompt-tool") + 1], "stdio");
  assert.equal(res.ok, false);
  assert.equal(res.rateLimited, true);
  assert.match(res.error?.message || "", /5 小时额度已耗尽.*resets 9pm/);
  const pool = quotaStore.read().pools["claude-code"];
  assert.equal(pool.fiveHour, 0);
  assert.equal(pool.rateLimited, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
