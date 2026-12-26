import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeConfig, SlotsStore, writeJsonAtomic } from "./src/core/config.js";
import {
  buildDeterministicRelayCard,
  buildWorkspaceAndFootprintDigest,
  collectWorkspaceSnapshot,
  extractMessagesFootprint,
  extractSessionRelayFacts,
  formatFootprintLines,
  summarizeRecordingFootprint
} from "./src/core/handoff.js";
import { LedgerStore } from "./src/core/ledger.js";
import { createRotatingLogger } from "./src/core/logger.js";
import {
  parseClaudeSnapshotObject,
  parseCodexRateLimits,
  QuotaStore
} from "./src/core/quota-store.js";
import { DriverRegistry } from "./src/core/registry.js";
import { RunRecording, RunRegistry } from "./src/core/run-recording.js";
import { evaluateSafetyAction, normalizeShellForInspection, resolveCanonicalPath } from "./src/core/safety-gate.js";
import { SessionStore } from "./src/core/session-store.js";
import { WorkspaceLockManager } from "./src/core/workspace-lock.js";
import { ClaudeDriver, pruneAndRankClaudeModels, readLocalClaudeModelCatalog } from "./src/drivers/claude-driver.js";
import { CodexDriver, pruneAndRankCodexModels } from "./src/drivers/codex-driver.js";
import { ApprovalBridge } from "./src/host/approval-bridge.js";
import { createOmniCommandDefinition } from "./src/host/commands.js";
import { buildOmniPanelData, buildOmniPanelView, buildOmniStripData, registerOmniDshGoNative } from "./src/host/dsh-go-native.js";
import { createCodexMediaInterceptor } from "./src/host/media-input.js";
import { defineOmniMirrorTool } from "./src/host/mirror-tool.js";
import { OmniAdapter } from "./src/host/omni-adapter.js";

export const name = "dsh-omni-link-bslab";
export const inject = ["llm", "commands"];
export const CONTROL_API_PATH = "/api/dsh-omni-link-bslab/control";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_LOG_PATH = path.join(__dirname, "runtime.log");

export {
  normalizeConfig,
  writeJsonAtomic,
  SlotsStore,
  QuotaStore,
  parseCodexRateLimits,
  parseClaudeSnapshotObject,
  SessionStore,
  LedgerStore,
  RunRecording,
  RunRegistry,
  WorkspaceLockManager,
  DriverRegistry,
  evaluateSafetyAction,
  normalizeShellForInspection,
  resolveCanonicalPath,
  CodexDriver,
  pruneAndRankCodexModels,
  ClaudeDriver,
  pruneAndRankClaudeModels,
  readLocalClaudeModelCatalog,
  ApprovalBridge,
  OmniAdapter,
  defineOmniMirrorTool,
  createOmniCommandDefinition,
  collectWorkspaceSnapshot,
  summarizeRecordingFootprint,
  extractMessagesFootprint,
  formatFootprintLines,
  buildWorkspaceAndFootprintDigest,
  extractSessionRelayFacts,
  buildDeterministicRelayCard,
  buildOmniStripData,
  buildOmniPanelData,
  buildOmniPanelView,
  registerOmniDshGoNative
};

function optionalService(ctx, serviceName) {
  try {
    return ctx?.get?.(serviceName) ?? ctx?.[serviceName];
  } catch {
    return undefined;
  }
}

function checkConnectionRejection(connection, req) {
  if (!connection) return 401;
  if (typeof connection.requestRejection === "function") return connection.requestRejection(req);
  if (typeof connection.admit === "function") {
    const adm = connection.admit(req);
    return adm && "rejection" in adm ? adm.rejection : undefined;
  }
  return 401;
}

function guardRoute(connection, handler) {
  return (req, res, peer) => {
    const preAdmitted = Boolean(peer && typeof peer === "object" && !peer.signal?.aborted);
    if (!preAdmitted) {
      const rej = checkConnectionRejection(connection, req);
      if (rej !== undefined) {
        res.writeHead(rej, {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store"
        });
        res.end(rej === 401 ? "unauthorized" : "forbidden");
        return;
      }
    }
    return handler(req, res, peer);
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const s = Buffer.concat(chunks).toString("utf8").trim();
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { reject(new Error("invalid JSON")); }
    });
    req.on("error", reject);
  });
}

export function apply(ctx, entryConfig = {}) {
  const baseCfg = normalizeConfig(entryConfig);
  const runtimeOverrides = {};
  const getConfig = () => ({ ...baseCfg, ...runtimeOverrides });
  const setRuntimeOverride = (keyOrPatch, value) => {
    if (keyOrPatch && typeof keyOrPatch === "object") {
      Object.assign(runtimeOverrides, keyOrPatch);
    } else if (typeof keyOrPatch === "string" && keyOrPatch) {
      runtimeOverrides[keyOrPatch] = value;
    }
  };

  const log = createRotatingLogger(RUNTIME_LOG_PATH, { skipInTest: true });
  const stateDir = baseCfg.stateDir;
  const slotsStore = new SlotsStore(stateDir);
  const quotaStore = new QuotaStore(stateDir);
  const sessions = new SessionStore(stateDir);
  const ledger = new LedgerStore(stateDir);
  const runs = new RunRegistry(baseCfg.maxRecordedRuns);
  const workspaceLock = new WorkspaceLockManager();

  const resolveAgent = (sessionId) => {
    try {
      const agentsSvc = optionalService(ctx, "agents");
      return agentsSvc?.get?.(sessionId);
    } catch {
      return undefined;
    }
  };

  const sessionCwd = (sessionId) => {
    try {
      const agent = resolveAgent(sessionId);
      const fromAgent = agent?.session?.header?.cwd || agent?.session?.cwd || agent?.cwd;
      if (typeof fromAgent === "string" && fromAgent.trim()) return fromAgent.trim();
      const sessionsSvc = optionalService(ctx, "sessions");
      const s = sessionsSvc?.get?.(sessionId);
      const cwd = s?.header?.cwd || s?.cwd || s?.workspace || s?.workingDirectory;
      return typeof cwd === "string" && cwd.trim() ? cwd.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const readImage = async (ref, signal) => {
    const attSvc = optionalService(ctx, "attachments");
    if (attSvc && typeof attSvc.readImage === "function") {
      const res = await attSvc.readImage(ref, signal);
      if (res?.data instanceof Uint8Array || Buffer.isBuffer(res?.data)) return res;
      if (Buffer.isBuffer(res) || res instanceof Uint8Array) return res;
      if (res?.bytes) return Buffer.from(res.bytes);
      return res;
    }
    if (attSvc && typeof attSvc.read === "function") {
      const res = await attSvc.read(ref, signal);
      if (Buffer.isBuffer(res) || res instanceof Uint8Array) return Buffer.from(res);
      if (res?.data instanceof Uint8Array || Buffer.isBuffer(res?.data)) return Buffer.from(res.data);
      if (res?.bytes) return Buffer.from(res.bytes);
    }
    if (ref?.bytes) return Buffer.from(ref.bytes);
    return null;
  };

  const mediaInterceptor = createCodexMediaInterceptor({ log });
  const disposeMediaInterceptor = mediaInterceptor.register(ctx);

  const approvalBridge = new ApprovalBridge({
    getConfig,
    getUserQuestions: () => optionalService(ctx, "userQuestions"),
    resolveAgent,
    log
  });

  let adapterHandle = null;
  let pluginDisposing = false;
  let mirrorRegistered = false;

  const syncAdapterRoutes = (onlineIds) => {
    if (pluginDisposing || !getConfig().enabled) return;
    const routes = Array.isArray(onlineIds) ? onlineIds : registry.listOnlineIds();
    try {
      if (routes.length === 0) {
        if (adapterHandle) {
          if (typeof adapterHandle.replace === "function") adapterHandle.replace([]);
          else {
            adapterHandle.dispose?.();
            adapterHandle = null;
          }
        }
        return;
      }
      if (!adapterHandle) {
        adapterHandle = ctx.llm.registerAdapter(routes, adapter) ?? {};
        log("registered omni routes", { routes });
      } else if (typeof adapterHandle.replace === "function") {
        adapterHandle.replace(routes);
        log("updated omni routes", { routes });
      }
    } catch (err) {
      log("syncAdapterRoutes failed", { error: String(err) });
    }
  };

  const registry = new DriverRegistry({
    log,
    onTopologyChange: (onlineIds) => syncAdapterRoutes(onlineIds)
  });

  const codexDriver = new CodexDriver({
    getConfig,
    quotaStore,
    approvalBridge,
    log
  });
  const claudeDriver = new ClaudeDriver({
    getConfig,
    quotaStore,
    approvalBridge,
    log
  });
  registry.register(codexDriver);
  registry.register(claudeDriver);

  const adapter = new OmniAdapter({
    registry,
    runs,
    sessions,
    ledger,
    workspaceLock,
    getConfig,
    sessionCwd,
    readImage,
    quotaStore,
    mediaInterceptor,
    getAttachments: () => optionalService(ctx, "attachments"),
    isMirrorToolAvailable: () => !pluginDisposing && mirrorRegistered,
    log
  });

  const buildControlPayload = (sessionId = "", message = "") => {
    const cfg = getConfig();
    const pools = quotaStore.read().pools || {};
    const states = registry.listStates().map((s) => {
      const p = pools[s.id];
      return {
        id: s.id,
        displayName: s.displayName,
        family: s.family,
        status: s.status,
        version: s.version,
        reason: s.reason,
        modelCount: s.models.length,
        weekly: typeof p?.weekly === "number" ? p.weekly : null,
        fiveHour: typeof p?.fiveHour === "number" ? p.fiveHour : null,
        note: p?.note || ""
      };
    });
    const slots = slotsStore.read();
    const report = ledger.getMonthReport();
    return {
      ok: true,
      ...(message ? { message } : {}),
      drivers: states,
      ranking: slots.ranking || [],
      approvalMode: cfg.approvalMode,
      codexServiceTier: codexDriver.getServiceTier() || cfg.codexServiceTier || "default",
      ledgerSummary: report?.summary || { totalRuns: 0, okRuns: 0, errorRuns: 0, rateLimits: 0 },
      sessionSummary: sessionId ? sessions.getSessionSummary(sessionId) : null
    };
  };

  let omniGoBridge = { notifyChange: () => {}, dispose: () => {} };

  const emitProvidersChangedSafe = () => {
    try {
      ctx.emit?.("llm/providers-changed");
    } catch {}
    try {
      omniGoBridge.notifyChange();
    } catch {}
  };

  // 1. 挂载 `omni_tool` 原生工具卡片镜像
  if (typeof ctx.inject === "function") {
    ctx.inject(["tools"], (innerCtx) => {
      const disposers = [];
      try {
        const mirrorHandle = innerCtx.tools.register(defineOmniMirrorTool({ runs }));
        mirrorRegistered = true;
        disposers.push(() => { mirrorRegistered = false; mirrorHandle?.dispose?.(); });
        log("registered omni_tool mirror");
      } catch (err) {
        log("omni_tool registration skipped", { error: String(err) });
      }
      innerCtx.effect(() => () => {
        for (const d of disposers) { try { d(); } catch {} }
      });
    });

    // 2. 受 DSH 连接准入守卫保护的 HTTP 控制路由
    ctx.inject(["webServer", "connection"], (innerCtx) => {
      const ws = optionalService(innerCtx, "webServer") ?? optionalService(ctx, "webServer");
      const conn = optionalService(innerCtx, "connection") ?? optionalService(ctx, "connection");
      if (!ws || !conn) return;
      const mountExact = (routePath, handler) => {
        const guarded = guardRoute(conn, handler);
        if (typeof ws.register === "function") {
          return ws.register({ kind: "exact", path: routePath, handler: guarded });
        }
        if (typeof ws.route === "function") {
          return ws.route({ kind: "exact", path: routePath }, guarded);
        }
        return null;
      };
      const d = mountExact(CONTROL_API_PATH, async (req, res) => {
        const method = String(req.method || "GET").toUpperCase();
        if (method === "GET") {
          const u = new URL(req.url || CONTROL_API_PATH, "http://127.0.0.1");
          const sid = String(u.searchParams.get("sessionId") || "").trim();
          sendJson(res, 200, buildControlPayload(sid));
          return;
        }
        if (method === "POST") {
          try {
            const body = await readJsonBody(req);
            const action = String(body?.action || "").trim().toLowerCase();
            const sid = String(body?.sessionId || "").trim();
            let message = "已更新";
            if (action === "probe") {
              await registry.probeAll({ force: true });
              syncAdapterRoutes();
              emitProvidersChangedSafe();
              message = "驱动状态与余量已刷新";
            } else if (action === "rank") {
              const presets = {
                codex: ["codex", "claude-code"],
                claude: ["claude-code", "codex"]
              };
              const target = Array.isArray(body?.value) ? body.value : presets[String(body?.value || "").toLowerCase()];
              if (!target) return sendJson(res, 400, { ok: false, error: "无效顺位参数" });
              slotsStore.setRanking(target);
              emitProvidersChangedSafe();
              message = `已切换顺位：${target[0]} 优先`;
            } else if (action === "mode") {
              const mode = String(body?.value || "").trim().toLowerCase();
              if (!["workspace-auto", "strict", "auto-safe"].includes(mode)) {
                return sendJson(res, 400, { ok: false, error: "无效审批模式" });
              }
              setRuntimeOverride("approvalMode", mode);
              emitProvidersChangedSafe();
              message = `审批模式已切换为 ${mode}`;
            } else if (action === "tier") {
              const nextTier = codexDriver.setServiceTier(String(body?.value || "default"));
              emitProvidersChangedSafe();
              message = nextTier === "priority" ? "Codex 2倍速优先通道已开启" : "Codex 已切标准通道";
            } else if (action === "clear") {
              if (sid) sessions.clearBinding(sid);
              emitProvidersChangedSafe();
              message = sid ? "已解绑当前会话的旧外部线程" : "未识别到当前会话";
            } else {
              return sendJson(res, 400, { ok: false, error: `未知动作：${action}` });
            }
            sendJson(res, 200, buildControlPayload(sid, message));
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        sendJson(res, 405, { ok: false, error: "method not allowed" });
      });
      log("mounted guarded HTTP control route", { path: CONTROL_API_PATH });
      innerCtx.effect(() => () => {
        try { typeof d === "function" ? d() : d?.dispose?.(); } catch {}
      });
    });
  }

  const getHostSessionSnapshot = (sid, invocation) => {
    try {
      const hostSession = invocation?.session ?? invocation?.agent?.session ?? (sid ? optionalService(ctx, "sessions")?.get?.(sid) : null);
      if (!hostSession || typeof hostSession !== "object") {
        return { events: [], messages: [], cwd: (sid && sessionCwd(sid)) || baseCfg.defaultWorkspaceRoot || "" };
      }
      const events = typeof hostSession.snapshotEvents === "function" ? hostSession.snapshotEvents() : [];
      const messages = Array.isArray(hostSession.messages) ? hostSession.messages : [];
      const cwd = hostSession.header?.cwd || hostSession.cwd || hostSession.workspace || hostSession.workingDirectory || (sid && sessionCwd(sid)) || baseCfg.defaultWorkspaceRoot || "";
      return {
        events: Array.isArray(events) ? events : [],
        messages,
        cwd: typeof cwd === "string" ? cwd.trim() : ""
      };
    } catch {
      return { events: [], messages: [], cwd: (sid && sessionCwd(sid)) || baseCfg.defaultWorkspaceRoot || "" };
    }
  };

  // 3. 注册 /omni 总控命令
  try {
    ctx.commands.register(createOmniCommandDefinition({
      registry,
      slotsStore,
      quotaStore,
      sessions,
      ledger,
      getConfig,
      setRuntimeOverride,
      codexDriver,
      claudeDriver,
      syncAdapters: () => syncAdapterRoutes(),
      getHostSessionSnapshot,
      log
    }));
  } catch (err) {
    log("command /omni registration failed", { error: String(err) });
  }

  // 3.5 挂载 DSH Go 原生手机控制面板（纯桌面宿主自动静默忽略）
  omniGoBridge = registerOmniDshGoNative(ctx, {
    registry,
    slotsStore,
    quotaStore,
    ledger,
    sessions,
    codexDriver,
    getConfig,
    setRuntimeOverride,
    syncAdapters: () => syncAdapterRoutes(),
    log
  });

  // 4. 延迟非阻塞启动活体探测与定期静默巡检
  const bootTimer = setTimeout(() => {
    if (pluginDisposing || !getConfig().enabled) return;
    sessions.sweepOldMedia();
    void registry.probeAll().catch((err) => log("boot probe error", { error: String(err) }));
  }, 1_500);
  bootTimer.unref?.();

  let pollInFlight = false;
  const pollTimer = setInterval(async () => {
    if (pluginDisposing || pollInFlight || !getConfig().enabled) return;
    pollInFlight = true;
    try {
      const beforeSnap = JSON.stringify(quotaStore.read().pools || {});
      try { claudeDriver.refreshQuota(); } catch {}
      if (runs.activeCount() === 0) {
        if (pluginDisposing) return;
        try { await codexDriver.refreshQuota(); } catch {}
        if (pluginDisposing) return;
        try { await registry.recoverTrippedDrivers(); } catch {}
      }
      if (pluginDisposing) return;
      const afterSnap = JSON.stringify(quotaStore.read().pools || {});
      if (afterSnap !== beforeSnap) emitProvidersChangedSafe();
    } finally {
      pollInFlight = false;
    }
  }, baseCfg.quotaPollIntervalMs);
  pollTimer.unref?.();

  ctx.effect(() => () => {
    pluginDisposing = true;
    clearTimeout(bootTimer);
    clearInterval(pollTimer);
    try { disposeMediaInterceptor?.(); } catch {}
    try { adapterHandle?.dispose?.(); } catch {}
    adapterHandle = null;
    omniGoBridge.dispose();
    void registry.disposeAll();
  });
}
