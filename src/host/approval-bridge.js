import { evaluateSafetyAction } from "../core/safety-gate.js";

/**
 * 统一审批与交互提问桥（ApprovalBridge）：
 * - 对所有驱动卡（Codex / Claude Code / 未来新驱动）一视同仁执行母舰安全红线评估；
 * - 未触红线且符合策略的常规操作静默放行；
 * - 触发硬红线或需人工确认的操作，经 DSH `ctx.userQuestions` 在桌面端/手机端 DSH Go 弹出清晰中文大按钮卡；
 * - 若无交互前端可用（headless 或异常断连），严格 Fail-Closed 拒绝执行，绝不静默越权。
 */
export class ApprovalBridge {
  constructor({ getConfig, getUserQuestions, resolveAgent, log = () => {} }) {
    this.getConfig = getConfig;
    this.getUserQuestions = getUserQuestions;
    this.resolveAgent = resolveAgent;
    this.log = log;
    this.sessionAllowKeys = new Map(); // sessionId -> Set<string>
  }

  #sessionKeySet(sessionId) {
    const sid = String(sessionId || "__global__");
    let set = this.sessionAllowKeys.get(sid);
    if (!set) {
      set = new Set();
      this.sessionAllowKeys.set(sid, set);
    }
    return set;
  }

  /**
   * 审批一条命令、文件改动、工具调用或权限扩张请求。
   * 返回 { decision: "accept" | "acceptForSession" | "decline", reason: string, hardRedline: boolean }
   */
  async decideAction({
    sessionId = "",
    driverId = "",
    kind = "tool",
    toolName = "",
    command = "",
    paths = [],
    cwd = "",
    workspaceRoot = "",
    detail = "",
    signal
  }) {
    const cfg = this.getConfig?.() || {};
    const evalRes = evaluateSafetyAction({
      kind,
      command,
      paths,
      cwd,
      workspaceRoot: workspaceRoot || cfg.defaultWorkspaceRoot || cwd,
      extraAllowedRoots: cfg.extraAllowedRoots || [],
      approvalMode: cfg.approvalMode || "workspace-auto"
    });

    if (!evalRes.requiresUserApproval) {
      return { decision: "accept", reason: evalRes.summaryZh, hardRedline: false };
    }

    // 非硬红线项，检查是否已在当前会话点过“本会话允许”
    const rememberKey = `${driverId}:${kind}:${toolName || command.split(/\s+/)[0] || "op"}`;
    if (!evalRes.hardRedline && this.#sessionKeySet(sessionId).has(rememberKey)) {
      return { decision: "acceptForSession", reason: "已命中本会话放行许可", hardRedline: false };
    }

    const uq = this.getUserQuestions?.();
    if (!uq || typeof uq.ask !== "function") {
      this.log("approval denied (no userQuestions UI available)", { driverId, kind, ruleIds: evalRes.ruleIds });
      return {
        decision: "decline",
        reason: `${evalRes.summaryZh}（当前无交互审批界面，按安全原则默认拒绝）`,
        hardRedline: evalRes.hardRedline
      };
    }

    const titlePrefix = evalRes.hardRedline ? "🚨 安全红线拦截" : "⚠️ 操作确认";
    const targetSummary = buildActionSummary({ driverId, kind, toolName, command, paths, cwd, detail });
    const options = evalRes.hardRedline
      ? [
          { label: "拒绝执行（推荐）", description: "拦截本次高危操作，让模型改用更安全的替代方案" },
          { label: "仅允许本次执行", description: "我已核对具体命令与路径，单次放行" }
        ]
      : [
          { label: "允许本次", description: "仅批准当前这一步操作" },
          { label: "本会话同类放行", description: "当前会话内同类非红线操作不再重复弹窗" },
          { label: "拒绝", description: "阻止执行并告知模型调整" }
        ];

    try {
      const agent = sessionId && this.resolveAgent ? await this.resolveAgent(sessionId) : undefined;
      const ans = await uq.ask({
        questions: [
          {
            id: "omni_approval",
            header: titlePrefix,
            question: `${evalRes.summaryZh}\n\n${targetSummary}`,
            options,
            multiSelect: false
          }
        ],
        ...(agent !== undefined ? { agent } : {}),
        ...(signal ? { signal } : {})
      });
      const picked = String(ans?.answers?.[0]?.selected?.[0] || ans?.answers?.[0]?.custom || "").trim();
      if (picked.includes("本会话")) {
        if (!evalRes.hardRedline) {
          this.#sessionKeySet(sessionId).add(rememberKey);
        }
        return { decision: "acceptForSession", reason: "用户批准本会话放行", hardRedline: evalRes.hardRedline };
      }
      if (picked.includes("允许")) {
        return { decision: "accept", reason: "用户批准本次执行", hardRedline: evalRes.hardRedline };
      }
      return { decision: "decline", reason: "用户已拒绝本次操作", hardRedline: evalRes.hardRedline };
    } catch (err) {
      this.log("approval prompt failed -> fail-closed decline", { error: String(err) });
      return {
        decision: "decline",
        reason: `审批交互中断，按安全原则已拒绝（${err instanceof Error ? err.message : String(err)}）`,
        hardRedline: evalRes.hardRedline
      };
    }
  }

  /**
   * 转发驱动卡向用户提出的多选题/输入题（如 Codex `item/tool/requestUserInput`）。
   */
  async askUserQuestions({ sessionId = "", questions = [], signal }) {
    const uq = this.getUserQuestions?.();
    if (!uq || typeof uq.ask !== "function" || !Array.isArray(questions) || questions.length === 0) {
      return { answers: {} };
    }
    const mapped = questions.map((q, idx) => ({
      id: String(q.id || `q_${idx}`),
      header: q.header ? String(q.header) : "需要你的选择",
      question: String(q.question || q.prompt || "请确认下一步"),
      options: Array.isArray(q.options) && q.options.length > 0
        ? q.options.map((opt) =>
            typeof opt === "string"
              ? { label: opt }
              : { label: String(opt.label || opt.value || ""), ...(opt.description ? { description: String(opt.description) } : {}) }
          )
        : undefined,
      multiSelect: Boolean(q.multiSelect || q.isMultiSelect)
    }));

    try {
      const agent = sessionId && this.resolveAgent ? await this.resolveAgent(sessionId) : undefined;
      const res = await uq.ask({
        questions: mapped,
        ...(agent !== undefined ? { agent } : {}),
        ...(signal ? { signal } : {})
      });
      const out = {};
      for (const item of res?.answers || []) {
        const vals = [];
        if (Array.isArray(item.selected)) vals.push(...item.selected.map(String).filter(Boolean));
        if (item.custom) vals.push(String(item.custom));
        out[item.id] = { answers: vals };
      }
      return { answers: out };
    } catch {
      return { answers: {} };
    }
  }
}

function buildActionSummary({ driverId, kind, toolName, command, paths, cwd, detail }) {
  const lines = [];
  if (driverId) lines.push(`- 驱动通道：${driverId}`);
  if (toolName) lines.push(`- 操作类型：${toolName} (${kind})`);
  else lines.push(`- 操作类型：${kind}`);
  if (cwd) lines.push(`- 工作目录：${cwd}`);
  if (command) {
    const shortCmd = command.length > 260 ? `${command.slice(0, 260)}...` : command;
    lines.push(`- 待执行命令：\`${shortCmd}\``);
  }
  if (Array.isArray(paths) && paths.length > 0) {
    lines.push(`- 涉及路径：${paths.slice(0, 5).join("、")}${paths.length > 5 ? ` 等 ${paths.length} 项` : ""}`);
  }
  if (detail) {
    const shortDetail = detail.length > 240 ? `${detail.slice(0, 240)}...` : detail;
    lines.push(`- 详情说明：${shortDetail}`);
  }
  return lines.join("\n");
}
