/**
 * 去品牌化驱动卡注册表（DriverRegistry）：
 * - 统一管理所有可热拔插驱动卡（codex / claude-code / 未来任意扩展驱动）；
 * - 活体探测（probe）：自动发现“已安装 + 已登录 + 协议健康”的驱动，退订/未登录/卸载自动静默隐身；
 * - 熔断隔离（circuit breaker）：任一驱动连续崩溃仅隔离该驱动并留诊断信息，绝不影响母舰及其他在线池。
 */
export class DriverRegistry {
  constructor({ log = () => {}, onTopologyChange = () => {} } = {}) {
    this.drivers = new Map();
    this.states = new Map();
    this.probeGeneration = new Map();
    this.log = log;
    this.onTopologyChange = onTopologyChange;
  }

  register(driver) {
    if (!driver || typeof driver.id !== "string" || !driver.id.trim()) {
      throw new Error("驱动卡必须提供有效 id");
    }
    this.drivers.set(driver.id, driver);
    this.states.set(driver.id, {
      id: driver.id,
      displayName: driver.displayName || driver.id,
      family: driver.family || driver.id,
      status: "unknown", // "online" | "offline" | "circuit-open" | "disabled" | "unknown"
      installed: false,
      loggedIn: false,
      version: "",
      reason: "尚未探测",
      models: [],
      quota: null,
      consecutiveFailures: 0,
      lastProbeAt: 0
    });
    return this;
  }

  get(driverId) {
    return this.drivers.get(String(driverId || ""));
  }

  getState(driverId) {
    return this.states.get(String(driverId || "")) || null;
  }

  listAll() {
    return Array.from(this.drivers.values());
  }

  listStates() {
    return Array.from(this.states.values()).map((s) => ({ ...s, models: [...s.models] }));
  }

  listOnlineIds() {
    return Array.from(this.states.values())
      .filter((s) => s.status === "online")
      .map((s) => s.id);
  }

  familyOf(driverId) {
    const id = String(driverId || "").toLowerCase();
    const d = this.drivers.get(driverId);
    const rawFam = String(d?.family || id).toLowerCase();
    if (rawFam.includes("openai") || id.includes("codex") || id.includes("openai")) return "openai";
    if (rawFam.includes("anthropic") || id.includes("claude") || id.includes("anthropic")) return "anthropic";
    if (rawFam.includes("google") || id.includes("agy") || id.includes("antigravity") || id.includes("gemini") || id.includes("google")) return "google";
    if (rawFam.includes("local") || id.includes("local")) return "local";
    return rawFam || id;
  }

  async probeOne(driverId, opts = {}) {
    const driver = this.drivers.get(driverId);
    const prev = this.states.get(driverId);
    if (!driver || !prev) return null;
    const generation = (this.probeGeneration.get(driverId) || 0) + 1;
    this.probeGeneration.set(driverId, generation);
    const prevOnline = prev.status === "online";

    if (typeof driver.isEnabled === "function" && !driver.isEnabled()) {
      const next = {
        ...prev,
        status: "disabled",
        reason: "已在配置中关闭",
        models: [],
        lastProbeAt: Date.now()
      };
      this.states.set(driverId, next);
      if (prevOnline) this.#emitChange();
      return next;
    }

    try {
      const res = await driver.probe(opts);
      if (this.probeGeneration.get(driverId) !== generation) return this.states.get(driverId) || null;
      const online = Boolean(res?.installed && res?.loggedIn && res?.ok !== false);
      const next = {
        ...prev,
        displayName: driver.displayName || prev.displayName,
        family: driver.family || prev.family,
        status: online ? "online" : "offline",
        installed: Boolean(res?.installed),
        loggedIn: Boolean(res?.loggedIn),
        version: String(res?.version || ""),
        reason: online ? "在线就绪" : String(res?.reason || "未安装或未登录，已自动隐身"),
        models: Array.isArray(res?.models) ? res.models : [],
        quota: res?.quota ?? prev.quota ?? null,
        consecutiveFailures: online ? 0 : prev.consecutiveFailures,
        lastProbeAt: Date.now()
      };
      this.states.set(driverId, next);
      if (prevOnline !== online || prev.models.length !== next.models.length) {
        this.#emitChange();
      }
      return next;
    } catch (err) {
      if (this.probeGeneration.get(driverId) !== generation) return this.states.get(driverId) || null;
      const failures = (prev.consecutiveFailures || 0) + 1;
      const next = {
        ...prev,
        status: failures >= 3 ? "circuit-open" : "offline",
        reason: `探测异常：${err instanceof Error ? err.message : String(err)}`,
        consecutiveFailures: failures,
        lastProbeAt: Date.now()
      };
      this.states.set(driverId, next);
      this.log(`driver probe failed (${driverId})`, { error: next.reason, failures });
      if (prevOnline) this.#emitChange();
      return next;
    }
  }

  async probeAll(opts = {}) {
    const ids = Array.from(this.drivers.keys());
    const results = await Promise.all(ids.map((id) => this.probeOne(id, opts)));
    return results.filter(Boolean);
  }

  markRuntimeFailure(driverId, reason) {
    const prev = this.states.get(driverId);
    if (!prev) return;
    const failures = (prev.consecutiveFailures || 0) + 1;
    const tripped = failures >= 3;
    const next = {
      ...prev,
      consecutiveFailures: failures,
      status: tripped ? "circuit-open" : prev.status,
      circuitOpenedAt: tripped ? Date.now() : (prev.circuitOpenedAt || 0),
      reason: tripped ? `连续异常已熔断隔离：${reason}（5 分钟后自动半开探测，或执行 /omni doctor 立即重检）` : prev.reason
    };
    this.states.set(driverId, next);
    if (tripped && prev.status === "online") {
      this.#emitChange();
    }
  }

  /**
   * 定期半开自愈巡检：处于熔断状态且已过冷却期（默认 5 分钟）的驱动卡自动重新探活恢复。
   */
  async recoverTrippedDrivers(cooldownMs = 5 * 60_000, now = Date.now()) {
    const recovered = [];
    for (const [id, st] of this.states) {
      if (st.status === "circuit-open" && st.circuitOpenedAt && now - st.circuitOpenedAt >= cooldownMs) {
        const res = await this.probeOne(id, { force: true });
        if (res?.status === "online") recovered.push(id);
      }
    }
    return recovered;
  }

  markRuntimeSuccess(driverId) {
    const prev = this.states.get(driverId);
    if (!prev) return;
    if (prev.consecutiveFailures > 0 || prev.status === "circuit-open") {
      this.states.set(driverId, {
        ...prev,
        consecutiveFailures: 0,
        status: "online",
        reason: "在线就绪"
      });
      if (prev.status !== "online") this.#emitChange();
    }
  }

  async disposeAll() {
    for (const driver of this.drivers.values()) {
      try {
        await driver.dispose?.();
      } catch {}
    }
  }

  #emitChange() {
    try {
      this.onTopologyChange(this.listOnlineIds());
    } catch {}
  }
}
