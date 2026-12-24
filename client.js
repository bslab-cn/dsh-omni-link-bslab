// DSH Desktop lightweight control popover for dsh-omni-link-bslab (zero idle polling).
window.__ModuleLoader__.load({
  id: "dsh-omni-link-bslab",
  factory: (require, exports, module) => {
    const factoryExports = module?.exports ?? exports ?? {};
    const name = "dsh-omni-link-bslab-client";
    const inject = ["slots"];
    const CONTROL_API = "/api/dsh-omni-link-bslab/control";
    const STYLE_ID = "dsh-omni-link-bslab-client-style";

    const CSS = `
.dol-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.22));
  background: var(--dsw-alias-bg-surface, rgba(255,255,255,0.75));
  color: var(--dsw-alias-text-primary, inherit);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.dol-pill-btn:hover {
  border-color: rgba(59,130,246,0.45);
}
.dol-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
  display: inline-block;
}
.dol-pop {
  position: fixed;
  z-index: 2147483641;
  width: 340px;
  max-width: calc(100vw - 24px);
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.24));
  background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-surface, #ffffff));
  color: var(--dsw-alias-text-primary, #18181b);
  box-shadow: 0 16px 38px rgba(0,0,0,0.18), 0 2px 10px rgba(0,0,0,0.08);
  padding: 12px;
  font-size: 12px;
  line-height: 1.45;
}
.dol-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
  font-weight: 600;
  font-size: 13px;
}
.dol-mini-btn {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.22));
  background: transparent;
  color: inherit;
  border-radius: 8px;
  padding: 3px 8px;
  font-size: 11px;
  cursor: pointer;
}
.dol-mini-btn:hover {
  border-color: rgba(59,130,246,0.5);
}
.dol-mini-btn.active {
  background: rgba(16,185,129,0.14);
  border-color: rgba(16,185,129,0.5);
  color: #059669;
  font-weight: 600;
}
.dol-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
}
.dol-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.16));
  background: rgba(127,127,127,0.05);
}
.dol-sec {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--dsw-alias-border-l1, rgba(127,127,127,0.18));
}
.dol-sec-title {
  font-size: 11px;
  opacity: 0.72;
  margin-bottom: 5px;
}
.dol-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dol-toast {
  margin-top: 8px;
  font-size: 11.5px;
  color: #059669;
}
`;

    function ensureStyle() {
      if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = CSS;
      (document.head || document.documentElement).appendChild(el);
    }

    function resolveReact() {
      try { return require("react"); } catch { return null; }
    }
    function resolveReactDom() {
      try { return require("react-dom"); } catch { return null; }
    }

    function detectSessionId(props) {
      const p = props?.sessionId || props?.session?.id || props?.scope?.sessionId || "";
      if (typeof p === "string" && p.trim()) return p.trim();
      if (typeof window !== "undefined") {
        try {
          const href = `${window.location.pathname || ""} ${window.location.search || ""} ${window.location.hash || ""}`;
          const m = href.match(/session-[0-9a-f]{8}-[0-9a-f-]{12,}/i) || href.match(/session-[a-z0-9_-]{8,}/i);
          if (m && m[0]) return m[0];
        } catch {}
      }
      return "";
    }

    function createOmniButton() {
      const React = resolveReact();
      const ReactDOM = resolveReactDom();
      if (!React || typeof React.createElement !== "function") return null;
      const h = React.createElement;
      const { useState, useEffect, useRef, useCallback } = React;
      const createPortal = ReactDOM && typeof ReactDOM.createPortal === "function" ? ReactDOM.createPortal : null;

      return function OmniControlPill(props) {
        const sessionId = detectSessionId(props);
        const [open, setOpen] = useState(false);
        const [loading, setLoading] = useState(false);
        const [state, setState] = useState(null);
        const [toast, setToast] = useState("");
        const btnRef = useRef(null);
        const popRef = useRef(null);
        const mountedRef = useRef(true);

        const loadState = useCallback(async () => {
          if (mountedRef.current) setLoading(true);
          try {
            const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
            const res = await fetch(`${CONTROL_API}${qs}`, { credentials: "same-origin", cache: "no-store" });
            if (!res.ok) return;
            const json = await res.json();
            if (mountedRef.current && json?.ok) setState(json);
          } catch {
          } finally {
            if (mountedRef.current) setLoading(false);
          }
        }, [sessionId]);

        const runAction = useCallback(async (action, value) => {
          if (mountedRef.current) {
            setLoading(true);
            setToast("");
          }
          try {
            const res = await fetch(CONTROL_API, {
              method: "POST",
              credentials: "same-origin",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action, value, sessionId })
            });
            const json = await res.json();
            if (mountedRef.current && json?.ok) {
              setState(json);
              if (json.message) setToast(json.message);
            } else if (mountedRef.current) {
              setToast(json?.error || "操作失败");
            }
          } catch {
            if (mountedRef.current) setToast("网络异常");
          } finally {
            if (mountedRef.current) setLoading(false);
          }
        }, [sessionId]);

        useEffect(() => {
          mountedRef.current = true;
          return () => { mountedRef.current = false; };
        }, []);

        useEffect(() => {
          if (!open) return;
          loadState();
          const onDocDown = (e) => {
            if (btnRef.current?.contains?.(e.target) || popRef.current?.contains?.(e.target)) return;
            setOpen(false);
          };
          const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
          document.addEventListener("mousedown", onDocDown);
          document.addEventListener("keydown", onKey);
          return () => {
            document.removeEventListener("mousedown", onDocDown);
            document.removeEventListener("keydown", onKey);
          };
        }, [open, loadState]);

        let popStyle = { bottom: "64px", right: "24px" };
        if (open && btnRef.current && typeof btnRef.current.getBoundingClientRect === "function") {
          const rect = btnRef.current.getBoundingClientRect();
          const right = Math.max(12, (window.innerWidth || 1200) - rect.right);
          const bottom = Math.max(12, (window.innerHeight || 800) - rect.top + 8);
          popStyle = { bottom: `${bottom}px`, right: `${right}px` };
        }

        const drivers = Array.isArray(state?.drivers) ? state.drivers : [];
        const ranking = Array.isArray(state?.ranking) ? state.ranking : [];
        const firstRank = ranking[0] || "";
        const mode = state?.approvalMode || "workspace-auto";
        const tier = state?.codexServiceTier || "default";

        const popover = open
          ? h(
              "div",
              { ref: popRef, className: "dol-pop", style: popStyle, role: "dialog", "aria-label": "多脑总控" },
              h(
                "div",
                { className: "dol-head" },
                h("span", null, "多脑总控"),
                h(
                  "button",
                  { type: "button", className: "dol-mini-btn", disabled: loading, onClick: () => runAction("probe") },
                  loading ? "刷新中…" : "刷新状态"
                )
              ),
              h(
                "div",
                { className: "dol-list" },
                drivers.length === 0
                  ? h("div", { style: { opacity: 0.7 } }, loading ? "正在读取驱动状态…" : "暂无在线驱动")
                  : drivers.map((d) =>
                      h(
                        "div",
                        { key: d.id, className: "dol-card" },
                        h(
                          "div",
                          null,
                          h("div", { style: { fontWeight: 600 } }, d.displayName || d.id),
                          h("div", { style: { fontSize: "11px", opacity: 0.72 } }, d.status === "online" ? `${d.modelCount} 个模型${d.note ? ` · ${d.note}` : ""}` : d.reason || "离线")
                        ),
                        h(
                          "div",
                          { style: { fontWeight: 600, color: d.status !== "online" ? "#9ca3af" : (typeof d.weekly === "number" && d.weekly <= 20 ? "#ef4444" : "#10b981") } },
                          d.status !== "online"
                            ? "离线"
                            : typeof d.weekly === "number"
                              ? `周 ${d.weekly}%`
                              : "在线"
                        )
                      )
                    )
              ),
              h(
                "div",
                { className: "dol-sec" },
                h("div", { className: "dol-sec-title" }, "默认优先顺位"),
                h(
                  "div",
                  { className: "dol-row" },
                  [
                    ["codex", "Codex优先"],
                    ["claude", "Claude优先"]
                  ].map(([k, label]) =>
                    h(
                      "button",
                      {
                        key: k,
                        type: "button",
                        className: `dol-mini-btn${(k === "codex" && firstRank === "codex") || (k === "claude" && firstRank === "claude-code") ? " active" : ""}`,
                        onClick: () => runAction("rank", k)
                      },
                      label
                    )
                  )
                )
              ),
              h(
                "div",
                { className: "dol-sec" },
                h("div", { className: "dol-sec-title" }, "通道与安全审批"),
                h(
                  "div",
                  { className: "dol-row" },
                  h(
                    "button",
                    { type: "button", className: `dol-mini-btn${tier === "priority" ? " active" : ""}`, onClick: () => runAction("tier", tier === "priority" ? "default" : "priority") },
                    tier === "priority" ? "Codex 2倍速：开" : "Codex 2倍速：关"
                  ),
                  h(
                    "button",
                    { type: "button", className: "dol-mini-btn", onClick: () => runAction("mode", mode === "strict" ? "workspace-auto" : "strict") },
                    mode === "strict" ? "审批：严格" : "审批：工作区自动"
                  )
                )
              ),
              state?.ledgerSummary
                ? h(
                    "div",
                    { className: "dol-sec", style: { fontSize: "11px", opacity: 0.78, display: "flex", justifyContent: "space-between", alignItems: "center" } },
                    h("span", null, `本月出工 ${state.ledgerSummary.totalRuns || 0} 次`),
                    sessionId
                      ? h("button", { type: "button", className: "dol-mini-btn", onClick: () => runAction("clear") }, "解绑旧线程")
                      : null
                  )
                : null,
              toast ? h("div", { className: "dol-toast" }, toast) : null
            )
          : null;

        return h(
          React.Fragment,
          null,
          h(
            "button",
            {
              ref: btnRef,
              type: "button",
              className: "dol-pill-btn",
              "data-omni-control-btn": "1",
              title: "多脑总控：实时查余量、切顺位与安全审批模式（零常驻轮询）",
              onClick: () => setOpen((v) => !v)
            },
            h("span", { className: "dol-dot" }),
            h("span", null, "多脑")
          ),
          popover ? (createPortal && document.body ? createPortal(popover, document.body) : popover) : null
        );
      };
    }

    function apply(ctx) {
      const install = () => {
        ensureStyle();
        const OmniControlPill = createOmniButton();
        const disposers = [];
        if (OmniControlPill && ctx?.slots && typeof ctx.slots.inject === "function" && typeof ctx.slots.register === "function") {
          try {
            const off = ctx.slots.inject("conversation.input.right", () =>
              ctx.slots.register(
                { name: "conversation.input.right", id: "dsh-omni-control-pill", order: 39 },
                OmniControlPill
              )
            );
            if (typeof off === "function") disposers.push(off);
            else if (off?.dispose) disposers.push(() => off.dispose());
          } catch (err) {
            console.warn("[dsh-omni-link-bslab] failed to mount control pill:", err);
          }
        }
        return () => {
          for (const d of disposers) { try { d(); } catch {} }
          document.getElementById(STYLE_ID)?.remove();
        };
      };
      if (ctx && typeof ctx.effect === "function") ctx.effect(install);
      else install();
    }

    factoryExports.name = name;
    factoryExports.inject = inject;
    factoryExports.apply = apply;
    if (module && typeof module === "object") module.exports = factoryExports;
    return factoryExports;
  }
});
