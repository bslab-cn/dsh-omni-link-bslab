import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TextDecoder } from "node:util";
import {
  apply,
  ClaudeDriver,
  CodexDriver,
  parseClaudeSnapshotObject,
  QuotaStore
} from "../index.js";
import { createRotatingLogger, sliceLogTailUtf8Safe } from "../src/core/logger.js";
import {
  normalizeClaudeQuotaStaleness,
  readClaudeThreadHeader,
  resolveEncodedProjectCwd
} from "../src/drivers/claude-driver.js";

test("ClaudeDriver.listThreads 提取连字符真实 cwd、定长读头、清理摘要并仅读取前 limit 条", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omni-claude-threads-"));
  const projectsDir = path.join(tmpRoot, "projects");
  fs.mkdirSync(projectsDir, { recursive: true });
  const realHyphenDir = path.join(tmpRoot, "dsh-focus-summon");
  const realHiddenParent = path.join(tmpRoot, ".dsh", "omni-link");
  fs.mkdirSync(realHyphenDir, { recursive: true });
  fs.mkdirSync(realHiddenParent, { recursive: true });

  const now = Date.now();
  try {
    const p1 = path.join(projectsDir, "-Users-demo-dsh-muscle-go");
    fs.mkdirSync(p1, { recursive: true });
    const f1 = path.join(p1, "11111111-aaaa-bbbb-cccc-000000000001.jsonl");
    const header1 = [
      JSON.stringify({ type: "queue-operation", timestamp: "2026-12-20T00:00:00Z" }),
      JSON.stringify({ type: "user", isMeta: true, cwd: "/Users/demo/dsh-muscle-go", message: { role: "user", content: "meta 噪音" } }),
      JSON.stringify({
        type: "user",
        cwd: "/Users/demo/dsh-muscle-go",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "工具输出不应成为摘要" },
            {
              type: "text",
              text: "<system-reminder>内部提醒不要显示</system-reminder>\n  请修复\t连字符目录解析   问题，不要破坏现有测试！\n\n谢谢"
            }
          ]
        }
      })
    ].join("\n") + "\n";
    fs.writeFileSync(f1, header1 + ("x".repeat(1024 * 1024)) + "\n", "utf8");
    fs.utimesSync(f1, now / 1000, (now - 1000) / 1000);

    const encodedFallback = "-" + realHyphenDir.slice(1).split(path.sep).join("-");
    const p2 = path.join(projectsDir, encodedFallback);
    fs.mkdirSync(p2, { recursive: true });
    const f2 = path.join(p2, "22222222-aaaa-bbbb-cccc-000000000002.jsonl");
    fs.writeFileSync(f2, JSON.stringify({ type: "system", message: { role: "system", content: "init" } }) + "\n", "utf8");
    fs.utimesSync(f2, now / 1000, (now - 2000) / 1000);

    const p3 = path.join(projectsDir, "-Users-demo-dsh-omni-link");
    fs.mkdirSync(p3, { recursive: true });
    const f3 = path.join(p3, "33333333-aaaa-bbbb-cccc-000000000003.jsonl");
    const longText = "🚀" + "请检查多脑总控的会话接管与配额缓存过期标记逻辑是否完整覆盖边界情况并补充回归测试".repeat(2);
    fs.writeFileSync(
      f3,
      JSON.stringify({
        type: "user",
        cwd: "/Users/demo/dsh-omni-link",
        message: { role: "user", content: `<local-command-caveat>caveat</local-command-caveat>${longText}` }
      }) + "\n",
      "utf8"
    );
    fs.utimesSync(f3, now / 1000, (now - 3000) / 1000);

    const p4 = path.join(projectsDir, "-Users-demo-old-proj");
    fs.mkdirSync(p4, { recursive: true });
    const f4 = path.join(p4, "44444444-aaaa-bbbb-cccc-000000000004.jsonl");
    fs.writeFileSync(f4, JSON.stringify({ type: "user", cwd: "/Users/demo/old-proj", message: { role: "user", content: "old" } }) + "\n", "utf8");
    fs.utimesSync(f4, now / 1000, (now - 9000) / 1000);

    const opened = [];
    const origOpenSync = fs.openSync;
    fs.openSync = function spyOpenSync(file, ...rest) {
      opened.push(String(file));
      return origOpenSync.call(fs, file, ...rest);
    };
    const driver = new ClaudeDriver({ getConfig: () => ({ claudeEnabled: true }) });
    let list;
    try {
      list = await driver.listThreads(3, projectsDir);
    } finally {
      fs.openSync = origOpenSync;
    }

    assert.equal(list.length, 3);
    assert.equal(opened.length, 3);
    assert.equal(opened.some((p) => p.includes("44444444")), false);

    assert.equal(list[0].cwd, "/Users/demo/dsh-muscle-go");
    assert.equal(list[0].preview, "请修复 连字符目录解析 问题，不要破坏现有测试！ 谢谢");

    assert.equal(list[1].cwd, realHyphenDir);
    assert.equal(list[1].preview, "Claude 会话 22222222");

    assert.equal(list[2].cwd, "/Users/demo/dsh-omni-link");
    assert.ok(list[2].preview.endsWith("…"));
    assert.ok(Array.from(list[2].preview).length <= 60);
    assert.equal(list[2].preview.includes("local-command-caveat"), false);
    assert.equal(list[2].preview.includes("\uFFFD"), false);

    const encodedHidden = "-" + realHiddenParent.slice(1).replace("/.dsh/", "--dsh-").replace(/\//g, "-");
    assert.equal(resolveEncodedProjectCwd(encodedHidden), realHiddenParent);
    assert.equal(resolveEncodedProjectCwd("-nonexistent-path-foo-bar"), "/nonexistent/path/foo/bar");

    const fLong = path.join(tmpRoot, "long-first-line.jsonl");
    fs.writeFileSync(fLong, `{"type":"user","cwd":"/Users/demo/dsh-omni-link","message":{"content":"${"a".repeat(20_000)}"}}\n`, "utf8");
    const hdr = readClaudeThreadHeader(fLong, 16 * 1024);
    assert.equal(hdr.cwd, "/Users/demo/dsh-omni-link");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("claude-code 跨周期过期配额标记 stale: true 且不阻挡更新时间戳写入", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omni-claude-stale-"));
  try {
    const now = Date.parse("2026-12-25T10:00:00.000Z");
    const fetchedRecentButBeforeWeeklyReset = Math.floor(Date.parse("2026-12-25T09:30:00.000Z") / 1000);
    const weeklyResetJustPassed = Math.floor(Date.parse("2026-12-25T09:45:00.000Z") / 1000);
    const fiveHourFuture = Math.floor(Date.parse("2026-12-25T13:00:00.000Z") / 1000);

    const parsed = parseClaudeSnapshotObject({
      fetchedAt: fetchedRecentButBeforeWeeklyReset,
      bucket: {
        planType: "pro",
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: fiveHourFuture },
        secondary: { usedPercent: 75, windowDurationMins: 10080, resetsAt: weeklyResetJustPassed }
      }
    }, now);
    assert.equal(parsed.stale, true);
    assert.match(parsed.note, /待刷新/);

    const bothExpired = normalizeClaudeQuotaStaleness({
      key: "claude-code",
      provider: "claude-code",
      fiveHour: 40,
      fiveHourResetAt: "2026-12-25T08:00:00.000Z",
      weekly: 50,
      weeklyResetAt: "2026-12-25T09:00:00.000Z",
      stale: false,
      updatedAt: "2026-12-25T09:50:00.000Z"
    }, now);
    assert.equal(bothExpired.stale, true);

    const quotaStore = new QuotaStore(dir);
    let traySnap = {
      key: "claude-code",
      provider: "claude-code",
      family: "anthropic",
      available: true,
      fiveHour: 60,
      fiveHourResetAt: "2026-12-25T13:00:00.000Z",
      weekly: 35,
      weeklyResetAt: "2026-12-25T09:00:00.000Z",
      stale: false,
      updatedAt: "2026-12-25T08:30:00.000Z"
    };
    const driver = new ClaudeDriver({
      getConfig: () => ({ claudeEnabled: true }),
      quotaStore,
      readLocalQuotaFn: () => traySnap
    });
    const r1 = driver.refreshQuota(now);
    assert.equal(r1.stale, true);
    assert.equal(r1.weeklyExpired, true);
    assert.equal(quotaStore.read().pools["claude-code"].stale, true);

    traySnap = {
      key: "claude-code",
      provider: "claude-code",
      family: "anthropic",
      available: true,
      fiveHour: 95,
      fiveHourResetAt: "2026-12-25T14:50:00.000Z",
      weekly: 98,
      weeklyResetAt: "2027-01-01T09:00:00.000Z",
      stale: false,
      updatedAt: "2026-12-25T09:55:00.000Z"
    };
    const r2 = driver.refreshQuota(now);
    assert.equal(r2.stale, false);
    assert.equal(r2.weekly, 98);
    assert.equal(quotaStore.read().pools["claude-code"].weekly, 98);

    quotaStore.setPool("claude-code", {
      key: "claude-code",
      provider: "claude-code",
      available: true,
      fiveHour: 50,
      fiveHourResetAt: "2026-12-25T13:00:00.000Z",
      weekly: 20,
      weeklyResetAt: "2026-12-25T09:00:00.000Z",
      stale: false,
      updatedAt: "2026-12-25T08:00:00.000Z"
    });
    traySnap = null;
    const r3 = driver.refreshQuota(now);
    assert.equal(r3.stale, true);
    assert.equal(quotaStore.read().pools["claude-code"].stale, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("轮询定时器具备单飞互斥锁且在卸载后立即跳过", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omni-poll-mutex-"));
  const origRefresh = CodexDriver.prototype.refreshQuota;
  let calls = 0;
  let resolvePending = null;
  CodexDriver.prototype.refreshQuota = function () {
    calls += 1;
    return new Promise((resolve) => {
      resolvePending = resolve;
    });
  };
  const disposers = [];
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  try {
    apply(
      {
        llm: { registerAdapter: () => ({ dispose() {} }), listProviders: () => [] },
        commands: { register: () => ({ dispose() {} }) },
        effect: (fn) => disposers.push(fn())
      },
      {
        stateDir: dir,
        quotaPollIntervalMs: 15_000,
        codexEnabled: false,
        claudeEnabled: false
      }
    );

    t.mock.timers.tick(15_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);

    t.mock.timers.tick(15_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);

    resolvePending(null);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    t.mock.timers.tick(15_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 2);

    for (const d of disposers) { try { d?.(); } catch {} }
    resolvePending(null);
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(30_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 2);
  } finally {
    CodexDriver.prototype.refreshQuota = origRefresh;
    for (const d of disposers) { try { d?.(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UTF-8 中文日志按字符与换行边界安全轮转，且单测默认不脏写仓库 runtime.log", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omni-logger-utf8-"));
  const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
  try {
    const lines = Array.from({ length: 40 }, (_, i) => `[2026-12-25T00:00:${String(i).padStart(2, "0")}.000Z] 中文日志消息第${i}条：校验多字节安全截断`).join("\n") + "\n";
    const fullBuf = Buffer.from(lines, "utf8");
    const cutOffsets = [100, 101, 102, 103, 104, 105];
    for (const keep of cutOffsets) {
      const sliced = sliceLogTailUtf8Safe(fullBuf, keep, 4096);
      const decoded = fatalDecoder.decode(sliced);
      assert.equal(decoded.includes("\uFFFD"), false);
      assert.ok(decoded.startsWith("[2026-12-25T"), `应从完整新行开始，实际: ${decoded.slice(0, 32)}`);
    }

    const hugeLine = Buffer.from("汉字测试".repeat(3000), "utf8");
    for (const keep of [500, 501, 502]) {
      const sliced = sliceLogTailUtf8Safe(hugeLine, keep, 16);
      const decoded = fatalDecoder.decode(sliced);
      assert.equal(decoded.includes("\uFFFD"), false);
    }

    const tmpLog = path.join(tmpDir, "runtime.log");
    const logger = createRotatingLogger(tmpLog, { maxBytes: 1200, keepTailBytes: 500, checkEvery: 1 });
    for (let i = 0; i < 30; i += 1) {
      logger(`记录中文状态事件_${i}`, { 详情: "独立订阅配额同步完成", 编号: i });
    }
    const finalBuf = fs.readFileSync(tmpLog);
    const finalText = fatalDecoder.decode(finalBuf);
    assert.ok(finalText.startsWith("[20"), `轮转后首行应完整，实际: ${finalText.slice(0, 40)}`);
    assert.ok(finalText.endsWith("\n"));
    assert.ok(finalBuf.length <= 1200);

    const fakeRepoRuntimeLog = path.join(process.cwd(), "nonexistent-sub-dir-check", "runtime.log");
    const suppressedLogger = createRotatingLogger(fakeRepoRuntimeLog);
    suppressedLogger("不应写入");
    assert.equal(fs.existsSync(fakeRepoRuntimeLog), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
