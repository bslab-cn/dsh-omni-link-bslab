import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  apply,
  buildOmniPanelData,
  buildOmniPanelView,
  buildOmniStripData,
  ClaudeDriver,
  CONTROL_API_PATH,
  DriverRegistry,
  LedgerStore,
  pruneAndRankClaudeModels,
  pruneAndRankCodexModels,
  QuotaStore,
  registerOmniDshGoNative,
  SessionStore,
  SlotsStore
} from "../index.js";

test("DSH Go v1 manifest、原生手机面板交互与桌面 client.js 槽位加载", async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dshGo?.v, 1);
  assert.equal(pkg.exports?.["./client"], "./client.js");
  assert.ok(pkg.dshGo.contributes.panels.some((p) => p.id === "omni-panel"));
  assert.ok(!pkg.dshGo.contributes["composer.actions"].some((a) => a.id === "omni-xreview"));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-native-"));
  try {
    const slotsStore = new SlotsStore(dir);
    const quotaStore = new QuotaStore(dir);
    quotaStore.setPool("codex", { key: "codex", provider: "codex", family: "openai", weekly: 87, fiveHour: null, available: true, note: "套餐 prolite" });
    quotaStore.setPool("claude-code", { key: "claude-code", provider: "claude-code", family: "anthropic", weekly: 95, fiveHour: 100, available: true });
    const sessions = new SessionStore(dir);
    sessions.setBinding("s_mobile", "codex", { threadId: "thr_1", model: "gpt-6.3-astra" });
    const ledger = new LedgerStore(dir);
    ledger.recordRun({ driverId: "codex", model: "gpt-6.3-astra", ok: true, durationMs: 1200, inputTokens: 800, outputTokens: 200 });

    const registry = new DriverRegistry();
    registry.register({
      id: "codex",
      displayName: "Codex (官方应用服务)",
      family: "openai",
      probe: async () => ({ installed: true, loggedIn: true, ok: true, models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }] })
    });
    registry.register({
      id: "claude-code",
      displayName: "Claude Code (独立订阅)",
      family: "anthropic",
      probe: async () => ({ installed: true, loggedIn: true, ok: true, models: [{ id: "claude-sonnet-5-5", name: "Sonnet 5.5" }] })
    });
    await registry.probeAll();

    const cfg = { approvalMode: "workspace-auto" };
    let tier = "priority";
    const codexDriver = {
      getServiceTier: () => tier,
      setServiceTier: (v) => { tier = v; return tier; }
    };

    const strip = buildOmniStripData({ registry, quotaStore }, "zh-CN");
    assert.match(strip.text, /Codex87%/);
    assert.match(strip.text, /Claude95%/);
    assert.ok([...strip.text].length <= 24);

    const view = buildOmniPanelView("zh-CN");
    assert.equal(view.type, "stack");

    const data = buildOmniPanelData({ registry, slotsStore, quotaStore, ledger, sessions, codexDriver, getConfig: () => cfg }, "zh-CN", "s_mobile");
    assert.equal(data.onlineDisplay, "2/2");
    assert.equal(data.runsDisplay, "1");

    const strips = new Map();
    const panels = new Map();
    const fakeCtx = {
      inject(deps, cb) {
        if (deps.includes("dshGo")) {
          cb({
            dshGo: {
              strip: (id, fn) => { strips.set(id, fn); return () => strips.delete(id); },
              panel: (id, def) => { panels.set(id, def); return () => panels.delete(id); }
            }
          });
        }
      },
      effect() {}
    };
    const bridge = registerOmniDshGoNative(fakeCtx, {
      registry,
      slotsStore,
      quotaStore,
      ledger,
      sessions,
      codexDriver,
      getConfig: () => cfg,
      setRuntimeOverride: (k, v) => { cfg[k] = v; }
    });

    const p = panels.get("omni-panel");
    assert.ok(p);
    const rRank = p.actions["select-rank"]({ sessionId: "s_mobile" }, { value: "claude", locale: "zh-CN" });
    assert.equal(slotsStore.read().ranking[0], "claude-code");
    assert.match(rRank.toast, /claude-code/);

    p.actions["select-mode"]({ sessionId: "s_mobile" }, { value: "strict", locale: "zh-CN" });
    assert.equal(cfg.approvalMode, "strict");

    p.actions["toggle-tier"]({ sessionId: "s_mobile" }, { locale: "zh-CN" });
    assert.equal(tier, "default");

    await p.actions["probe-now"]({ sessionId: "s_mobile" }, { locale: "zh-CN" });
    p.actions["clear-binding"]({ sessionId: "s_mobile" }, { locale: "zh-CN" });
    assert.equal(sessions.getBinding("s_mobile", "codex"), null);
    bridge.dispose();

    // 验证 client.js 通过 __ModuleLoader__ 正常注册桌面槽位
    const clientCode = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
    let loaded = null;
    const fakeDoc = {
      head: { appendChild() {} },
      documentElement: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: "", textContent: "" }),
      body: null
    };
    vm.runInNewContext(clientCode, {
      window: { __ModuleLoader__: { load(def) { loaded = def; } } },
      document: fakeDoc,
      console
    });
    assert.equal(loaded.id, "dsh-omni-link-bslab");
    const slots = [];
    const exportsObj = {};
    const mod = loaded.factory(
      (id) => (id === "react" ? { createElement: () => null, Fragment: "F", useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({}), useCallback: (f) => f } : null),
      exportsObj,
      { exports: exportsObj }
    );
    mod.apply({
      slots: {
        inject: (_name, fn) => fn(),
        register: (meta, comp) => { slots.push({ meta, comp }); return () => {}; }
      }
    });
    assert.equal(slots.length, 1);
    assert.equal(slots[0].meta.id, "dsh-omni-control-pill");
    const requireOnly = loaded.factory(() => null);
    assert.equal(requireOnly.name, "dsh-omni-link-bslab-client");
    assert.equal(typeof requireOnly.apply, "function");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Omni DSH Go 桥替换后清理旧服务并重新挂载", () => {
  let callback; let clean;
  const ctx = { inject(_deps, fn) { callback = fn; }, effect(fn) { clean = fn(); } };
  const bridge = registerOmniDshGoNative(ctx, {});
  const service = () => { const panels = new Set(); return { panels, panel(id) { panels.add(id); return () => panels.delete(id); }, strip() { return () => {}; } }; };
  const a = service(); const b = service();
  callback({ dshGo: a }); assert.ok(a.panels.has("omni-panel"));
  callback({ dshGo: b }); assert.equal(a.panels.size, 0); assert.ok(b.panels.has("omni-panel"));
  callback({ dshGo: b }); assert.equal(b.panels.size, 1);
  clean(); bridge.dispose(); assert.equal(b.panels.size, 0);
});

test("HTTP控制路由通过 webServer.register 挂载受401守卫、Claude refreshQuota 防陈旧倒灌", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-omni-ctrl-"));
  try {
    const quotaStore = new QuotaStore(dir);
    const newerIso = new Date(Date.now()).toISOString();
    const olderIso = new Date(Date.now() - 30 * 60_000).toISOString();
    quotaStore.setPool("claude-code", { key: "claude-code", provider: "claude-code", family: "anthropic", weekly: 82, fiveHour: 90, updatedAt: newerIso });
    const cd = new ClaudeDriver({
      getConfig: () => ({ claudeEnabled: true }),
      quotaStore,
      readLocalQuotaFn: () => ({ key: "claude-code", provider: "claude-code", family: "anthropic", weekly: 99, fiveHour: 100, updatedAt: olderIso })
    });
    cd.refreshQuota();
    assert.equal(quotaStore.read().pools["claude-code"].weekly, 82);

    const registeredRoutes = [];
    let rejection = 401;
    const effects = [];
    apply(
      {
        llm: { registerAdapter: () => ({ dispose() {} }), listProviders: () => [] },
        commands: { register: () => ({ dispose() {} }) },
        inject(deps, cb) {
          if (deps.includes("webServer") && deps.includes("connection")) {
            cb({
              webServer: { register: (r) => { registeredRoutes.push(r); return () => {}; } },
              connection: { requestRejection: () => rejection },
              effect: (fn) => effects.push(fn())
            });
          }
        },
        effect: (fn) => effects.push(fn())
      },
      { stateDir: dir, codexEnabled: false, claudeEnabled: false }
    );

    const ctrlRoute = registeredRoutes.find((r) => r.path === CONTROL_API_PATH);
    assert.ok(ctrlRoute);

    const invoke = (method, bodyObj = null, peer = undefined) => new Promise((resolve) => {
      const req = new EventEmitter();
      req.method = method;
      req.url = CONTROL_API_PATH;
      let status = 0;
      let raw = "";
      const res = {
        writeHead(s) { status = s; },
        end(c = "") { raw += String(c); resolve({ status, raw }); }
      };
      ctrlRoute.handler(req, res, peer);
      if (bodyObj !== null) {
        setImmediate(() => {
          req.emit("data", Buffer.from(JSON.stringify(bodyObj)));
          req.emit("end");
        });
      }
    });

    assert.equal((await invoke("GET")).status, 401);
    const peerAuthed = await invoke("GET", null, { signal: { aborted: false } });
    assert.equal(peerAuthed.status, 200);
    assert.equal(JSON.parse(peerAuthed.raw).ok, true);
    assert.equal((await invoke("GET", null, { signal: { aborted: true } })).status, 401);

    rejection = undefined;
    const authedPost = await invoke("POST", { action: "rank", value: "claude" });
    assert.equal(authedPost.status, 200);
    assert.equal(JSON.parse(authedPost.raw).ranking[0], "claude-code");

    const modePost = await invoke("POST", { action: "mode", value: "strict" });
    assert.equal(modePost.status, 200);
    assert.equal(JSON.parse(modePost.raw).approvalMode, "strict");

    for (const d of effects) { try { d?.(); } catch {} }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex 与 Claude 模型目录语义版本自动精简，只保留各档最新代际", () => {
  const rawClaude = [
    { id: "claude-sonnet-4-5", name: "Sonnet 4.5" },
    { id: "claude-opus-4-6", name: "Opus 4.6" },
    { id: "claude-opus-5-5", name: "Opus 5.5" },
    { id: "claude-opus-5-5-fast", name: "Opus 5.5 Fast" },
    { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
    { id: "claude-haiku-4-5", name: "Haiku 4.5" },
    { id: "claude-haiku-5-1", name: "Haiku 5.1" },
    { id: "claude-opus-6-0", name: "Opus 6.0" }
  ];
  const prunedClaude = pruneAndRankClaudeModels(rawClaude, { showLegacyModels: false });
  assert.deepEqual(
    prunedClaude.map((m) => m.id),
    ["claude-opus-6-0", "claude-sonnet-5-5", "claude-haiku-5-1"]
  );

  const rawCodex = [
    { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
    { id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { id: "gpt-6.4-astra", name: "GPT-6.4 Astra" }
  ];
  const prunedCodex = pruneAndRankCodexModels(rawCodex, { showLegacyModels: false });
  assert.equal(prunedCodex[0].id, "gpt-6.4-astra");
  assert.ok(!prunedCodex.some((m) => m.id === "gpt-6.3-astra"));
  assert.ok(prunedCodex.some((m) => m.id === "gpt-6.2-sol"));
});
