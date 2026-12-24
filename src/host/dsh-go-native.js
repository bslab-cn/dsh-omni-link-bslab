// DSH Go native plugin integration (protocol v1) for dsh-omni-link-bslab.
// Mounts only when dsh-go-bridge exposes `ctx.dshGo`; pure desktop hosts ignore it.

const MAX_STRIP_LEN = 24;
const MAX_TITLE_LEN = 16;
const MAX_TOAST_LEN = 40;

const RANK_PRESETS = Object.freeze({
  codex: ["codex", "claude-code"],
  claude: ["claude-code", "codex"]
});

function isEnLocale(locale) {
  return typeof locale === "string" && locale.toLowerCase().startsWith("en");
}

function t(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

function truncateText(raw, maxLen) {
  const clean = String(raw ?? "").replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = [...clean];
  return chars.length > maxLen ? `${chars.slice(0, Math.max(1, maxLen - 1)).join("")}…` : clean;
}

function clampToast(raw) {
  return truncateText(raw, MAX_TOAST_LEN);
}

function inferRankPreset(ranking = []) {
  const first = String(ranking?.[0] || "").toLowerCase();
  if (first === "claude-code") return "claude";
  return "codex";
}

function toneForPercent(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "info";
  if (pct <= 10) return "bad";
  if (pct <= 30) return "warn";
  return "good";
}

export function buildOmniStripData({ registry, quotaStore }, locale = "zh-CN") {
  const states = registry?.listStates?.() || [];
  const onlineCount = states.filter((s) => s.status === "online").length;
  const pools = quotaStore?.read?.()?.pools || {};
  const codexWk = typeof pools.codex?.weekly === "number" ? Math.round(pools.codex.weekly) : null;
  const claudeWk = typeof pools["claude-code"]?.weekly === "number" ? Math.round(pools["claude-code"].weekly) : null;

  const segs = [];
  if (codexWk !== null) segs.push(`Codex${codexWk}%`);
  if (claudeWk !== null) segs.push(`Claude${claudeWk}%`);
  const text = segs.length > 0
    ? truncateText(`${t(locale, "多脑", "Omni")}·${segs.join("/")}`, MAX_STRIP_LEN)
    : truncateText(t(locale, `多脑 · ${onlineCount}池在线`, `Omni · ${onlineCount} live`), MAX_STRIP_LEN);

  const minWk = [codexWk, claudeWk].filter((n) => n !== null);
  const tone = onlineCount === 0
    ? "warn"
    : minWk.length > 0 && Math.min(...minWk) <= 10
      ? "bad"
      : "good";
  return { text, icon: "sparkle", tone };
}

export function buildOmniPanelData(
  { registry, slotsStore, quotaStore, ledger, sessions, codexDriver, getConfig },
  locale = "zh-CN",
  sessionId = ""
) {
  const cfg = getConfig?.() || {};
  const states = registry?.listStates?.() || [];
  const onlineCount = states.filter((s) => s.status === "online").length;
  const slots = slotsStore?.read?.() || { ranking: [] };
  const pools = quotaStore?.read?.()?.pools || {};
  const report = ledger?.getMonthReport?.() || { summary: { totalRuns: 0 } };
  const summary = report.summary || { totalRuns: 0 };
  const tier = codexDriver?.getServiceTier?.() || cfg.codexServiceTier || "default";
  const sessSummary = sessionId ? sessions?.getSessionSummary?.(sessionId) : null;

  const driverItems = states.map((s) => {
    const p = pools[s.id];
    let trailing = s.status === "online" ? t(locale, "在线", "Online") : t(locale, "离线", "Offline");
    if (s.status === "online") {
      const parts = [];
      if (typeof p?.weekly === "number") parts.push(`${t(locale, "周", "Wk")} ${Math.round(p.weekly)}%`);
      if (typeof p?.fiveHour === "number") parts.push(`5h ${Math.round(p.fiveHour)}%`);
      if (parts.length > 0) trailing = parts.join(" / ");
    }
    const subtitleParts = [
      s.status === "online" ? `${s.models.length} ${t(locale, "个模型", "models")}` : s.reason || "",
      p?.note || ""
    ].filter(Boolean);
    return {
      title: truncateText(s.displayName || s.id, 42),
      subtitle: truncateText(subtitleParts.join(" · ") || s.id, 72),
      trailing: truncateText(trailing, 28),
      icon: "sparkle",
      tone: s.status !== "online" ? "info" : toneForPercent(p?.weekly)
    };
  });

  const statusNoteParts = [
    `${t(locale, "顺位", "Rank")}: ${(slots.ranking || []).slice(0, 3).join(" → ") || "codex"}`,
    `Codex: ${tier === "priority" ? t(locale, "2倍速", "2x Priority") : t(locale, "标准", "Default")}`,
    `${t(locale, "审批", "Approval")}: ${cfg.approvalMode || "workspace-auto"}`
  ];
  if (sessSummary?.lastDriver) {
    statusNoteParts.push(`${t(locale, "本会话上次", "Last")}: ${sessSummary.lastDriver}`);
  }

  return {
    onlineDisplay: `${onlineCount}/${states.length}`,
    onlineTone: onlineCount > 0 ? "good" : "warn",
    runsDisplay: `${summary.totalRuns || 0}`,
    rankPreset: inferRankPreset(slots.ranking),
    approvalMode: String(cfg.approvalMode || "workspace-auto"),
    tierLabel: tier === "priority" ? t(locale, "Codex 加速：2倍速", "Codex: Priority 2x") : t(locale, "Codex 加速：标准", "Codex: Default"),
    statusText: truncateText(statusNoteParts.join(" · "), 180),
    drivers: driverItems
  };
}

export function buildOmniPanelView(locale = "zh-CN") {
  return {
    type: "stack",
    title: truncateText(t(locale, "多脑总控", "Omni Hub"), MAX_TITLE_LEN),
    children: [
      {
        type: "row",
        children: [
          { type: "metric", label: t(locale, "在线驱动", "Live"), value: { $: "data.onlineDisplay" }, tone: { $: "data.onlineTone" } },
          { type: "metric", label: t(locale, "本月出工", "Runs"), value: { $: "data.runsDisplay" }, tone: "info" }
        ]
      },
      { type: "callout", text: { $: "data.statusText" }, tone: "info" },
      { type: "list", items: { $: "data.drivers" } },
      {
        type: "options",
        id: "select-rank",
        selected: { $: "data.rankPreset" },
        options: [
          { value: "codex", label: t(locale, "顺位：Codex 优先", "Rank: Codex First"), description: "codex → claude-code" },
          { value: "claude", label: t(locale, "顺位：Claude 优先", "Rank: Claude First"), description: "claude-code → codex" }
        ]
      },
      {
        type: "options",
        id: "select-mode",
        selected: { $: "data.approvalMode" },
        options: [
          { value: "workspace-auto", label: t(locale, "审批：工作区自动+红线拦", "Mode: Workspace Auto") },
          { value: "strict", label: t(locale, "审批：全部写入弹窗", "Mode: Strict") },
          { value: "auto-safe", label: t(locale, "审批：宽松自动+红线拦", "Mode: Auto Safe") }
        ]
      },
      {
        type: "row",
        children: [
          { type: "button", id: "toggle-tier", label: { $: "data.tierLabel" }, tone: "info" },
          { type: "button", id: "probe-now", label: t(locale, "刷新状态", "Probe All"), tone: "good" }
        ]
      },
      {
        type: "row",
        children: [
          { type: "button", id: "clear-binding", label: t(locale, "解绑本会话旧线程", "Clear Session Binding"), tone: "warn" }
        ]
      }
    ]
  };
}

export function registerOmniDshGoNative(ctx, deps = {}) {
  const {
    registry,
    slotsStore,
    quotaStore,
    ledger,
    sessions,
    codexDriver,
    getConfig,
    setRuntimeOverride,
    syncAdapters,
    log
  } = deps;

  const listeners = new Set();
  const disposers = [];
  let disposed = false;

  const notifyChange = () => {
    if (disposed) return;
    for (const fn of [...listeners]) {
      try { fn(); } catch { listeners.delete(fn); }
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try { if (typeof fn === "function") fn(); } catch {}
    }
  };

  if (!ctx || typeof ctx.inject !== "function") {
    return { notifyChange, dispose };
  }

  let mountedService = null;
  const unmountService = () => {
    while (disposers.length > 0) { const fn = disposers.pop(); try { if (typeof fn === "function") fn(); } catch {} }
    mountedService = null;
  };
  ctx.inject(["dshGo"], (sub) => {
    if (disposed) return;
    const dshGo = sub?.get?.("dshGo") ?? sub?.dshGo;
    if (!dshGo || typeof dshGo.panel !== "function") return;
    if (mountedService === dshGo) return;
    if (mountedService) unmountService();
    mountedService = dshGo;

    const track = (h) => {
      if (typeof h === "function") disposers.push(h);
    };

    const subscribe = (builder) => (rawScope, emit, rawCaps) => {
      if (disposed || typeof emit !== "function") return () => {};
      const locale = String(rawCaps?.locale || "zh-CN");
      const sessionId = String(rawScope?.sessionId || "").trim();
      let active = true;
      let lastHash = "";
      const push = () => {
        if (!active || disposed) return;
        try {
          const next = builder(locale, sessionId);
          const hash = JSON.stringify(next);
          if (hash === lastHash) return;
          lastHash = hash;
          emit(next);
        } catch (err) {
          log?.("omni dshGo emit error", { error: String(err) });
        }
      };
      push();
      listeners.add(push);
      return () => {
        active = false;
        listeners.delete(push);
      };
    };

    if (typeof dshGo.strip === "function") {
      track(dshGo.strip("omni-strip", subscribe((locale) => buildOmniStripData({ registry, quotaStore }, locale))));
    }

    const panelDeps = { registry, slotsStore, quotaStore, ledger, sessions, codexDriver, getConfig };
    track(
      dshGo.panel("omni-panel", {
        view: (_scope, caps) => buildOmniPanelView(String(caps?.locale || "zh-CN")),
        data: subscribe((locale, sessionId) => buildOmniPanelData(panelDeps, locale, sessionId)),
        actions: {
          "select-rank": (scope, event) => {
            const locale = String(event?.locale || "zh-CN");
            const rawVal = event?.value && typeof event.value === "object" ? event.value.value : event?.value;
            const key = String(rawVal || "").trim().toLowerCase();
            const preset = RANK_PRESETS[key];
            if (!preset) return { toast: clampToast(t(locale, "无效顺位选项", "Invalid rank preset")) };
            slotsStore.setRanking(preset);
            notifyChange();
            return {
              patch: buildOmniPanelData(panelDeps, locale, String(scope?.sessionId || "")),
              toast: clampToast(t(locale, `已切顺位：${preset[0]} 优先`, `Rank: ${preset[0]} first`))
            };
          },
          "select-mode": (scope, event) => {
            const locale = String(event?.locale || "zh-CN");
            const rawVal = event?.value && typeof event.value === "object" ? event.value.value : event?.value;
            const mode = String(rawVal || "").trim().toLowerCase();
            if (!["workspace-auto", "strict", "auto-safe"].includes(mode)) {
              return { toast: clampToast(t(locale, "不支持的审批模式", "Unsupported mode")) };
            }
            setRuntimeOverride("approvalMode", mode);
            notifyChange();
            return {
              patch: buildOmniPanelData(panelDeps, locale, String(scope?.sessionId || "")),
              toast: clampToast(t(locale, `审批模式：${mode}`, `Approval: ${mode}`))
            };
          },
          "toggle-tier": (scope, event) => {
            const locale = String(event?.locale || "zh-CN");
            const cur = codexDriver?.getServiceTier?.() || "default";
            const next = cur === "priority" ? "default" : "priority";
            codexDriver?.setServiceTier?.(next);
            notifyChange();
            return {
              patch: buildOmniPanelData(panelDeps, locale, String(scope?.sessionId || "")),
              toast: clampToast(
                next === "priority"
                  ? t(locale, "Codex 已开 2 倍速优先通道", "Codex Priority 2x ON")
                  : t(locale, "Codex 已切标准通道", "Codex Default tier")
              )
            };
          },
          "probe-now": async (scope, event) => {
            const locale = String(event?.locale || "zh-CN");
            await registry.probeAll({ force: true });
            syncAdapters?.();
            notifyChange();
            return {
              patch: buildOmniPanelData(panelDeps, locale, String(scope?.sessionId || "")),
              toast: clampToast(t(locale, "状态与余量已刷新", "Pools refreshed"))
            };
          },
          "clear-binding": (scope, event) => {
            const locale = String(event?.locale || "zh-CN");
            const sid = String(scope?.sessionId || "").trim();
            if (!sid) return { toast: clampToast(t(locale, "请在具体会话内操作", "Open a session first")) };
            sessions.clearBinding(sid);
            notifyChange();
            return {
              patch: buildOmniPanelData(panelDeps, locale, sid),
              toast: clampToast(t(locale, "已解绑本会话旧线程", "Session bindings cleared"))
            };
          }
        }
      })
    );
  });

  if (typeof ctx.effect === "function") {
    ctx.effect(() => dispose);
  }
  return { notifyChange, dispose };
}
