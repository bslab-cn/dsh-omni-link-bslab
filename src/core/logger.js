import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_LOG_BYTES = 420 * 1024;
const KEEP_TAIL_BYTES = 128 * 1024;
const NEWLINE_SEARCH_WINDOW = 4096;

function isTestEnvironment() {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
    process.env.NODE_ENV === "test" ||
    process.execArgv.includes("--test")
  );
}

function isPathInsideDir(targetPath, dirPath) {
  const normTarget = path.resolve(targetPath);
  const normDir = path.resolve(dirPath);
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep;
  return normTarget.startsWith(prefix);
}

function isTempPath(filePath) {
  if (!filePath) return false;
  const candidates = [os.tmpdir(), "/tmp", "/private/tmp"];
  try {
    candidates.push(fs.realpathSync(os.tmpdir()));
  } catch {}
  return candidates.some((dir) => isPathInsideDir(filePath, dir));
}

/**
 * 从 UTF-8 日志 Buffer 尾部安全截断：
 * 跳过续字节（10xxxxxx），并在合理窗口内定位首个换行符，避免截断多字节字符或保留半截残行。
 */
export function sliceLogTailUtf8Safe(
  buf,
  keepTailBytes = KEEP_TAIL_BYTES,
  newlineSearchWindow = NEWLINE_SEARCH_WINDOW
) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const keep = Math.max(0, Number(keepTailBytes) || 0);
  if (keep === 0) return Buffer.alloc(0);
  if (data.length <= keep) return data;

  let start = data.length - keep;
  while (start < data.length && (data[start] & 0xc0) === 0x80) {
    start += 1;
  }
  const searchEnd = Math.min(data.length, start + Math.max(0, Number(newlineSearchWindow) || 0));
  const nlIdx = data.indexOf(0x0a, start);
  if (nlIdx !== -1 && nlIdx < searchEnd && nlIdx + 1 < data.length) {
    start = nlIdx + 1;
  }
  while (start < data.length && (data[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return data.subarray(start);
}

export function createRotatingLogger(logFilePath, options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Math.floor(Number(options.maxBytes))
    : MAX_LOG_BYTES;
  const keepTailBytes = Number.isFinite(Number(options.keepTailBytes)) && Number(options.keepTailBytes) >= 0
    ? Math.floor(Number(options.keepTailBytes))
    : KEEP_TAIL_BYTES;
  const checkEvery = Number.isFinite(Number(options.checkEvery)) && Number(options.checkEvery) > 0
    ? Math.floor(Number(options.checkEvery))
    : 32;
  const newlineSearchWindow = Number.isFinite(Number(options.newlineSearchWindow)) && Number(options.newlineSearchWindow) >= 0
    ? Math.floor(Number(options.newlineSearchWindow))
    : NEWLINE_SEARCH_WINDOW;

  const suppressed = !options.allowInTest && isTestEnvironment() && (
    options.skipInTest === true ||
    (path.basename(String(logFilePath || "")) === "runtime.log" && !isTempPath(logFilePath))
  );
  if (suppressed) {
    return function noopLog() {};
  }

  let writes = 0;
  return function log(message, meta) {
    try {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      const ts = new Date().toISOString();
      const suffix = meta !== undefined ? ` ${safeJson(meta)}` : "";
      fs.appendFileSync(logFilePath, `[${ts}] ${message}${suffix}\n`, "utf8");
      writes += 1;
      if (writes % checkEvery === 0) {
        const st = fs.statSync(logFilePath);
        if (st.size > maxBytes) {
          const buf = fs.readFileSync(logFilePath);
          fs.writeFileSync(logFilePath, sliceLogTailUtf8Safe(buf, keepTailBytes, newlineSearchWindow));
        }
      }
    } catch {
      // 日志失败绝不阻断主流程
    }
  };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
