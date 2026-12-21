import { spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  chooseVideoSamplingInterval,
  createMediaError,
  detectImageExtension,
  FFMPEG_TIMEOUT_MS,
  formatDurationLabel,
  inspectWavBuffer,
  looksLikeDangerousMediaHeader,
  MAX_AUDIO_DURATION_SEC,
  MAX_VIDEO_DURATION_SEC,
  MAX_VIDEO_FRAMES,
  parseFfmpegProbeOutput
} from "../core/media-input.js";

const MAX_STDERR_BYTES = 256 * 1024;

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveFfmpegBinary(configured = "") {
  const candidates = [];
  if (typeof configured === "string" && configured.trim()) {
    candidates.push(configured.trim());
  }
  if (process.env.DSH_OMNI_FFMPEG_BIN) {
    candidates.push(process.env.DSH_OMNI_FFMPEG_BIN.trim());
  }
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    const d = dir.trim();
    if (path.isAbsolute(d)) candidates.push(path.join(d, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"));
  }
  candidates.push(
    path.join(os.homedir(), ".local", "bin", "ffmpeg"),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg"
  );
  for (const p of candidates) {
    if (p && isExecutableFile(p)) return p;
  }
  return "";
}

export function createPrivateTempDir(prefix = "dsh-omni-media-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  };
  return { dir, cleanup };
}

export function buildFfmpegSecurityArgs(demuxer) {
  const allowed = String(demuxer || "").trim().toLowerCase();
  if (!["mov", "matroska", "wav", "ogg", "flac", "aac", "mp3", "amr"].includes(allowed)) {
    throw createMediaError("UNSUPPORTED_MEDIA_FORMAT", "不支持的媒体格式，已拒绝调用 ffmpeg。");
  }
  const args = [
    "-xerror", "-max_alloc", "134217728",
    "-protocol_whitelist", "file",
    "-format_whitelist", allowed
  ];
  if (allowed === "mov") {
    args.push("-enable_drefs", "0", "-use_absolute_path", "0");
  }
  args.push("-f", allowed);
  return args;
}

function makeAbortError(message = "媒体处理已取消") {
  const err = createMediaError("ABORTED", message);
  err.name = "AbortError";
  return err;
}

export function runFfmpeg(ffmpegBin, args, {
  signal,
  timeoutMs = FFMPEG_TIMEOUT_MS,
  maxStderrBytes = MAX_STDERR_BYTES,
  spawnFn = defaultSpawn
} = {}) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const stderrChunks = [];
    let stderrBytes = 0;

    let child;
    try {
      child = spawnFn(ffmpegBin, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH || "",
          HOME: process.env.HOME || os.homedir()
        }
      });
    } catch (err) {
      reject(createMediaError("FFMPEG_SPAWN_FAILED", `无法启动本地 ffmpeg：${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    const killChild = () => {
      try {
        if (child && !child.killed) child.kill("SIGKILL");
      } catch {}
    };

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(val);
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, Math.max(500, Number(timeoutMs) || FFMPEG_TIMEOUT_MS));
    timer.unref?.();

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stderr?.on?.("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes >= maxStderrBytes) return;
      const take = buf.subarray(0, maxStderrBytes - stderrBytes);
      stderrChunks.push(take);
      stderrBytes += take.length;
    });

    child.stdout?.on?.("data", () => {
      // 丢弃多余 stdout 防止管道背压阻塞
    });

    child.on("error", (err) => {
      if (aborted || signal?.aborted) {
        finishReject(makeAbortError());
        return;
      }
      finishReject(createMediaError("FFMPEG_EXEC_ERROR", `本地 ffmpeg 执行失败：${err instanceof Error ? err.message : String(err)}`));
    });

    child.on("close", (code, exitSignal) => {
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (aborted || signal?.aborted) {
        finishReject(makeAbortError());
        return;
      }
      if (timedOut) {
        finishReject(createMediaError("FFMPEG_TIMEOUT", `本地 ffmpeg 处理超时（超过 ${Math.round((Number(timeoutMs) || FFMPEG_TIMEOUT_MS) / 1000)} 秒），已中止。`));
        return;
      }
      finishResolve({ code, signal: exitSignal, stderr });
    });
  });
}

async function probeWithFfmpeg(ffmpegBin, inputPath, demuxer, opts) {
  const args = [
    "-hide_banner",
    "-nostdin",
    "-loglevel", "info",
    ...buildFfmpegSecurityArgs(demuxer),
    "-i", inputPath
  ];
  const res = await runFfmpeg(ffmpegBin, args, opts);
  return parseFfmpegProbeOutput(res.stderr);
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function listFrameFiles(tempDir, index) {
  const re = new RegExp(`^frame-${index}-\\d+\\.jpg$`);
  return fs
    .readdirSync(tempDir)
    .filter((name) => re.test(name))
    .sort()
    .map((name) => path.join(tempDir, name));
}

function checkDurationOrThrow(durationSec, maxDurationSec, kindLabel) {
  if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > maxDurationSec) {
    throw createMediaError(
      kindLabel === "视频" ? "VIDEO_DURATION_EXCEEDED" : "AUDIO_DURATION_EXCEEDED",
      `${kindLabel}时长超过上限（实际约 ${formatDurationLabel(durationSec)}，最多允许 ${maxDurationSec}s），未执行暗中截断。`
    );
  }
}

// Stop a malformed container before it fills disk. The guard is deliberately
// beyond the accepted PCM duration so a capped file can never pass as complete.
function wavGuard(maxSeconds) {
  return (maxSeconds + 1) * 32_000;
}

function readOutputWav(file, seconds, kind) {
  if (fs.statSync(file).size >= wavGuard(seconds)) {
    throw createMediaError("MEDIA_DURATION_EXCEEDED", `${kind}解码结果超过时长上限，已停止发送。`);
  }
  return inspectWavBuffer(fs.readFileSync(file));
}

export async function stageAndConvertAudio({
  bytes,
  ext,
  demuxer,
  tempDir,
  index,
  ffmpegBin = "",
  spawnFn = defaultSpawn,
  signal,
  timeoutMs = FFMPEG_TIMEOUT_MS,
  maxDurationSec = MAX_AUDIO_DURATION_SEC
}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length === 0) {
    throw createMediaError("EMPTY_MEDIA", "音频文件内容为空（0 字节）。");
  }
  if (looksLikeDangerousMediaHeader(buf)) {
    throw createMediaError("UNSAFE_MEDIA_FORMAT", "检测到疑似播放列表或外部引用清单内容，已拒绝作为音频处理。");
  }

  const outWavPath = path.join(tempDir, `audio-${index}.wav`);

  if (ext === ".wav") {
    const wavInfo = inspectWavBuffer(buf);
    if (wavInfo.valid && wavInfo.isPcm16Mono16k) {
      checkDurationOrThrow(wavInfo.durationSec, maxDurationSec, "音频");
      fs.writeFileSync(outWavPath, buf, { mode: 0o600 });
      return {
        audioPath: outWavPath,
        passthrough: true,
        durationSec: wavInfo.durationSec
      };
    }
  }

  const resolvedFfmpeg = ffmpegBin || resolveFfmpegBinary();
  if (!resolvedFfmpeg) {
    throw createMediaError(
      "FFMPEG_NOT_FOUND",
      "未在 PATH 或 ~/.local/bin 中找到本地 ffmpeg，无法转换该音频格式（16kHz 单声道 PCM16 WAV 可直接原样发送）。"
    );
  }

  const srcPath = path.join(tempDir, `src-audio-${index}${ext}`);
  fs.writeFileSync(srcPath, buf, { mode: 0o600 });
  const runOpts = { signal, timeoutMs, spawnFn };

  try {
    const probe = await probeWithFfmpeg(resolvedFfmpeg, srcPath, demuxer, runOpts);
    if (!probe.hasAudio) {
      throw createMediaError("AUDIO_TRACK_MISSING", "音频文件中未检测到有效音轨，无法发送给模型。");
    }
    checkDurationOrThrow(probe.durationSec, maxDurationSec, "音频");

    const convertArgs = [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-loglevel", "error",
      ...buildFfmpegSecurityArgs(demuxer),
      "-i", srcPath,
      "-map", "0:a:0",
      "-vn", "-sn", "-dn",
      "-ac", "1",
      "-ar", "16000",
      "-c:a", "pcm_s16le",
      "-fs", String(wavGuard(maxDurationSec)),
      "-f", "wav",
      outWavPath
    ];
    const conv = await runFfmpeg(resolvedFfmpeg, convertArgs, runOpts);
    if (conv.code !== 0 || !fs.existsSync(outWavPath)) {
      throw createMediaError("AUDIO_CONVERT_FAILED", `音频转换为 16kHz 单声道 WAV 失败，请检查文件格式是否完整。`);
    }
    const outWav = readOutputWav(outWavPath, maxDurationSec, "音频");
    if (!outWav.valid || outWav.dataSize <= 0) {
      throw createMediaError("AUDIO_CONVERT_INVALID", "转换后的 WAV 文件无效或为空，已中止发送。");
    }
    checkDurationOrThrow(outWav.durationSec, maxDurationSec, "音频");
    return {
      audioPath: outWavPath,
      passthrough: false,
      durationSec: outWav.durationSec ?? probe.durationSec
    };
  } finally {
    safeUnlink(srcPath);
  }
}

export async function stageAndConvertVideo({
  bytes,
  ext,
  demuxer,
  tempDir,
  index,
  supportsAudio = false,
  supportsImage = true,
  remainingImageSlots = MAX_VIDEO_FRAMES,
  remainingAudioSlots = 1,
  ffmpegBin = "",
  spawnFn = defaultSpawn,
  signal,
  timeoutMs = FFMPEG_TIMEOUT_MS,
  maxDurationSec = MAX_VIDEO_DURATION_SEC,
  maxFrames = MAX_VIDEO_FRAMES
}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length === 0) {
    throw createMediaError("EMPTY_MEDIA", "视频文件内容为空（0 字节）。");
  }
  if (looksLikeDangerousMediaHeader(buf)) {
    throw createMediaError("UNSAFE_MEDIA_FORMAT", "检测到疑似播放列表或外部引用清单内容，已拒绝作为视频处理。");
  }
  if (!supportsImage) {
    throw createMediaError("IMAGE_NOT_SUPPORTED", "当前模型未声明支持图像输入，无法接收视频抽帧画面。");
  }
  if (remainingImageSlots < 1) {
    throw createMediaError("TOO_MANY_IMAGES", "本轮图像与视频抽帧总数超过上限，请减少附件数量后重试。");
  }

  const resolvedFfmpeg = ffmpegBin || resolveFfmpegBinary();
  if (!resolvedFfmpeg) {
    throw createMediaError(
      "FFMPEG_NOT_FOUND",
      "未在 PATH 或 ~/.local/bin 中找到本地 ffmpeg，无法解析视频抽帧与音轨。"
    );
  }

  const srcPath = path.join(tempDir, `src-video-${index}${ext}`);
  fs.writeFileSync(srcPath, buf, { mode: 0o600 });
  const runOpts = { signal, timeoutMs, spawnFn };

  try {
    const probe = await probeWithFfmpeg(resolvedFfmpeg, srcPath, demuxer, runOpts);
    if (!probe.hasVideo && probe.hasAudio && [".webm", ".3gp", ".3g2", ".mp4"].includes(ext)) {
      // Browsers and Android recorders also use these containers for audio only.
      if (!supportsAudio) throw createMediaError("AUDIO_NOT_SUPPORTED", "当前模型未声明原声输入能力，无法发送此录音。");
      if (remainingAudioSlots < 1) throw createMediaError("TOO_MANY_AUDIO_ITEMS", "本轮音频数量超过上限。");
      const audio = await stageAndConvertAudio({ bytes: buf, ext, demuxer, tempDir, index, ffmpegBin: resolvedFfmpeg, ...runOpts });
      return { ...audio, framePaths: [], hasAudio: true, notice: "[此附件只有音轨，已附带完整原声。]" };
    }
    if (!probe.hasVideo) {
      throw createMediaError("VIDEO_TRACK_MISSING", "视频文件中未检测到有效视频画面轨。");
    }
    if (!(probe.durationSec > 0)) {
      throw createMediaError("VIDEO_DURATION_UNKNOWN", "无法确认短片时长，请先导出有完整时长信息的 MP4 文件。");
    }
    checkDurationOrThrow(probe.durationSec, maxDurationSec, "视频");

    if (probe.hasAudio && !supportsAudio) {
      throw createMediaError(
        "AUDIO_NOT_SUPPORTED",
        "该视频包含音轨，但当前模型未声明支持原声输入（audio）；本插件不会忽略音轨或降级为发送路径，请切换到支持 audio 的模型。"
      );
    }
    if (probe.hasAudio && remainingAudioSlots < 1) {
      throw createMediaError("TOO_MANY_AUDIO_ITEMS", "本轮音频与视频音轨数量超过上限，请减少附件后重试。");
    }

    let audioPath = null;
    if (probe.hasAudio) {
      audioPath = path.join(tempDir, `video-audio-${index}.wav`);
      const audioArgs = [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-loglevel", "error",
        ...buildFfmpegSecurityArgs(demuxer),
        "-i", srcPath,
        "-map", "0:a:0",
        "-vn", "-sn", "-dn",
        "-ac", "1",
        "-ar", "16000",
        "-c:a", "pcm_s16le",
        "-fs", String(wavGuard(maxDurationSec)),
        "-f", "wav",
        audioPath
      ];
      const audioRes = await runFfmpeg(resolvedFfmpeg, audioArgs, runOpts);
      if (audioRes.code !== 0 || !fs.existsSync(audioPath)) {
        throw createMediaError("VIDEO_AUDIO_EXTRACT_FAILED", "视频音轨提取失败，为避免忽略真实音轨已中止本次发送。");
      }
      const outWav = readOutputWav(audioPath, maxDurationSec, "视频音轨");
      if (!outWav.valid || outWav.dataSize <= 0) {
        throw createMediaError("VIDEO_AUDIO_EXTRACT_INVALID", "提取的视频音轨 WAV 无效或为空，已中止发送。");
      }
      checkDurationOrThrow(outWav.durationSec, maxDurationSec, "视频");
    }

    const effectiveDuration = probe.durationSec;
    const frameBudget = Math.min(maxFrames, remainingImageSlots);
    const intervalSec = chooseVideoSamplingInterval(effectiveDuration, frameBudget);
    const framePattern = path.join(tempDir, `frame-${index}-%03d.jpg`);

    const frameArgs = [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-loglevel", "error",
      ...buildFfmpegSecurityArgs(demuxer),
      "-i", srcPath,
      "-map", "0:V:0",
      "-an", "-sn", "-dn",
      "-vf", `fps=1/${intervalSec}:start_time=0:round=up,scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease,format=yuvj420p`,
      "-frames:v", String(frameBudget + 1),
      "-q:v", "4",
      "-f", "image2",
      framePattern
    ];
    const frameRes = await runFfmpeg(resolvedFfmpeg, frameArgs, runOpts);
    if (frameRes.code !== 0) {
      throw createMediaError("VIDEO_FRAME_EXTRACT_FAILED", "视频抽帧失败，无法安全解析画面内容。");
    }

    let framePaths = listFrameFiles(tempDir, index);
    if (framePaths.length === 0) {
      const singleArgs = [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-loglevel", "error",
        ...buildFfmpegSecurityArgs(demuxer),
        "-i", srcPath,
        "-map", "0:V:0",
        "-an", "-sn", "-dn",
        "-frames:v", "1",
        "-vf", "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease,format=yuvj420p",
        "-q:v", "4",
        "-f", "image2",
        path.join(tempDir, `frame-${index}-001.jpg`)
      ];
      const singleRes = await runFfmpeg(resolvedFfmpeg, singleArgs, runOpts);
      if (singleRes.code === 0) {
        framePaths = listFrameFiles(tempDir, index);
      }
    }

    if (framePaths.length === 0) {
      throw createMediaError("VIDEO_FRAME_EXTRACT_FAILED", "未能从视频中提取出任何有效画面帧。");
    }
    if (framePaths.length > maxFrames) {
      throw createMediaError(
        "VIDEO_DURATION_EXCEEDED",
        `视频抽帧数量超过上限（实际 ${framePaths.length} 帧，最多 ${maxFrames} 帧），未执行暗中截断。`
      );
    }
    if (framePaths.length > remainingImageSlots) {
      throw createMediaError("TOO_MANY_IMAGES", "本轮图像与视频抽帧总数超过上限，请减少附件数量后重试。");
    }

    const durLabel = formatDurationLabel(effectiveDuration);
    const durPart = durLabel ? `时长约 ${durLabel}，` : "";
    const timestamps = framePaths.map((_, i) => formatDurationLabel(i * intervalSec)).join("、");
    const notice = probe.hasAudio
      ? `[视频附件已解析：抽帧+音轨，非原生整段视频；${durPart}采样间隔 ${intervalSec}s，共 ${framePaths.length} 帧（时间点：${timestamps}）；已附带真实音轨 WAV。]`
      : `[视频附件已解析：抽帧+静音（无音轨），非原生整段视频；该视频未检测到音轨，${durPart}采样间隔 ${intervalSec}s，共 ${framePaths.length} 帧（时间点：${timestamps}）。]`;

    return {
      audioPath,
      framePaths,
      notice,
      hasAudio: probe.hasAudio,
      intervalSec,
      durationSec: effectiveDuration
    };
  } finally {
    safeUnlink(srcPath);
  }
}

export function stageImageBuffer({ bytes, ref = null, tempDir, index }) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length === 0) {
    throw createMediaError("EMPTY_MEDIA", "图片文件内容为空（0 字节）。");
  }
  const ext = detectImageExtension(buf, ref?.mediaType || ref?.mime || ref?.name || "");
  const imagePath = path.join(tempDir, `image-${index}${ext}`);
  fs.writeFileSync(imagePath, buf, { mode: 0o600 });
  return { imagePath, ext };
}
