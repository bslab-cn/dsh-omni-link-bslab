import fs from "node:fs";
import path from "node:path";

const MAX_LOG_BYTES = 420 * 1024;
const KEEP_TAIL_BYTES = 128 * 1024;

export function createRotatingLogger(logFilePath) {
  let writes = 0;
  return function log(message, meta) {
    try {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      const ts = new Date().toISOString();
      const suffix = meta !== undefined ? ` ${safeJson(meta)}` : "";
      fs.appendFileSync(logFilePath, `[${ts}] ${message}${suffix}\n`, "utf8");
      writes += 1;
      if (writes % 32 === 0) {
        const st = fs.statSync(logFilePath);
        if (st.size > MAX_LOG_BYTES) {
          const buf = fs.readFileSync(logFilePath);
          fs.writeFileSync(logFilePath, buf.subarray(Math.max(0, buf.length - KEEP_TAIL_BYTES)));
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
