export const MAX_MEDIA_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_MEDIA_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_MEDIA_IMAGES = 12;
export const MAX_VIDEO_FRAMES = 8;
export const MAX_AUDIO_ITEMS = 6;
export const MAX_AUDIO_DURATION_SEC = 180;
export const MAX_VIDEO_DURATION_SEC = 60;
export const FFMPEG_TIMEOUT_MS = 30_000;

export const HOST_SUPPORTED_MODALITIES = Object.freeze(["text", "image"]);
export const CODEX_KNOWN_MODALITIES = Object.freeze(["text", "image", "audio"]);

const AUDIO_DEMUXER_BY_EXT = Object.freeze({
  ".wav": "wav",
  ".mp3": "mp3",
  ".m4a": "mov",
  ".aac": "aac",
  ".ogg": "ogg",
  ".oga": "ogg",
  ".opus": "ogg",
  ".amr": "amr",
  ".flac": "flac"
});

const VIDEO_DEMUXER_BY_EXT = Object.freeze({
  ".mp4": "mov",
  ".mov": "mov",
  ".3gp": "mov",
  ".3g2": "mov",
  ".m4v": "mov",
  ".webm": "matroska",
  ".mkv": "matroska"
});

const IMAGE_EXT_SET = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SHA256_ID_RE = /^sha256:([0-9a-f]{64})$/i;
const PATH_SPOOF_KEYS = Object.freeze(["path", "localPath", "filePath", "fsPath"]);

export function createMediaError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function isAbortError(err) {
  if (!err) return false;
  return err.name === "AbortError" || err.code === "ABORTED" || err.code === "ABORT_ERR";
}

export function getLowerExt(name = "") {
  const s = String(name || "").trim();
  const base = s.split(/[\\/]/).pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot).toLowerCase();
}

export function classifyFileExtension(name = "") {
  const ext = getLowerExt(name);
  if (Object.hasOwn(AUDIO_DEMUXER_BY_EXT, ext)) {
    return { kind: "audio", ext, demuxer: AUDIO_DEMUXER_BY_EXT[ext] };
  }
  if (Object.hasOwn(VIDEO_DEMUXER_BY_EXT, ext)) {
    return { kind: "video", ext, demuxer: VIDEO_DEMUXER_BY_EXT[ext] };
  }
  if (IMAGE_EXT_SET.has(ext)) {
    return { kind: "image", ext, demuxer: null };
  }
  return { kind: "other", ext, demuxer: null };
}

export function hasSpoofedPathField(ref) {
  if (!ref || typeof ref !== "object") return false;
  for (const key of PATH_SPOOF_KEYS) {
    if (Object.hasOwn(ref, key) && ref[key] !== undefined && ref[key] !== null && ref[key] !== "") {
      return true;
    }
  }
  return false;
}

/**
 * 校验附件引用合法性：
 * - 拒绝任何伪造本地路径字段（path / localPath / filePath / fsPath）；
 * - file 附件必须携带标准 sha256:<64位十六进制> attachmentId；
 * - 若声明 bytes，校验为非负整数且不超过单文件上限。
 */
export function validateAttachmentRef(ref, { requireSha256Id = true, allowLegacyBytes = false } = {}) {
  if (!ref || typeof ref !== "object") {
    return { ok: false, code: "INVALID_ATTACHMENT", message: "附件引用格式无效，已拒绝处理。" };
  }
  if (hasSpoofedPathField(ref)) {
    return {
      ok: false,
      code: "PATH_SPOOF_REJECTED",
      message: "检测到附件引用包含本地路径字段（path），为保障安全已拒绝处理，请通过宿主附件系统重新上传。"
    };
  }
  const rawId = typeof ref.attachmentId === "string" ? ref.attachmentId.trim() : "";
  let expectedSha256 = "";
  if (rawId) {
    const m = SHA256_ID_RE.exec(rawId);
    if (!m) {
      return {
        ok: false,
        code: "INVALID_ATTACHMENT_ID",
        message: "附件标识（attachmentId）格式无效，仅接受标准 sha256 摘要标识。"
      };
    }
    expectedSha256 = m[1].toLowerCase();
  } else if (requireSha256Id && !(allowLegacyBytes && (ref.bytes instanceof Uint8Array || Buffer.isBuffer(ref.bytes)))) {
    return {
      ok: false,
      code: "MISSING_ATTACHMENT_ID",
      message: "附件缺少有效的 sha256 attachmentId，拒绝按路径或伪造引用读取。"
    };
  }

  let expectedBytes = null;
  if (ref.bytes !== undefined && ref.bytes !== null && !(allowLegacyBytes && (ref.bytes instanceof Uint8Array || Buffer.isBuffer(ref.bytes)))) {
    const n = Number(ref.bytes);
    if (!Number.isInteger(n) || n < 0) {
      return { ok: false, code: "INVALID_ATTACHMENT_SIZE", message: "附件声明大小无效。" };
    }
    if (n === 0) {
      return { ok: false, code: "EMPTY_MEDIA", message: "附件内容为空（0 字节），无法作为媒体输入。" };
    }
    if (n > MAX_MEDIA_FILE_BYTES) {
      return {
        ok: false,
        code: "MEDIA_TOO_LARGE",
        message: `单个媒体文件超过上限（最大 ${Math.round(MAX_MEDIA_FILE_BYTES / (1024 * 1024))} MiB），未执行暗中截断。`
      };
    }
    expectedBytes = n;
  }

  return {
    ok: true,
    attachmentId: rawId,
    expectedSha256,
    expectedBytes
  };
}

/**
 * 解析 RIFF/WAVE 头部，判断是否已为 16kHz 单声道 PCM16 WAV。
 * 符合条件时可直接原样字节落盘，避免无谓重编码。
 */
export function inspectWavBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (buf.length < 44) {
    return { valid: false, isPcm16Mono16k: false };
  }
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return { valid: false, isPcm16Mono16k: false };
  }
  let offset = 12;
  let fmt = null;
  let dataSize = 0;
  let sawData = false;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = bodyStart + chunkSize;
    if (bodyEnd > buf.length) {
      return { valid: false, isPcm16Mono16k: false };
    }
    if (chunkId === "fmt " && chunkSize >= 16) {
      fmt = {
        audioFormat: buf.readUInt16LE(bodyStart),
        channels: buf.readUInt16LE(bodyStart + 2),
        sampleRate: buf.readUInt32LE(bodyStart + 4),
        byteRate: buf.readUInt32LE(bodyStart + 8),
        blockAlign: buf.readUInt16LE(bodyStart + 12),
        bitsPerSample: buf.readUInt16LE(bodyStart + 14)
      };
    } else if (chunkId === "data") {
      sawData = true;
      dataSize += chunkSize;
    }
    offset = bodyEnd + (chunkSize & 1);
  }
  if (!fmt || !sawData || dataSize <= 0) {
    return { valid: false, isPcm16Mono16k: false };
  }
  const durationSec = fmt.byteRate > 0 ? dataSize / fmt.byteRate : null;
  const isPcm16Mono16k =
    fmt.audioFormat === 1 &&
    fmt.channels === 1 &&
    fmt.sampleRate === 16000 &&
    fmt.byteRate === 32000 && fmt.blockAlign === 2 &&
    dataSize % 2 === 0 && buf.readUInt32LE(4) + 8 === buf.length &&
    fmt.bitsPerSample === 16 &&
    dataSize > 0;
  return {
    valid: true,
    isPcm16Mono16k,
    audioFormat: fmt.audioFormat,
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    bitsPerSample: fmt.bitsPerSample,
    dataSize,
    durationSec: isPcm16Mono16k ? dataSize / (16000 * 2) : durationSec
  };
}

/**
 * 拦截伪装为音视频扩展名的播放列表、XML 清单或外部 URI 指针内容。
 */
export function looksLikeDangerousMediaHeader(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (buf.length === 0) return false;
  const head = buf.subarray(0, Math.min(buf.length, 256)).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  const lower = head.toLowerCase();
  if (
    lower.startsWith("#extm3u") ||
    lower.startsWith("[playlist]") ||
    lower.startsWith("ffconcat") ||
    lower.startsWith("<?xml") ||
    lower.startsWith("<mpd") ||
    lower.startsWith("<smil") ||
    lower.startsWith("<asx") ||
    /^(?:https?|rtsp|rtmp|mms|file|subfile|concat):\/\//i.test(head)
  ) {
    return true;
  }
  return false;
}

export function detectImageExtension(bytes, fallbackMimeOrName = "") {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (buf.length >= 6 && (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a")) {
    return ".gif";
  }
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return ".webp";
  }
  const s = String(fallbackMimeOrName || "").toLowerCase();
  if (s.includes("jpeg") || s.includes("jpg")) return ".jpg";
  if (s.includes("webp")) return ".webp";
  if (s.includes("gif")) return ".gif";
  return ".png";
}

export function parseFfmpegProbeOutput(stderrText = "") {
  const text = String(stderrText || "");
  const hasVideo = text.split(/\r?\n/).some((l) => /Stream\s+#\d+:\d+.*?:\s*Video:/i.test(l) && !/\(attached pic\)/i.test(l));
  const hasAudio = /Stream\s+#\d+:\d+[^\n]*?:\s*Audio:/i.test(text);
  const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i.exec(text);
  let durationSec = null;
  if (dm) {
    const h = Number(dm[1]);
    const m = Number(dm[2]);
    const s = Number(dm[3]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      durationSec = h * 3600 + m * 60 + s;
    }
  }
  return { hasVideo, hasAudio, durationSec };
}

export function chooseVideoSamplingInterval(durationSec, maxFrames = MAX_VIDEO_FRAMES) {
  const cap = Math.max(1, Math.floor(Number(maxFrames) || MAX_VIDEO_FRAMES));
  if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0) {
    return 2;
  }
  if (durationSec <= cap) return 1;
  return Math.max(1, Math.ceil(durationSec / cap));
}

export function formatDurationLabel(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "";
  const rounded = Math.round(sec * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
}

export function filterHostSupportedModalities(modalities = []) {
  if (!Array.isArray(modalities)) return ["text"];
  const out = [];
  for (const m of modalities) {
    if (HOST_SUPPORTED_MODALITIES.includes(m) && !out.includes(m)) {
      out.push(m);
    }
  }
  return out.length > 0 ? out : ["text"];
}
