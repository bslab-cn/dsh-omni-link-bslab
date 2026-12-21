import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import {
  classifyFileExtension,
  createMediaError,
  getLowerExt,
  isAbortError,
  MAX_AUDIO_DURATION_SEC,
  MAX_AUDIO_ITEMS,
  MAX_MEDIA_FILE_BYTES,
  MAX_MEDIA_IMAGES,
  MAX_MEDIA_TOTAL_BYTES,
  MAX_VIDEO_DURATION_SEC,
  MAX_VIDEO_FRAMES,
  validateAttachmentRef
} from "../core/media-input.js";
import {
  detectMirrorContinuation,
  isPureSystemReminderMessage,
  isSessionTitleRequest
} from "../core/prompt-utils.js";
import {
  createPrivateTempDir,
  resolveFfmpegBinary,
  stageAndConvertAudio,
  stageAndConvertVideo,
  stageImageBuffer
} from "./media-convert.js";

function makeAbortError(message = "媒体读取已取消") {
  const err = createMediaError("ABORTED", message);
  err.name = "AbortError";
  return err;
}

function toBufferChunk(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  return null;
}

export async function readFileStreamBytes(readFileStreamFn, ref, {
  maxBytes = MAX_MEDIA_FILE_BYTES,
  expectedBytes = null,
  expectedSha256 = "",
  signal
} = {}) {
  if (signal?.aborted) throw makeAbortError();
  if (typeof readFileStreamFn !== "function") {
    throw createMediaError("ATTACHMENTS_UNAVAILABLE", "当前宿主未提供附件流读取服务（attachments.readFileStream），无法读取媒体文件。");
  }

  let stream;
  try {
    stream = await readFileStreamFn(ref, signal);
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw makeAbortError();
    throw createMediaError("ATTACHMENT_READ_FAILED", `读取附件流失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (signal?.aborted) throw makeAbortError();
  if (!stream) {
    throw createMediaError("ATTACHMENT_READ_FAILED", "附件流读取返回空对象。");
  }

  const hash = expectedSha256 ? crypto.createHash("sha256") : null;
  const chunks = [];
  let totalBytes = 0;

  const pushChunk = (raw) => {
    const buf = toBufferChunk(raw);
    if (!buf) {
      throw createMediaError("ATTACHMENT_READ_FAILED", "附件流返回了非字节分块数据。");
    }
    if (buf.length === 0) return;
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw createMediaError(
        "MEDIA_TOO_LARGE",
        `单个媒体文件超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB），未执行暗中截断。`
      );
    }
    if (hash) hash.update(buf);
    chunks.push(Buffer.from(buf));
  };

  if (typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const onAbort = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal?.aborted) throw makeAbortError();
        const { value, done } = await reader.read();
        if (done) break;
        if (signal?.aborted) throw makeAbortError();
        if (value !== undefined && value !== null) pushChunk(value);
      }
    } catch (err) {
      try { await reader.cancel(); } catch {}
      if (signal?.aborted || isAbortError(err)) throw makeAbortError();
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { reader.releaseLock?.(); } catch {}
    }
  } else if (typeof stream[Symbol.asyncIterator] === "function" || typeof stream[Symbol.iterator] === "function") {
    const iterator = typeof stream[Symbol.asyncIterator] === "function"
      ? stream[Symbol.asyncIterator]()
      : stream[Symbol.iterator]();
    try {
      for (;;) {
        if (signal?.aborted) throw makeAbortError();
        const step = await iterator.next();
        if (step.done) break;
        if (signal?.aborted) throw makeAbortError();
        if (step.value !== undefined && step.value !== null) pushChunk(step.value);
      }
    } catch (err) {
      try { await iterator.return?.(); } catch {}
      if (signal?.aborted || isAbortError(err)) throw makeAbortError();
      throw err;
    }
  } else {
    throw createMediaError("ATTACHMENT_READ_FAILED", "附件流对象不可迭代，无法分块读取。");
  }

  if (signal?.aborted) throw makeAbortError();
  if (totalBytes === 0) {
    throw createMediaError("EMPTY_MEDIA", "附件内容为空（0 字节），无法作为媒体输入。");
  }
  if (expectedBytes !== null && totalBytes !== expectedBytes) {
    throw createMediaError(
      "ATTACHMENT_SIZE_MISMATCH",
      `附件读取字节数与声明不一致（预期 ${expectedBytes}，实际 ${totalBytes}），已拒绝发送。`
    );
  }
  if (hash) {
    const actualSha = hash.digest("hex").toLowerCase();
    if (actualSha !== expectedSha256.toLowerCase()) {
      throw createMediaError(
        "ATTACHMENT_HASH_MISMATCH",
        "附件内容校验失败（SHA-256 摘要不匹配），已拒绝发送。"
      );
    }
  }

  return Buffer.concat(chunks, totalBytes);
}

export async function readImageBytes(readImageFn, ref, {
  maxBytes = MAX_MEDIA_FILE_BYTES,
  expectedBytes = null,
  expectedSha256 = "",
  signal
} = {}) {
  if (signal?.aborted) throw makeAbortError();
  if (typeof readImageFn !== "function" && !(ref?.bytes instanceof Uint8Array)) {
    throw createMediaError("ATTACHMENTS_UNAVAILABLE", "当前宿主未提供图像读取服务（readImage），无法读取图片附件。");
  }

  let res;
  try {
    res = typeof readImageFn === "function" ? await readImageFn(ref, signal) : ref.bytes;
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw makeAbortError();
    throw createMediaError("ATTACHMENT_READ_FAILED", `读取图片附件失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (signal?.aborted) throw makeAbortError();

  let buf = null;
  if (res && typeof res === "object" && res.data !== undefined) {
    buf = toBufferChunk(res.data);
  } else {
    buf = toBufferChunk(res);
    if (!buf && res && typeof res === "object" && res.bytes !== undefined) {
      buf = toBufferChunk(res.bytes);
    }
  }
  if (!buf || buf.length === 0) {
    throw createMediaError("EMPTY_MEDIA", "图片附件读取结果为空，无法发送给模型。");
  }
  if (buf.length > maxBytes) {
    throw createMediaError(
      "MEDIA_TOO_LARGE",
      `单张图片超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB），未执行暗中截断。`
    );
  }
  if (expectedBytes !== null && buf.length !== expectedBytes) {
    throw createMediaError(
      "ATTACHMENT_SIZE_MISMATCH",
      `图片读取字节数与声明不一致（预期 ${expectedBytes}，实际 ${buf.length}），已拒绝发送。`
    );
  }
  if (expectedSha256) {
    const actualSha = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actualSha !== expectedSha256.toLowerCase()) {
      throw createMediaError(
        "ATTACHMENT_HASH_MISMATCH",
        "图片内容校验失败（SHA-256 摘要不匹配），已拒绝发送。"
      );
    }
  }
  return buf;
}

/**
 * 在 DSH `llm/stream` waterfall 阶段只读捕获本轮明确用户消息中的媒体块（严禁修改冻结 options）。
 */
export function captureCodexMediaTurn(options) {
  if (!options || typeof options !== "object") return null;
  if (String(options.provider || "").trim() !== "codex") return null;
  if (isSessionTitleRequest(options)) return null;
  if (typeof options.purpose === "string" && !["", "chat"].includes(options.purpose.trim())) return null;

  const messages = Array.isArray(options.messages) ? options.messages : [];
  if (messages.length === 0) return null;
  if (detectMirrorContinuation(messages)) return null;

  let targetIdx = messages.length - 1;
  while (targetIdx >= 0 && isPureSystemReminderMessage(messages[targetIdx])) {
    targetIdx -= 1;
  }
  if (targetIdx < 0) return null;

  const target = messages[targetIdx];
  if (!target || target.role !== "user") return null;
  if (String(target?.source?.kind || "").trim() !== "user") return null;
  if (!Array.isArray(target.content) || target.content.length === 0) return null;
  if (target.content.some((b) => b?.type === "tool-result")) return null;

  const blockTypes = [];
  const mediaItems = [];
  const mediaBlockIndices = new Set();

  for (let i = 0; i < target.content.length; i += 1) {
    const block = target.content[i];
    const bType = String(block?.type || "");
    blockTypes.push(bType);

    if (bType === "file") {
      const ref = block.attachment;
      const cls = classifyFileExtension(ref?.name || "");
      if (cls.kind === "audio" || cls.kind === "video" || cls.kind === "image") {
        mediaItems.push({
          blockIndex: i,
          sourceType: "file",
          kind: cls.kind,
          ext: cls.ext,
          demuxer: cls.demuxer,
          ref
        });
        mediaBlockIndices.add(i);
      }
      continue;
    }

    if (bType === "image") {
      const ref = block.attachment;
      mediaItems.push({
        blockIndex: i,
        sourceType: "image",
        kind: "image",
        ext: getLowerExt(ref?.name || ""),
        demuxer: null,
        ref
      });
      mediaBlockIndices.add(i);
    }
  }

  if (mediaItems.length === 0) return null;

  return {
    provider: "codex",
    sessionId: options.sessionId ? String(options.sessionId) : "",
    messageIndex: targetIdx,
    messageCount: messages.length,
    messageId: target.id !== undefined && target.id !== null ? String(target.id) : "",
    blockCount: target.content.length,
    blockTypes,
    mediaItems,
    mediaBlockIndices,
    consumed: false
  };
}

function bindIteratorWithAls(als, store, iterator) {
  const bound = {
    next(...args) {
      return als.run(store, () => iterator.next(...args));
    },
    return(...args) {
      if (typeof iterator.return === "function") {
        return als.run(store, () => iterator.return(...args));
      }
      return Promise.resolve({ done: true, value: args[0] });
    },
    throw(...args) {
      if (typeof iterator.throw === "function") {
        return als.run(store, () => iterator.throw(...args));
      }
      return Promise.reject(args[0]);
    },
    [Symbol.asyncIterator]() {
      return bound;
    }
  };
  return bound;
}

function wrapStreamWithAls(als, store, next) {
  const inner = als.run(store, () => next());
  if (!inner || (typeof inner !== "object" && typeof inner !== "function")) {
    return inner;
  }
  if (typeof inner.then === "function") {
    return inner;
  }
  if (typeof inner.next === "function") {
    return bindIteratorWithAls(als, store, inner);
  }
  if (typeof inner[Symbol.asyncIterator] === "function") {
    return {
      [Symbol.asyncIterator]() {
        const it = als.run(store, () => inner[Symbol.asyncIterator]());
        return bindIteratorWithAls(als, store, it);
      }
    };
  }
  if (typeof inner[Symbol.iterator] === "function") {
    return {
      [Symbol.asyncIterator]() {
        const it = als.run(store, () => inner[Symbol.iterator]());
        return bindIteratorWithAls(als, store, it);
      }
    };
  }
  return inner;
}

/**
 * 创建基于 AsyncLocalStorage 的 Codex 媒体请求拦截器。
 * 保证每次命中仅调用一次 next()，并完整透传迭代器的 next/return/throw、取消与错误。
 */
export function createCodexMediaInterceptor({ log = () => {} } = {}) {
  const als = new AsyncLocalStorage();

  return {
    als,
    getCurrent() {
      return als.getStore() || null;
    },
    runWith(captured, fn) {
      return als.run(captured, fn);
    },
    register(ctx) {
      if (!ctx || typeof ctx.on !== "function") {
        return () => {};
      }
      const listener = (options, next) => {
        if (typeof next !== "function") return undefined;
        let captured = null;
        try {
          captured = captureCodexMediaTurn(options);
        } catch (err) {
          log("codex media capture failed", { error: err instanceof Error ? err.message : String(err) });
          return next();
        }
        if (!captured) {
          return next();
        }
        return wrapStreamWithAls(als, captured, next);
      };
      const handle = ctx.on("llm/stream", listener, { prepend: true, global: true });
      return () => {
        try {
          if (typeof handle === "function") handle();
          else if (typeof handle?.dispose === "function") handle.dispose();
        } catch {}
      };
    }
  };
}

/**
 * 校验 ALS 捕获记录与 adapter.stream 当前请求是否严格匹配（防跨会话与错位伪造）。
 */
export function matchCapturedMediaTurn(captured, options) {
  if (!captured || captured.consumed) return null;
  if (!options || typeof options !== "object") return null;
  if (String(options.provider || "").trim() !== captured.provider) return null;
  const sessionId = options.sessionId ? String(options.sessionId) : "";
  if (sessionId !== captured.sessionId) return null;

  const messages = Array.isArray(options.messages) ? options.messages : [];
  if (messages.length !== captured.messageCount) return null;
  const msg = messages[captured.messageIndex];
  if (!msg || msg.role !== "user") return null;
  if (String(msg?.source?.kind || "").trim() !== "user") return null;
  if (captured.messageId !== "") {
    const curId = msg.id !== undefined && msg.id !== null ? String(msg.id) : "";
    if (curId !== captured.messageId) return null;
  }
  if (!Array.isArray(msg.content) || msg.content.length !== captured.blockCount) return null;

  for (let i = 0; i < captured.blockCount; i += 1) {
    const origType = captured.blockTypes[i];
    const curType = String(msg.content[i]?.type || "");
    if (origType === "file") {
      if (curType !== "text" && curType !== "file") return null;
    } else if (origType === "image") {
      if (curType !== "image" && curType !== "text") return null;
    } else if (curType !== origType) {
      return null;
    }
  }
  return msg;
}

/**
 * 仅移除已捕获媒体块在适配器侧对应的投影句柄文字，完整保留用户正文与普通文件投影文字。
 */
export function extractCleanedUserText(msg, captured) {
  if (!msg || !Array.isArray(msg.content)) return "";
  const parts = [];
  for (let i = 0; i < msg.content.length; i += 1) {
    if (captured?.mediaBlockIndices?.has(i)) continue;
    const block = msg.content[i];
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join("\n\n").trim();
}

export async function prepareTurnMedia({
  captured,
  modelCapabilities = { model: "", supportsAudio: false, supportsImage: true },
  attachments = null,
  readImage = null,
  getConfig = () => ({}),
  spawnFn,
  signal,
  log = () => {}
}) {
  const items = Array.isArray(captured?.mediaItems) ? captured.mediaItems : [];
  if (items.length === 0) {
    return {
      audioPaths: [],
      imagePaths: [],
      notices: [],
      totalBytes: 0,
      tempDir: "",
      cleanup: () => {}
    };
  }

  const supportsAudio = Boolean(modelCapabilities?.supportsAudio);
  const supportsImage = modelCapabilities?.supportsImage !== false;
  const modelLabel = String(modelCapabilities?.model || "当前模型");

  // 1. 静态引用安全检查、能力校验与数量预检（避免先落盘再失败）
  const validated = [];
  let staticAudioCount = 0;
  let staticImageCount = 0;
  for (const item of items) {
    const isFile = item.sourceType === "file";
    const v = validateAttachmentRef(item.ref, {
      requireSha256Id: isFile,
      allowLegacyBytes: !isFile
    });
    if (!v.ok) {
      throw createMediaError(v.code, v.message);
    }
    if (item.kind === "audio") {
      if (!supportsAudio) {
        throw createMediaError(
          "AUDIO_NOT_SUPPORTED",
          `当前模型（${modelLabel}）未声明支持原声输入（audio），无法发送音频；本插件不会降级为发送文件路径，请切换到支持 audio 的模型。`
        );
      }
      staticAudioCount += 1;
      if (staticAudioCount > MAX_AUDIO_ITEMS) {
        throw createMediaError("TOO_MANY_AUDIO_ITEMS", `本轮音频附件数量超过上限（最多 ${MAX_AUDIO_ITEMS} 个），未执行暗中丢弃。`);
      }
    } else if (item.kind === "image") {
      if (!supportsImage) {
        throw createMediaError(
          "IMAGE_NOT_SUPPORTED",
          `当前模型（${modelLabel}）未声明支持图像输入（image），无法发送图片附件。`
        );
      }
      staticImageCount += 1;
      if (staticImageCount > MAX_MEDIA_IMAGES) {
        throw createMediaError("TOO_MANY_IMAGES", `本轮图像附件数量超过上限（最多 ${MAX_MEDIA_IMAGES} 张），未执行暗中丢弃。`);
      }
    } else if (item.kind === "video") {
      if (!supportsImage) {
        throw createMediaError(
          "IMAGE_NOT_SUPPORTED",
          `当前模型（${modelLabel}）未声明支持图像输入（image），无法发送视频抽帧画面。`
        );
      }
    }
    validated.push({ item, check: v });
  }

  const readFileStreamFn = typeof attachments?.readFileStream === "function"
    ? (ref, sig) => attachments.readFileStream(ref, sig)
    : null;
  const readImageFn = typeof attachments?.readImage === "function"
    ? (ref, sig) => attachments.readImage(ref, sig)
    : (typeof readImage === "function" ? (ref, sig) => readImage(ref, sig) : null);

  const cfg = getConfig?.() || {};
  const configuredFfmpeg = typeof cfg.ffmpegBin === "string" ? cfg.ffmpegBin.trim() : "";
  const ffmpegBin = spawnFn && configuredFfmpeg ? configuredFfmpeg : resolveFfmpegBinary(configuredFfmpeg);

  const { dir: tempDir, cleanup } = createPrivateTempDir();
  const audioPaths = [];
  const imagePaths = [];
  const notices = [];
  let totalBytes = 0;

  try {
    let idx = 0;
    for (const { item, check } of validated) {
      if (signal?.aborted) throw makeAbortError();
      const remaining = Math.min(MAX_MEDIA_FILE_BYTES, MAX_MEDIA_TOTAL_BYTES - totalBytes);
      if (check.expectedBytes > remaining || remaining <= 0) {
        throw createMediaError("MEDIA_TOTAL_TOO_LARGE", "本轮媒体附件总大小超过上限，已停止读取。");
      }
      const buf = item.sourceType === "file"
        ? await readFileStreamBytes(readFileStreamFn, item.ref, {
            maxBytes: remaining,
            expectedBytes: check.expectedBytes,
            expectedSha256: check.expectedSha256,
            signal
          })
        : await readImageBytes(readImageFn, item.ref, {
            maxBytes: remaining,
            expectedBytes: check.expectedBytes,
            expectedSha256: check.expectedSha256,
            signal
          });

      totalBytes += buf.length;
      if (totalBytes > MAX_MEDIA_TOTAL_BYTES) {
        throw createMediaError(
          "MEDIA_TOTAL_TOO_LARGE",
          `本轮媒体总大小超过上限（最大 ${Math.round(MAX_MEDIA_TOTAL_BYTES / (1024 * 1024))} MiB），未执行暗中截断。`
        );
      }

      if (item.kind === "audio") {
        if (audioPaths.length >= MAX_AUDIO_ITEMS) {
          throw createMediaError("TOO_MANY_AUDIO_ITEMS", `本轮音频与视频音轨数量超过上限（最多 ${MAX_AUDIO_ITEMS} 个）。`);
        }
        const res = await stageAndConvertAudio({
          bytes: buf,
          ext: item.ext || ".wav",
          demuxer: item.demuxer || "wav",
          tempDir,
          index: idx,
          ffmpegBin,
          spawnFn,
          signal,
          maxDurationSec: MAX_AUDIO_DURATION_SEC
        });
        audioPaths.push(res.audioPath);
      } else if (item.kind === "video") {
        const res = await stageAndConvertVideo({
          bytes: buf,
          ext: item.ext || ".mp4",
          demuxer: item.demuxer || "mov",
          tempDir,
          index: idx,
          supportsAudio,
          supportsImage,
          remainingImageSlots: MAX_MEDIA_IMAGES - imagePaths.length,
          remainingAudioSlots: MAX_AUDIO_ITEMS - audioPaths.length,
          ffmpegBin,
          spawnFn,
          signal,
          maxDurationSec: MAX_VIDEO_DURATION_SEC,
          maxFrames: MAX_VIDEO_FRAMES
        });
        if (res.audioPath) audioPaths.push(res.audioPath);
        for (const fp of res.framePaths) imagePaths.push(fp);
        if (res.notice) notices.push(res.notice);
      } else if (item.kind === "image") {
        if (imagePaths.length >= MAX_MEDIA_IMAGES) {
          throw createMediaError("TOO_MANY_IMAGES", `本轮图像与视频抽帧总数超过上限（最多 ${MAX_MEDIA_IMAGES} 张）。`);
        }
        const res = stageImageBuffer({ bytes: buf, ref: item.ref, tempDir, index: idx });
        imagePaths.push(res.imagePath);
      }
      idx += 1;
    }

    log("codex turn media staged", {
      audioCount: audioPaths.length,
      imageCount: imagePaths.length,
      noticeCount: notices.length,
      totalBytes
    });

    return {
      audioPaths,
      imagePaths,
      notices,
      totalBytes,
      tempDir,
      cleanup
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
