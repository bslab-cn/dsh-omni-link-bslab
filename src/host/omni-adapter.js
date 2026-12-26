import {
  buildWorkspaceAndFootprintDigest,
  summarizeRecordingFootprint
} from "../core/handoff.js";
import { filterHostSupportedModalities, isAbortError } from "../core/media-input.js";
import {
  buildColdStartTranscriptContext,
  deriveDeterministicSessionTitle,
  detectMirrorContinuation,
  extractLatestUserTurn,
  isPureSystemReminderMessage,
  isSessionTitleRequest,
  MIRROR_TOOL_NAME
} from "../core/prompt-utils.js";
import { RunRecording } from "../core/run-recording.js";
import {
  extractCleanedUserText,
  matchCapturedMediaTurn,
  prepareTurnMedia,
  readImageBytes
} from "./media-input.js";

/**
 * 零成本、无状态自动起标题旁路：
 * - 绝不触碰主会话 activeRec、workspaceLock 或 sessions.setBinding；
 * - 直接使用本地确定性标题提炼器（0 Token / 0 网络 / 0 延迟）。
 */
export async function* streamZeroCostSessionTitle({ options = {}, log = () => {} }) {
  const signal = options?.signal;
  if (signal?.aborted) {
    yield {
      type: "finish",
      reason: { kind: "aborted", failure: { code: "ABORTED", message: "标题生成已取消" } }
    };
    return;
  }

  const title = deriveDeterministicSessionTitle(options);

  log("session-title resolved deterministically", {
    sessionId: String(options?.sessionId || ""),
    title
  });

  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: title };
  yield { type: "block-end", index: 0, block: { type: "text", text: title } };
  yield { type: "finish", reason: { kind: "stop" } };
}

let LlmAdapterBase = class {};
let LlmErrorCtor = class extends Error {
  constructor(message, code = "ERROR") {
    super(message);
    this.code = code;
  }
};

try {
  const mod = await import("@deepseek-ai/dsh-llm");
  if (typeof mod?.LlmAdapter === "function") LlmAdapterBase = mod.LlmAdapter;
  if (typeof mod?.LlmError === "function") LlmErrorCtor = mod.LlmError;
} catch {
  // 单元测试或脱离宿主环境降级基类
}

export function isLlmAdapterBaseLoaded() {
  return LlmAdapterBase !== Object.getPrototypeOf(class {});
}

/**
 * 通用多路由 LlmAdapter（OmniAdapter）：
 * - 按 DriverRegistry 活体探测结果动态承接所有在线驱动卡（codex / claude-code）；
 * - 完整实现 providerInfo / listModels / resolveModel / prepareCall / stream；
 * - 支持 Codex 原生全模态媒体拦截、安全校验、转码暂存与自动清理；
 * - 支持 `omni_tool` 原生工具卡片镜像 span 切分与回放续接（含 <system-reminder> 尾保护）；
 * - 内置同会话单飞互斥锁、工作区写入并发提醒与纯本地月度战绩记账。
 */
export class OmniAdapter extends LlmAdapterBase {
  constructor({
    registry,
    runs,
    sessions,
    ledger,
    workspaceLock,
    getConfig,
    sessionCwd,
    readImage,
    quotaStore = null,
    mediaInterceptor = null,
    getAttachments = null,
    ffmpegSpawnFn = undefined,
    isMirrorToolAvailable = () => false,
    log = () => {}
  }) {
    super();
    this.registry = registry;
    this.runs = runs;
    this.sessions = sessions;
    this.ledger = ledger;
    this.workspaceLock = workspaceLock;
    this.getConfig = getConfig;
    this.sessionCwd = sessionCwd;
    this.readImage = readImage;
    this.quotaStore = quotaStore;
    this.mediaInterceptor = mediaInterceptor;
    this.getAttachments = getAttachments;
    this.ffmpegSpawnFn = ffmpegSpawnFn;
    this.isMirrorToolAvailable = isMirrorToolAvailable;
    this.log = log;
    this._lastClaudeQuotaRefreshAt = 0;
    this.sessionGenerations = new Map();
  }

  #maybeRefreshClaudeQuota() {
    const now = Date.now();
    if (now - this._lastClaudeQuotaRefreshAt < 60_000) return;
    this._lastClaudeQuotaRefreshAt = now;
    try {
      this.registry?.get?.("claude-code")?.refreshQuota?.();
    } catch {}
  }

  #formatPoolQuotaSuffix(provider) {
    if (provider === "claude-code") {
      this.#maybeRefreshClaudeQuota();
    }
    const snap = this.quotaStore?.read?.()?.pools?.[provider];
    if (!snap || snap.available === false) return "";
    const now = Date.now();
    const fiveHourResetPassed = Boolean(snap.fiveHourResetAt && Date.parse(snap.fiveHourResetAt) <= now);
    const weeklyResetPassed = Boolean(snap.weeklyResetAt && Date.parse(snap.weeklyResetAt) <= now);
    let fiveHour = typeof snap.fiveHour === "number" && Number.isFinite(snap.fiveHour) ? snap.fiveHour : null;
    let weekly = typeof snap.weekly === "number" && Number.isFinite(snap.weekly) ? snap.weekly : null;
    if (fiveHourResetPassed && fiveHour !== null && fiveHour <= 5) fiveHour = 100;
    if (weeklyResetPassed && weekly !== null && weekly <= 5) weekly = 100;
    const rateLimited = Boolean(snap.rateLimited) && !(fiveHourResetPassed && (!snap.weeklyResetAt || weeklyResetPassed));
    const parts = [];
    if (fiveHour !== null) {
      parts.push(`5h ${Math.round(fiveHour)}%`);
    }
    if (weekly !== null) {
      parts.push(`周 ${Math.round(weekly)}%`);
    }
    if (rateLimited) parts.push("冷却中");
    return parts.length > 0 ? ` (${parts.join(" · ")})` : "";
  }

  providerInfo(provider) {
    const state = this.registry.getState(provider);
    const baseName = state?.displayName || provider;
    const suffix = this.#formatPoolQuotaSuffix(provider);
    return {
      id: provider,
      name: suffix && !baseName.includes("%") ? `${baseName}${suffix}` : baseName
    };
  }

  async listModels(provider) {
    const state = this.registry.getState(provider);
    if (!state || state.status !== "online") return [];
    return state.models.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      inputModalities: filterHostSupportedModalities(Array.isArray(m.inputModalities) ? m.inputModalities : ["text", "image"])
    }));
  }

  async resolveModel(provider, model, signal) {
    if (signal?.aborted) throw new LlmErrorCtor("请求已取消", "ABORTED");
    const state = this.registry.getState(provider);
    const found = state?.models?.find((m) => m.id === model) || state?.models?.[0] || null;
    const efforts = Array.isArray(found?.efforts) ? found.efforts : [];
    return {
      provider,
      id: model || found?.id || "",
      name: found?.name || model || provider,
      ...(found?.description ? { description: found.description } : {}),
      inputModalities: filterHostSupportedModalities(Array.isArray(found?.inputModalities) ? found.inputModalities : ["text", "image"]),
      context: { contextWindow: Number(found?.contextWindow) || 400_000 },
      ...(efforts.length > 0
        ? {
            reasoning: {
              efforts,
              ...(found?.defaultEffort ? { defaultEffort: found.defaultEffort } : {})
            }
          }
        : {})
    };
  }

  async prepareCall(provider, model, signal) {
    if (signal?.aborted) throw new LlmErrorCtor("请求已取消", "ABORTED");
    const modelInfo = await this.resolveModel(provider, model, signal);
    return {
      model: modelInfo,
      stream: (options) => this.stream({ ...options, provider, model, signal: options.signal ?? signal })
    };
  }

  async *stream(options) {
    // 0. 自动起标题辅助请求旁路：零成本、无状态、绝不打断主会话活跃任务，也不污染外部 threadId
    if (isSessionTitleRequest(options)) {
      yield* streamZeroCostSessionTitle({ options, log: this.log });
      return;
    }

    const provider = String(options?.provider || "").trim();
    const model = String(options?.model || "").trim();
    const sessionId = options?.sessionId ? String(options.sessionId) : "";
    const signal = options?.signal;
    const mirrorAvailable = Boolean(this.isMirrorToolAvailable?.(sessionId));

    // 1. 若属于 `omni_tool` 原生卡片镜像的 span 续接，直接续读原 RunRecording
    const cont = detectMirrorContinuation(options?.messages);
    if (cont) {
      const existingRec = this.runs.get(cont.runId);
      if (existingRec) {
        yield* this.#driveSpan(existingRec, cont.nextCursor, mirrorAvailable, signal);
        return;
      }
    }

    // 1.5 同会话单飞互斥保护（防止双子进程同时写同一个工作区或同一个外部会话）
    const { text: userText, imageRefs, hasHistory, isPureReminderTail } = extractLatestUserTurn(options?.messages);
    const capturedRaw = provider === "codex" ? this.mediaInterceptor?.getCurrent?.() : null;
    const matchedMsg = capturedRaw ? matchCapturedMediaTurn(capturedRaw, options) : null;
    const capturedMedia = matchedMsg ? capturedRaw : null;
    const generation = sessionId ? (this.sessionGenerations.get(sessionId) || 0) + 1 : 0;
    if (sessionId) this.sessionGenerations.set(sessionId, generation);
    const superseded = () => Boolean(sessionId && this.sessionGenerations.get(sessionId) !== generation);
    const activeRec = sessionId ? this.runs?.getActiveForSession?.(sessionId) : undefined;
    if (activeRec && !activeRec.done) {
      if (isPureReminderTail && (!capturedMedia || (capturedMedia.messageId && capturedMedia.messageId === activeRec.mediaMessageId))) {
        this.log("reattached active run on pure system-reminder tail", {
          sessionId,
          runId: activeRec.id,
          cursor: activeRec.lastDeliveredCursor || 0
        });
        yield* this.#driveSpan(activeRec, activeRec.lastDeliveredCursor || 0, mirrorAvailable, signal);
        return;
      }
      this.log("cancelling previous active run in same session before starting new turn", {
        sessionId,
        previousRunId: activeRec.id,
        previousDriver: activeRec.driverId,
        nextDriver: provider
      });
      activeRec.cancel({ force: false });
      let exited = await activeRec.waitForDone(2500);
      if (!exited && !activeRec.done) {
        this.log("previous active run still alive after graceful cancel, escalating to force cancel", {
          sessionId,
          previousRunId: activeRec.id
        });
        activeRec.cancel({ force: true });
        exited = await activeRec.waitForDone(2500);
      }
      if (!exited && !activeRec.done) {
        this.log("refusing concurrent turn because previous run did not exit", {
          sessionId,
          previousRunId: activeRec.id
        });
        yield {
          type: "finish",
          reason: {
            kind: "error",
            failure: {
              code: "SESSION_BUSY",
              message: "上一轮后台子进程仍在收尾退出中，为防止并发写坏文件已拦截本次重叠启动，请稍候 2 秒后重试。"
            }
          }
        };
        return;
      }
    }
    if (superseded()) {
      yield { type: "finish", reason: { kind: "aborted" } };
      return;
    }

    // 2. 校验驱动卡存活状态
    const driver = this.registry.get(provider);
    const state = this.registry.getState(provider);
    if (!driver || !state || state.status !== "online") {
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            code: "DRIVER_OFFLINE",
            message: `驱动通道 ${provider} 当前不可用（${state?.reason || "未在线"}），请切换其他在线池或执行 /omni doctor 检查。`
          }
        }
      };
      return;
    }

    const cwd = (sessionId && this.sessionCwd?.(sessionId)) || this.getConfig?.()?.defaultWorkspaceRoot || process.cwd();
    const binding = sessionId ? this.sessions.getBinding(sessionId, provider) : null;
    const bindingVersion = sessionId ? (this.sessions.getBindingVersion?.(sessionId) ?? 0) : 0;
    const sessionSummary = sessionId ? this.sessions.getSessionSummary(sessionId) : null;
    const lastDriver = sessionSummary?.lastDriver || "";
    const existingThreadId = binding?.threadId || "";

    const lock = this.workspaceLock.acquire(cwd, { sessionId, driverId: provider, model });
    const rec = new RunRecording({ driverId: provider, model, sessionId, cwd });
    if (capturedMedia) rec.mediaMessageId = capturedMedia.messageId;
    this.runs.register(rec);

    let stagedImages = [];
    let stagedAudio = [];
    let mediaNotices = [];
    let mediaCleanup = () => {};
    let cleanUserText = userText;
    let effectiveHasHistory = hasHistory;
    let handoffToTurn = false;

    try {
      if (capturedMedia) {
        capturedMedia.consumed = true;
        cleanUserText = extractCleanedUserText(matchedMsg, capturedMedia);
        effectiveHasHistory = capturedMedia.messageIndex > 0;

        const targetModelMeta = model
          ? (state.models || []).find((m) => m.id === model) || null
          : (state.models || []).find((m) => m.isDefault) || (state.models || [])[0] || null;
        const supportsAudio = Boolean(
          targetModelMeta &&
          (targetModelMeta.supportsAudio || (Array.isArray(targetModelMeta.inputModalities) && targetModelMeta.inputModalities.includes("audio")))
        );
        const supportsImage = targetModelMeta
          ? Boolean(
              targetModelMeta.supportsImage !== undefined
                ? targetModelMeta.supportsImage
                : (Array.isArray(targetModelMeta.inputModalities) ? targetModelMeta.inputModalities.includes("image") : true)
            )
          : true;

        const mediaAc = new AbortController();
        const onOuterAbort = () => mediaAc.abort();
        if (signal) {
          if (signal.aborted) mediaAc.abort();
          else signal.addEventListener("abort", onOuterAbort, { once: true });
        }
        rec.setCancel(() => mediaAc.abort());

        try {
          const prepared = await prepareTurnMedia({
            captured: capturedMedia,
            modelCapabilities: {
              model: model || targetModelMeta?.id || provider,
              supportsAudio,
              supportsImage
            },
            attachments: this.getAttachments?.() || null,
            readImage: this.readImage,
            getConfig: this.getConfig,
            spawnFn: this.ffmpegSpawnFn,
            signal: mediaAc.signal,
            log: this.log
          });
          stagedImages = prepared.imagePaths;
          stagedAudio = prepared.audioPaths;
          mediaNotices = prepared.notices;
          mediaCleanup = prepared.cleanup;
        } finally {
          rec.setCancel(null);
          if (signal) {
            try { signal.removeEventListener("abort", onOuterAbort); } catch {}
          }
        }
      } else if (imageRefs.length > 0 && typeof this.readImage === "function") {
        for (const ref of imageRefs) {
          try {
            const bytes = await readImageBytes(this.readImage, ref, { signal });
            if (bytes && bytes.length > 0) {
              const p = this.sessions.stageImageBytes(bytes, ref?.mime || ref?.mediaType || "image/png", sessionId);
              stagedImages.push(p);
            }
          } catch (err) {
            this.log("stage image failed", { provider, error: String(err) });
          }
        }
      }

      if (signal?.aborted || rec.aborted) {
        mediaCleanup();
        rec.finish({ aborted: true });
        yield {
          type: "finish",
          reason: {
            kind: "aborted",
            failure: { code: "ABORTED", message: "用户已中止当前回合" }
          }
        };
        return;
      }

      // 首次切入未绑定外部线程或跨驱动切换且已有历史对话时，注入紧凑前文摘录与工作区/操作足迹
      let effectivePrompt = [cleanUserText, ...mediaNotices].filter(Boolean).join("\n\n");
      const switchedFromOtherDriver = Boolean(lastDriver && lastDriver !== provider);
      if (effectiveHasHistory && (!existingThreadId || switchedFromOtherDriver)) {
        const messages = options.messages;
        let end = messages.length;
        while (end > 0 && isPureSystemReminderMessage(messages[end - 1])) end--;
        const priorMessages = messages.slice(0, end);
        const sessionFootprint = sessionId ? this.sessions.getTurnFootprint?.(sessionId) : null;
        const digest = buildWorkspaceAndFootprintDigest({
          cwd,
          messages: priorMessages.slice(0, Math.max(0, priorMessages.length - 1)),
          sessionFootprint
        });
        const priorContext = buildColdStartTranscriptContext(priorMessages, existingThreadId ? 2600 : 5500);
        const handoffBlock = [digest, priorContext].filter(Boolean).join("\n\n");
        if (handoffBlock) {
          effectivePrompt = effectivePrompt
            ? `${handoffBlock}\n\n---\n最新用户指令：\n${effectivePrompt}`
            : handoffBlock;
        }
      }

      if (lock.conflict) {
        rec.push({
          kind: "reasoning-delta",
          text: `[并发写锁提醒] 当前目录正有另一会话 (${lock.conflict.driverId}/${lock.conflict.model}) 处于活跃状态，请注意文件写入隔离。\n`
        });
      }

      const devInstructions = typeof options?.system === "string" && options.system.trim()
        ? options.system.trim()
        : "";

      if (superseded()) {
        rec.finish({ aborted: true });
        yield* this.#driveSpan(rec, 0, mirrorAvailable, signal);
        return;
      }
      handoffToTurn = true;
      const turnPromise = driver
        .runTurn({
          recording: rec,
          sessionId,
          existingThreadId,
          model,
          effort: options?.reasoningEffort || undefined,
          prompt: effectivePrompt,
          historyMessages: Array.isArray(options?.messages) ? options.messages : [],
          developerInstructions: devInstructions,
          stagedImages,
          ...(provider === "codex" && capturedMedia ? { stagedAudio } : {}),
          cwd,
          signal
        })
        .then((res) => {
          const activeNow = sessionId ? this.runs?.getActiveForSession?.(sessionId) : undefined;
          const superseded = Boolean(activeNow && activeNow.id !== rec.id);
          const bindingStillOwned = !sessionId || (this.sessions.getBindingVersion?.(sessionId) ?? 0) === bindingVersion;
          if (sessionId && res?.threadId && bindingStillOwned && !(rec.aborted && superseded)) {
            this.sessions.setBinding(sessionId, provider, { threadId: res.threadId, model, cwd });
          }
          if (sessionId && bindingStillOwned && !(rec.aborted && superseded) && !rec.aborted) {
            this.sessions.recordTurnFootprint?.(sessionId, summarizeRecordingFootprint(rec));
          }
          if (res?.ok) {
            this.registry.markRuntimeSuccess(provider);
          } else if (res?.error && !res?.aborted) {
            this.registry.markRuntimeFailure(provider, res.error.message || String(res.error));
          }
          this.ledger?.recordRun({
            driverId: provider,
            model,
            ok: Boolean(res?.ok),
            aborted: Boolean(res?.aborted),
            rateLimited: Boolean(res?.rateLimited),
            firstTokenMs: rec.firstTokenAt ? rec.firstTokenAt - rec.startedAt : null,
            durationMs: Date.now() - rec.startedAt,
            inputTokens: res?.usage?.inputTokens || 0,
            outputTokens: res?.usage?.outputTokens || 0
          });
        })
        .catch((err) => {
          rec.finish({ error: err });
          this.registry.markRuntimeFailure(provider, err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          mediaCleanup();
          lock.release();
          this.runs.clearActiveForSession(sessionId, rec.id);
        });

      void turnPromise;
    } catch (err) {
      mediaCleanup();
      lock.release();
      this.runs.clearActiveForSession(sessionId, rec.id);
      if (isAbortError(err) || signal?.aborted || rec.aborted) {
        rec.finish({ aborted: true });
        yield {
          type: "finish",
          reason: {
            kind: "aborted",
            failure: { code: "ABORTED", message: "用户已中止当前回合" }
          }
        };
        return;
      }
      rec.finish({ error: err });
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            code: err?.code || "MEDIA_INPUT_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        }
      };
      return;
    } finally {
      if (!handoffToTurn) {
        mediaCleanup();
        lock.release();
        this.runs.clearActiveForSession(sessionId, rec.id);
      }
    }
    yield* this.#driveSpan(rec, 0, mirrorAvailable, signal);
  }

  async *#driveSpan(rec, startCursor, mirrorAvailable, signal) {
    let cursor = startCursor;
    let nextBlockIdx = 0;
    let activeBlock = null;

    const closeActiveBlock = function* () {
      if (!activeBlock) return;
      const b = activeBlock;
      activeBlock = null;
      yield {
        type: "block-end",
        index: b.index,
        block: { type: b.type, text: b.text }
      };
    };

    const ensureBlock = function* (blockType) {
      if (activeBlock && activeBlock.type === blockType) return;
      yield* closeActiveBlock();
      const idx = nextBlockIdx++;
      activeBlock = { index: idx, type: blockType, text: "" };
      yield { type: "block-start", index: idx, blockType };
    };

    for (;;) {
      while (cursor < rec.length) {
        const ev = rec.eventAt(cursor);
        cursor += 1;
        if (cursor > (rec.lastDeliveredCursor || 0)) {
          rec.lastDeliveredCursor = cursor;
        }
        if (!ev) continue;

        if (ev.kind === "reasoning-delta" && ev.text) {
          yield* ensureBlock("reasoning");
          activeBlock.text += ev.text;
          yield { type: "reasoning-delta", index: activeBlock.index, text: ev.text };
          continue;
        }

        if (ev.kind === "text-delta" && ev.text) {
          yield* ensureBlock("text");
          activeBlock.text += ev.text;
          yield { type: "text-delta", index: activeBlock.index, text: ev.text };
          continue;
        }

        if (ev.kind === "tool-step") {
          if (mirrorAvailable) {
            yield* closeActiveBlock();
            const callIdx = nextBlockIdx++;
            const callId = `${rec.id}_s${ev.index}`;
            const rawArgs = JSON.stringify({
              run: rec.id,
              step: ev.index,
              tool: ev.tool,
              input: ev.args || {}
            });
            yield { type: "block-start", index: callIdx, blockType: "tool-call" };
            yield {
              type: "tool-call-delta",
              index: callIdx,
              id: callId,
              name: MIRROR_TOOL_NAME,
              argumentsDelta: rawArgs
            };
            yield {
              type: "block-end",
              index: callIdx,
              block: { type: "tool-call", id: callId, name: MIRROR_TOOL_NAME, arguments: rawArgs }
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield* ensureBlock("reasoning");
          const note = `\n[步骤 · ${ev.tool}] ${ev.isError ? "失败" : "完成"}\n`;
          activeBlock.text += note;
          yield { type: "reasoning-delta", index: activeBlock.index, text: note };
        }
      }

      if (rec.done) break;
      if (signal?.aborted) {
        rec.cancel();
        break;
      }
      await rec.waitForEventAfter(cursor, signal);
    }

    yield* closeActiveBlock();

    if (rec.usage) {
      yield { type: "usage", usage: rec.usage };
    }

    if (rec.aborted || signal?.aborted) {
      yield {
        type: "finish",
        reason: {
          kind: "aborted",
          failure: { code: "ABORTED", message: "用户已中止当前回合" }
        }
      };
      return;
    }

    if (rec.error) {
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            code: "DRIVER_ERROR",
            message: rec.error instanceof Error ? rec.error.message : String(rec.error)
          }
        }
      };
      return;
    }

    yield { type: "finish", reason: { kind: "stop" } };
  }
}
