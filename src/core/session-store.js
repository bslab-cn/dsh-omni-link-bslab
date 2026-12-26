import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_STATE_DIR, ensureDir, readJsonSafe, writeJsonAtomic } from "./config.js";

/**
 * 统一会话绑定存储（~/.dsh/omni-link/sessions.json）：
 * 同一个 DSH sessionId 可同时绑定多个驱动卡的外部会话 ID（例如 codexThreadId、claudeSessionId），
 * 为跨脑无缝续聊与历史线程接管（/omni attach）提供持久化锚点。
 */
export class SessionStore {
  constructor(stateDir = DEFAULT_STATE_DIR) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, "sessions.json");
    this.relayPacksPath = path.join(stateDir, "relay-packs.json");
    this.mediaDir = path.join(stateDir, "media");
    this.bindingVersions = new Map();
  }

  getBindingVersion(sessionId) { return this.bindingVersions.get(String(sessionId || "").trim()) || 0; }

  readAll() {
    const raw = readJsonSafe(this.filePath, null);
    if (!raw || typeof raw !== "object" || !raw.sessions || typeof raw.sessions !== "object") {
      return { version: 1, sessions: {} };
    }
    return { version: 1, sessions: { ...raw.sessions } };
  }

  getBinding(sessionId, driverId) {
    const sid = String(sessionId || "").trim();
    const did = String(driverId || "").trim();
    if (!sid || !did) return null;
    const all = this.readAll();
    const entry = all.sessions[sid];
    if (!entry || typeof entry !== "object") return null;
    const rec = entry.drivers?.[did];
    return rec && typeof rec === "object" ? { ...rec } : null;
  }

  setBinding(sessionId, driverId, binding) {
    const sid = String(sessionId || "").trim();
    const did = String(driverId || "").trim();
    if (!sid || !did) return null;
    const all = this.readAll();
    const entry = all.sessions[sid] && typeof all.sessions[sid] === "object"
      ? { ...all.sessions[sid], drivers: { ...(all.sessions[sid].drivers || {}) } }
      : { updatedAt: "", drivers: {} };
    entry.drivers[did] = {
      ...(entry.drivers[did] || {}),
      ...binding,
      updatedAt: new Date().toISOString()
    };
    entry.lastDriver = did;
    entry.updatedAt = new Date().toISOString();
    all.sessions[sid] = entry;
    this.#pruneOld(all.sessions, 200);
    writeJsonAtomic(this.filePath, all);
    this.bindingVersions.set(sid, this.getBindingVersion(sid) + 1);
    return entry.drivers[did];
  }

  clearBinding(sessionId, driverId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return;
    this.bindingVersions.set(sid, this.getBindingVersion(sid) + 1);
    const all = this.readAll();
    const entry = all.sessions[sid];
    if (!entry) return;
    if (!driverId) {
      delete all.sessions[sid];
    } else if (entry.drivers) {
      delete entry.drivers[driverId];
    }
    writeJsonAtomic(this.filePath, all);
  }

  getSessionSummary(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const all = this.readAll();
    return all.sessions[sid] || null;
  }

  recordTurnFootprint(sessionId, footprint) {
    const sid = String(sessionId || "").trim();
    if (!sid || !footprint || typeof footprint !== "object") return null;
    const all = this.readAll();
    const entry = all.sessions[sid] && typeof all.sessions[sid] === "object"
      ? { ...all.sessions[sid], drivers: { ...(all.sessions[sid].drivers || {}) } }
      : { updatedAt: "", drivers: {} };
    const existingRecent = Array.isArray(entry.recentFiles) ? entry.recentFiles : [];
    const incomingFiles = Array.isArray(footprint.touchedFiles) ? footprint.touchedFiles : [];
    const mergedRecent = [];
    for (const f of [...incomingFiles, ...existingRecent]) {
      const clean = String(f || "").trim();
      if (!clean || mergedRecent.includes(clean)) continue;
      mergedRecent.push(clean);
      if (mergedRecent.length >= 12) break;
    }
    entry.lastFootprint = {
      driverId: String(footprint.driverId || ""),
      model: String(footprint.model || ""),
      touchedFiles: incomingFiles.slice(0, 8),
      commands: Array.isArray(footprint.commands) ? footprint.commands.slice(-4) : [],
      lastError: typeof footprint.lastError === "string" ? footprint.lastError : "",
      updatedAt: new Date().toISOString()
    };
    entry.recentFiles = mergedRecent;
    entry.updatedAt = new Date().toISOString();
    all.sessions[sid] = entry;
    this.#pruneOld(all.sessions, 200);
    writeJsonAtomic(this.filePath, all);
    return entry.lastFootprint;
  }

  getTurnFootprint(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const entry = this.getSessionSummary(sid);
    if (!entry || typeof entry !== "object") return null;
    if (!entry.lastFootprint && (!Array.isArray(entry.recentFiles) || entry.recentFiles.length === 0)) {
      return null;
    }
    return {
      ...(entry.lastFootprint && typeof entry.lastFootprint === "object" ? entry.lastFootprint : {}),
      recentFiles: Array.isArray(entry.recentFiles) ? [...entry.recentFiles] : []
    };
  }

  saveRelayPack({ cwd = "", sessionId = "", markdown = "", source = "deterministic" } = {}) {
    const text = String(markdown || "").trim();
    if (!text) return null;
    const key = normalizeRelayKey(cwd);
    const raw = readJsonSafe(this.relayPacksPath, null);
    const packs = raw && typeof raw === "object" && raw.packs && typeof raw.packs === "object"
      ? { ...raw.packs }
      : {};
    const record = {
      key,
      cwd: String(cwd || "").trim(),
      sessionId: String(sessionId || "").trim(),
      markdown: text,
      source: String(source || "deterministic"),
      updatedAt: new Date().toISOString()
    };
    packs[key] = record;
    const entries = Object.entries(packs);
    if (entries.length > 20) {
      entries.sort((a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0));
      for (const [k] of entries.slice(20)) {
        delete packs[k];
      }
    }
    writeJsonAtomic(this.relayPacksPath, {
      version: 1,
      latestKey: key,
      packs
    });
    return record;
  }

  getRelayPack({ cwd = "" } = {}) {
    const raw = readJsonSafe(this.relayPacksPath, null);
    if (!raw || typeof raw !== "object" || !raw.packs || typeof raw.packs !== "object") {
      return null;
    }
    const key = normalizeRelayKey(cwd);
    if (key && raw.packs[key]) {
      return { ...raw.packs[key] };
    }
    if (raw.latestKey && raw.packs[raw.latestKey]) {
      return { ...raw.packs[raw.latestKey] };
    }
    return null;
  }

  stageImageBytes(bytes, mime = "image/png", sessionId = "default") {
    ensureDir(this.mediaDir);
    const ext = mimeToExt(mime);
    const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const safeSid = String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const filePath = path.join(this.mediaDir, `${safeSid}-${hash}${ext}`);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, bytes, { mode: 0o600 });
    }
    return filePath;
  }

  sweepOldMedia(maxAgeMs = 7 * 24 * 60 * 60_000) {
    try {
      if (!fs.existsSync(this.mediaDir)) return 0;
      const now = Date.now();
      let removed = 0;
      for (const name of fs.readdirSync(this.mediaDir)) {
        const full = path.join(this.mediaDir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
            fs.unlinkSync(full);
            removed += 1;
          }
        } catch {}
      }
      return removed;
    } catch {
      return 0;
    }
  }

  #pruneOld(sessions, limit) {
    const entries = Object.entries(sessions);
    if (entries.length <= limit) return;
    entries.sort((a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0));
    for (const [k] of entries.slice(limit)) {
      delete sessions[k];
    }
  }
}

function normalizeRelayKey(cwd) {
  const raw = String(cwd || "").trim();
  if (!raw) return "__default__";
  try {
    return path.resolve(raw);
  } catch {
    return raw;
  }
}

function mimeToExt(mime) {
  const s = String(mime || "").toLowerCase();
  if (s.includes("jpeg") || s.includes("jpg")) return ".jpg";
  if (s.includes("webp")) return ".webp";
  if (s.includes("gif")) return ".gif";
  return ".png";
}
