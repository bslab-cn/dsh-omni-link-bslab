import { classifyToolKind, MIRROR_TOOL_NAME } from "../core/prompt-utils.js";

let defineToolFn = null;
try {
  const mod = await import("@deepseek-ai/dsh-tools");
  if (typeof mod?.defineTool === "function") {
    defineToolFn = mod.defineTool;
  }
} catch {
  // 单元测试或脱离 DSH 宿主运行时走降级导出
}

export function isDshToolsLoaded() {
  return typeof defineToolFn === "function";
}

function clipText(text, maxLen = 1600) {
  const s = String(text ?? "");
  return s.length > maxLen ? `${s.slice(0, maxLen)}\n...（共 ${s.length} 字符，已截断预览）` : s;
}

export function presentOmniCall(args = {}) {
  const tool = String(args.tool || "tool");
  const input = args.input && typeof args.input === "object" ? args.input : {};
  const kind = classifyToolKind(tool);

  if (kind === "terminal") {
    const cmd = String(input.command || input.cmd || input.CommandLine || tool);
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : undefined;
    return {
      card: "terminal",
      title: cmd,
      ...(cwd ? { cwd } : {})
    };
  }

  if (kind === "diff") {
    const changes = Array.isArray(input.changes) ? input.changes : [];
    const paths = Array.isArray(input.paths)
      ? input.paths
      : changes.map((c) => c?.path).filter(Boolean);
    const singlePath = String(
      input.file_path || input.path || input.target_file || paths[0] || "file"
    );
    const diffs = changes.length > 0
      ? changes.map((c) => ({
          path: String(c?.path || singlePath),
          oldText: null,
          newText: String(c?.diff || "")
        }))
      : [
          {
            path: singlePath,
            oldText: typeof input.old_string === "string" ? input.old_string : null,
            newText: String(input.new_string ?? input.content ?? "")
          }
        ];
    return {
      card: "diff",
      title: paths.length > 1 ? `修改 ${paths.length} 个文件 (${singlePath} 等)` : `编辑 ${singlePath}`,
      diffs,
      locations: diffs.map((d) => ({ path: d.path }))
    };
  }

  const label = kind === "read"
    ? `读取 ${input.file_path || input.path || ""}`.trim()
    : kind === "search"
      ? `检索 ${input.pattern || input.query || ""}`.trim()
      : `${tool}`;

  return {
    card: "generic",
    kind: kind === "read" ? "read" : kind === "search" ? "search" : "other",
    title: label
  };
}

export function presentOmniResult(args = {}, result = "") {
  const tool = String(args.tool || "tool");
  const kind = classifyToolKind(tool);
  const text = typeof result === "string"
    ? result
    : typeof result?.text === "string"
      ? result.text
      : JSON.stringify(result ?? "");
  const clipped = clipText(text);

  if (kind === "terminal") {
    return {
      card: "terminal",
      output: clipped
    };
  }
  return {
    card: "generic",
    output: clipped
  };
}

export function defineOmniMirrorTool({ runs }) {
  const spec = {
    name: MIRROR_TOOL_NAME,
    description:
      "Internal to dsh-omni-link-bslab: mirrors one completed tool step executed by a plugged-in official driver (Codex / Claude Code / etc.) as a native DSH tool card. Emitted automatically by OmniAdapter — do not call manually.",
    parameters: {
      run: { type: "string", required: true, description: "RunRecording id." },
      step: { type: "number", required: true, description: "Recorded event index." },
      tool: { type: "string", description: "Executed tool name." },
      input: { type: "json", description: "Recorded tool arguments." }
    },
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: String(value ?? "") }]
    },
    presentCall: (args) => presentOmniCall(args),
    presentResult: (args, result) => presentOmniResult(args, result),
    async execute(args) {
      const rec = runs.get(args?.run);
      const step = Number(args?.step);
      if (!rec) {
        return `[omni-link] 步骤 #${step} 已由外部驱动完成，但内存回放快照已被回收，请直接继续当前任务。`;
      }
      const ev = rec.toolEventAt(step);
      if (!ev) {
        return `[omni-link] 步骤 #${step} 已完成（回放记录不可用），请直接继续当前任务。`;
      }
      if (ev.isError) {
        return `[工具返回异常 · ${ev.tool}]\n${ev.output || "执行失败"}`;
      }
      return String(ev.output || "执行完成");
    }
  };
  return defineToolFn ? defineToolFn(spec) : spec;
}
