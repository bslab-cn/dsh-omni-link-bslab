import {
  buildDeterministicRelayCard,
  extractSessionRelayFacts
} from "../core/handoff.js";

function formatCountdown(isoStr) {
  if (!isoStr) return "—";
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) return "—";
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return "已到重置点";
  const totalMin = Math.floor(diffMs / 60_000);
  const d = Math.floor(totalMin / (60 * 24));
  const h = Math.floor((totalMin % (60 * 24)) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}天${h}小时后`;
  if (h > 0) return `${h}小时${m}分后`;
  return `${Math.max(1, m)}分钟后`;
}

function renderStatusMarkdown({ registry, slotsStore, quotaStore, getConfig, codexDriver }) {
  const cfg = getConfig();
  const states = registry.listStates();
  const slots = slotsStore.read();
  const pools = quotaStore.listAvailablePools();

  const lines = [
    "### DSH Omni Link 多脑总控状态（`dsh-omni-link-bslab`）",
    `- **安全审批策略**：\`${cfg.approvalMode}\`（断网代理 / 越区写入 / \`rm -rf\` / \`git push\` / 敏感凭据硬红线始终强制拦截）`,
    `- **Codex 通道档位**：\`${codexDriver?.getServiceTier?.() || "default"}\``,
    `- **当前优先顺位**：${slots.ranking.map((x, i) => `${i + 1}. \`${x}\``).join(" → ")}`,
    "",
    "#### 驱动状态（未安装或未登录自动隐身）",
    "| 驱动 ID | 显示名 | 家族 | 状态 | 版本 | 模型数 | 说明 |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |"
  ];

  for (const s of states) {
    const icon = s.status === "online" ? "🟢 在线" : s.status === "circuit-open" ? "🔴 已熔断" : s.status === "disabled" ? "⚪ 已停用" : "⚫ 已隐身";
    lines.push(`| \`${s.id}\` | ${s.displayName} | ${s.family} | ${icon} | ${s.version || "—"} | ${s.models.length} | ${s.reason} |`);
  }

  if (pools.length > 0) {
    lines.push("", "#### 实时池余量");
    lines.push("| 池名称 | 5 小时剩余 | 周剩余额度 | 重置倒计时 | 备注 |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const p of pools) {
      const h5 = typeof p.fiveHour === "number" ? `**${p.fiveHour}%**` : "—";
      const wk = typeof p.weekly === "number" ? `**${p.weekly}%**` : "—";
      const rst = formatCountdown(p.weeklyResetAt || p.fiveHourResetAt);
      lines.push(`| ${p.label || p.key} | ${h5} | ${wk} | ${rst} | ${p.note || "—"} |`);
    }
  }

  lines.push(
    "",
    "> 常用命令：`/omni status` · `/omni rank` · `/omni mode` · `/omni attach` · `/omni handoff` · `/omni report` · `/omni doctor`"
  );
  return lines.join("\n");
}

function renderReportMarkdown(report) {
  if (!report.rows.length) {
    return `### ${report.month} 月度战绩账本\n\n本月尚无经由 \`dsh-omni-link-bslab\` 发起的调用记录。`;
  }
  const s = report.summary || { totalRuns: 0, okRuns: 0, errorRuns: 0, rateLimits: 0 };
  const lines = [
    `### ${report.month} 纯本地月度战绩账本`,
    `- **本月总出工**：${s.totalRuns} 次（成功 ${s.okRuns} / 异常 ${s.errorRuns} / 限流 ${s.rateLimits}）`,
    "",
    "| 驱动通道 | 出工次数 | 成功率 | 限流次数 | 平均首字 | 平均耗时 | 常用模型 |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |"
  ];
  for (const r of report.rows) {
    const ft = r.avgFirstTokenMs !== null ? `${(r.avgFirstTokenMs / 1000).toFixed(1)}s` : "—";
    const dur = `${(r.avgDurationMs / 1000).toFixed(1)}s`;
    const topModels = Object.entries(r.models)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([m, c]) => `${m}(${c})`)
      .join(", ");
    lines.push(`| \`${r.driverId}\` | ${r.runs} | **${r.successRate}%** | ${r.rateLimits} | ${ft} | ${dur} | ${topModels || "—"} |`);
  }
  return lines.join("\n");
}

const SUBCOMMAND_ALIASES = {
  status: "status",
  st: "status",
  drivers: "status",
  rank: "rank",
  mode: "mode",
  attach: "attach",
  threads: "attach",
  handoff: "handoff",
  relay: "handoff",
  report: "report",
  doctor: "doctor",
  tier: "tier",
  clear: "clear",
  help: "help",
  "状态": "status",
  "顺位": "rank",
  "模式": "mode",
  "审批": "mode",
  "接管": "attach",
  "交接单": "handoff",
  "交接": "handoff",
  "接力": "handoff",
  "接力单": "handoff",
  "战绩": "report",
  "体检": "doctor",
  "通道": "tier",
  "解绑": "clear",
  "帮助": "help"
};

function normalizeSubcommand(token) {
  const cleaned = String(token || "")
    .trim()
    .replace(/^[<\[（(\/]+/, "")
    .replace(/[>\]）)]+$/, "")
    .trim()
    .toLowerCase();
  if (!cleaned) return "status";
  return SUBCOMMAND_ALIASES[cleaned] || cleaned;
}

export function createOmniCommandDefinition(deps) {
  const {
    registry,
    slotsStore,
    quotaStore,
    sessions,
    ledger,
    getConfig,
    setRuntimeOverride,
    codexDriver,
    claudeDriver,
    syncAdapters,
    getHostSessionSnapshot
  } = deps;
  const displayedAttachLists = new Map();

  return {
    name: "omni",
    description: "DSH 多脑总控（status / rank / mode / attach / handoff / report / doctor）",
    input: {
      hint: "status | rank | mode | attach | handoff | report | doctor | tier | clear"
    },
    async handler(invocation) {
      const raw = String(invocation?.rawInput ?? invocation?.input ?? "").trim();
      const parts = raw ? raw.split(/\s+/) : [];
      const sub = parts.length === 0 ? "status" : normalizeSubcommand(parts[0]);
      const args = parts.slice(1).map((a) => a.replace(/^[<\[（(]+/, "").replace(/[>\]）)]+$/, ""));
      const sessionId = String(
        invocation?.agent?.session?.id ??
        invocation?.session?.id ??
        invocation?.sessionId ??
        ""
      ).trim();

      deps.log?.("command /omni invoked", { sub, argsCount: args.length, hasSessionId: Boolean(sessionId) });

      const reply = (text) => ({ kind: "success", text });
      const fail = (text) => ({ kind: "error", text });

      try {
        if (sub === "help") {
          return reply([
            "### `/omni` 命令速查",
            "- `/omni status`：查看在线驱动状态、余量与当前优先顺位",
            "- `/omni rank <d1> <d2> ...`：热修改全局优先顺位（如 `/omni rank codex claude-code`）",
            "- `/omni mode [workspace-auto|strict|auto-safe]`：查看或切换安全审批模式",
            "- `/omni attach [codex|claude-code] [序号或线程ID]`：查看并接管本机历史会话续聊",
            "- `/omni handoff [补充重点|取回]`：生成并暂存跨会话任务接力单，或取回最近交接单",
            "- `/omni report [YYYY-MM]`：查看纯本地月度战绩账本",
            "- `/omni doctor`：立即重新活体探测所有驱动并刷新模型与余量",
            "- `/omni tier [priority|default]`：切换 Codex 通道档位",
            "- `/omni clear [driverId]`：解绑当前会话的外部线程"
          ].join("\n"));
        }

        if (sub === "status") {
          return reply(renderStatusMarkdown({ registry, slotsStore, quotaStore, getConfig, codexDriver }));
        }

        if (sub === "doctor") {
          await registry.probeAll({ force: true });
          syncAdapters?.();
          return reply(`✅ 已完成全部驱动活体体检。\n\n${renderStatusMarkdown({ registry, slotsStore, quotaStore, getConfig, codexDriver })}`);
        }

        if (sub === "rank") {
          if (args.length === 0) return reply("用法：`/omni rank codex claude-code`");
          const next = slotsStore.setRanking(args);
          return reply(`✅ 已热更新优先顺位：${next.ranking.map((x, i) => `${i + 1}. \`${x}\``).join(" → ")}（立即生效）`);
        }

        if (sub === "mode") {
          const target = (args[0] || "").toLowerCase();
          if (!target) {
            return reply(`当前安全审批模式：\`${getConfig().approvalMode}\`。可选：\`workspace-auto\`（工作区内免打扰+硬红线必拦）、\`strict\`（全部写入/命令弹窗）、\`auto-safe\`（宽松自动+硬红线仍强制拦截）。`);
          }
          if (!["workspace-auto", "strict", "auto-safe"].includes(target)) {
            return reply("无效模式，请选 `workspace-auto`、`strict` 或 `auto-safe`。");
          }
          setRuntimeOverride("approvalMode", target);
          return reply(`✅ 安全审批模式已热切换为 \`${target}\`（断网代理、越区写入与破坏性命令硬红线始终强制拦截）。`);
        }

        if (sub === "tier") {
          const nextTier = args[0] ? codexDriver.setServiceTier(args[0]) : (codexDriver.getServiceTier() || "default");
          return reply(`✅ Codex 服务通道档位：\`${nextTier}\`（\`priority\` = 2 倍速优先通道，\`default\` = 标准速度）。`);
        }

        if (sub === "attach") {
          const first = (args[0] || "codex").toLowerCase();
          const driverId = first === "claude" || first === "claude-code" ? "claude-code" : "codex";
          const targetArg = (first === "codex" || first === "claude" || first === "claude-code") ? (args[1] || "") : args[0];
          const driver = driverId === "claude-code" ? claudeDriver : codexDriver;
          if (!driver || typeof driver.listThreads !== "function") {
            return reply(`驱动 \`${driverId}\` 当前未提供历史会话列表能力。`);
          }
          const listKey = `${sessionId}\0${driverId}`;
          const pinned = /^\d+$/.test(targetArg) ? displayedAttachLists.get(listKey) : null;
          const list = pinned || await driver.listThreads(12);
          if (!targetArg) {
            if (sessionId) displayedAttachLists.set(listKey, list.slice());
            if (list.length === 0) return reply(`未发现本机 \`${driverId}\` 历史会话。`);
            const rows = list.map((t, i) => `| ${i + 1} | \`${t.id.slice(0, 12)}…\` | ${t.cwd || "—"} | ${t.preview} |`);
            return reply([
              `### 本机 \`${driverId}\` 最近历史会话（发送 \`/omni attach ${driverId} <序号>\` 一键接管）`,
              "| 序号 | 线程 ID | 工作目录 | 摘要 |",
              "| :--- | :--- | :--- | :--- |",
              ...rows
            ].join("\n"));
          }
          if (!sessionId) return reply("未能识别当前 DSH 会话 ID，请在具体对话窗口中执行。");
          const idx = Number(targetArg);
          let picked = null;
          let tid = targetArg;
          if (/^\d+$/.test(targetArg)) {
            const snapshot = pinned || list;
            if (!Number.isInteger(idx) || idx < 1 || idx > snapshot.length) return fail(`编号超出当前列表范围（1–${snapshot.length}），未修改绑定。`);
            picked = snapshot[idx - 1];
            tid = picked.id;
          } else {
            const matches = list.filter((t) => t.id === targetArg || t.id.startsWith(targetArg));
            if (matches.length > 1) return fail("线程 ID 前缀有歧义，请输入完整线程 ID；绑定未修改。");
            picked = matches[0] || null;
            if (picked) tid = picked.id;
          }
          sessions.setBinding(sessionId, driverId, { threadId: tid, cwd: picked?.cwd || "" });
          return reply(`✅ 已将本机 \`${driverId}\` 线程 \`${tid}\` 绑定至当前 DSH 会话，切换至 \`${driverId}\` 发送消息即可续聊。`);
        }

        if (sub === "handoff") {
          const snapshot = typeof getHostSessionSnapshot === "function"
            ? getHostSessionSnapshot(sessionId, invocation)
            : null;
          const cwd = String(snapshot?.cwd || getConfig?.()?.defaultWorkspaceRoot || "").trim();
          const firstArg = String(args[0] || "").trim().toLowerCase();
          if (["get", "load", "last", "取回", "读取", "查看"].includes(firstArg)) {
            const pack = sessions.getRelayPack?.({ cwd });
            if (!pack) {
              return reply("当前未找到已暂存的交接单。请在原会话先执行 `/omni handoff` 生成。");
            }
            const label = pack.cwd ? `（工作目录：\`${pack.cwd}\`）` : "";
            return reply([
              `已取回最近暂存的交接单${label}（${pack.markdown.length} 字）：`,
              "",
              "```markdown",
              pack.markdown,
              "```"
            ].join("\n"));
          }

          const extraNote = args.join(" ").trim();
          const sessionSummary = sessionId ? sessions.getSessionSummary?.(sessionId) : null;
          const footprint = sessionId ? sessions.getTurnFootprint?.(sessionId) : null;
          const facts = extractSessionRelayFacts({
            events: Array.isArray(snapshot?.events) ? snapshot.events : [],
            messages: Array.isArray(snapshot?.messages) ? snapshot.messages : [],
            sessionSummary,
            footprint,
            cwd,
            extraNote
          });
          const card = buildDeterministicRelayCard(facts, { maxChars: 760 });
          sessions.saveRelayPack?.({
            cwd,
            sessionId,
            markdown: card,
            source: "deterministic"
          });
          return reply([
            `已生成并暂存任务接力单（${card.length} 字，可直接复制粘贴至新会话，或在新会话执行 \`/omni 交接单 取回\`）：`,
            "",
            "```markdown",
            card,
            "```"
          ].join("\n"));
        }

        if (sub === "report") {
          const month = args[0] || undefined;
          return reply(renderReportMarkdown(ledger.getMonthReport(month)));
        }

        if (sub === "clear") {
          if (!sessionId) return reply("请在具体会话内执行 `/omni clear`。");
          const requested = String(args[0] || "").toLowerCase();
          const clearId = requested === "claude" ? "claude-code" : requested;
          if (clearId && !["codex", "claude-code"].includes(clearId)) return fail(`未知驱动名 \`${requested}\`，绑定未修改。`);
          sessions.clearBinding(sessionId, clearId || undefined);
          return reply(`✅ 已清理当前会话的外部线程绑定${clearId ? `（仅 \`${clearId}\`）` : "（全部驱动）"}。`);
        }

        return reply([
          `未识别子命令 \`${parts[0]}\`，已展示当前状态（可用：\`status\` / \`rank\` / \`mode\` / \`attach\` / \`handoff\` / \`report\` / \`doctor\` / \`tier\` / \`clear\`）：`,
          "",
          renderStatusMarkdown({ registry, slotsStore, quotaStore, getConfig, codexDriver })
        ].join("\n"));
      } catch (err) {
        return fail(`❌ 执行 \`/omni ${sub}\` 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
}
