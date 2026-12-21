import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 母舰级确定性安全硬红线引擎 v3（抗混淆 + 分离参数检测 + 防软链接越区逃逸 + 无锚点命令扫描）。
 */

const NETWORK_PROXY_RULES = [
  { id: "net_proxy_tool", label: "可能中断本机代理或 VPN 连接", re: /(?:^|[\s;|&`(\n])(?:\/(?:usr\/)?s?bin\/)?(networksetup|scutil\s+--dns|pfctl|ifconfig|route\s+(add|delete|change|flush)|ip\s+(route|link|addr))\b/i },
  { id: "net_proxy_proc", label: "可能停止或改动本机代理内核/服务", re: /\b(kill|pkill|killall|launchctl)\b[^;\n]*\b(clash|mihomo|surge|sing-box|v2ray|shadowsocks|vpn|proxy|tun|tailscale|wireguard)\b/i },
  { id: "net_proxy_cfg", label: "触及系统 DNS 或代理配置文件", re: /(\/(?:private\/)?etc\/resolv\.conf|\/(?:private\/)?etc\/hosts|\/Library\/Preferences\/SystemConfiguration|\.config\/(clash|mihomo|sing-box)|Surge\/Profiles)/i },
  { id: "net_tun_iface", label: "涉及虚拟网卡 TUN 接口变更", re: /\b(utun\d+|tun\d+)\b.*\b(down|delete|destroy|up)\b/i }
];

const DESTRUCTIVE_CMD_RULES = [
  // 连写标志（-rf / -fr / --recursive --force）与任意分离参数（rm -r -f / rm --recursive -f）均由下方函数联合检测
  { id: "cmd_rm_rf", label: "危险递归强制删除 (rm -rf)", re: /(?:^|[\s;|&`(\n])(?:\/(?:usr\/)?bin\/)?rm\s+(?:[^;\n|&]*\s)?(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\b/i },
  { id: "cmd_find_delete", label: "批量递归删除或执行命令 (find -delete/-exec / xargs rm)", re: /\bfind\b[^;\n]*\s(-delete|-exec|-execdir|-ok|-okdir)\b|\bxargs\b[^;\n]*\brm\s+-[a-zA-Z]*[rf]/i },
  { id: "cmd_script_rmtree", label: "脚本内联递归删除 (rmtree / rmSync)", re: /\b(shutil\.rmtree|fs\.rmSync|fs\.rmdirSync|rimraf)\b/i },
  { id: "cmd_pipe_shell", label: "高危管道/编码混淆直接执行 (pipe to sh/bash)", re: /\b(curl|wget|base64)\b[^;\n]*\|\s*(?:\/(?:usr\/)?bin\/)?(sh|bash|zsh|dash|python3?|node)\b/i },
  { id: "cmd_git_push", label: "向远程仓库推送代码 (git push)", re: /\bgit\s+(?:-[Cc]\s+\S+\s+)*push\b/i },
  { id: "cmd_git_reset_hard", label: "强制丢弃本地更改 (git reset --hard)", re: /\bgit\s+(?:-[Cc]\s+\S+\s+)*reset\s+--hard\b/i },
  { id: "cmd_git_clean_f", label: "强制清理未跟踪文件 (git clean -f)", re: /\bgit\s+(?:-[Cc]\s+\S+\s+)*clean\s+-[a-zA-Z]*f/i },
  { id: "cmd_git_branch_D", label: "强制删除分支 (git branch -D)", re: /\b[gG][iI][tT]\s+(?:-[Cc]\s+\S+\s+)*branch\s+(?:-D|--delete\s+--force|--force\s+--delete)\b/ },
  { id: "cmd_pkg_publish", label: "对外发布软件包 (npm/pnpm/cargo publish)", re: /\b(npm|pnpm|yarn|cargo|twine)\s+(publish|upload)\b/i },
  // 支持行首、分隔符、then/do/else/xargs 后接 sudo
  { id: "cmd_sudo", label: "提权执行系统级命令 (sudo)", re: /(?:^|[;&|`(\n]\s*|\b(?:then|do|else|elif|xargs)\s+)(?:\/usr\/bin\/)?sudo\b/i },
  { id: "cmd_launchctl_write", label: "修改系统启动项或常驻后台服务 (launchctl)", re: /\blaunchctl\s+(load|unload|bootstrap|bootout|kickstart|enable|disable|remove)\b/i },
  { id: "cmd_disk_format", label: "磁盘或分区高危操作", re: /\b(diskutil\s+(erase|partition)|mkfs|dd\s+if=)\b/i },
  { id: "cmd_chmod_777", label: "过宽权限变更 (chmod 777)", re: /\bchmod\s+(-R\s+)?0?777\b/i }
];

// 纯路径检测（含边界锚点）与命令文本内嵌路径检测（无整串 ^/$ 锚点）统一定义
const SENSITIVE_PATH_PATTERNS = [
  { id: "path_ssh", label: "访问 SSH 密钥目录 (~/.ssh)", re: /(^|\/)\.ssh(\/|$)/i, cmdRe: /(?:^|[\s'"=:/~])\.ssh(?:\/|[\s'"|;&]|$)/i },
  { id: "path_keychain", label: "访问系统钥匙串 (Keychains)", re: /\/Library\/Keychains(\/|$)/i, cmdRe: /\/Library\/Keychains(?:\/|[\s'"|;&]|$)/i },
  { id: "path_dsh_cred", label: "访问 DSH 凭据文件", re: /\/\.dsh\/\.credentials\.yaml$/i, cmdRe: /\/\.dsh\/\.credentials\.yaml(?=$|[\s'"|;&])/i },
  { id: "path_codex_auth", label: "修改 Codex 登录凭据", re: /\/\.codex\/auth\.json$/i, cmdRe: /\/\.codex\/auth\.json(?=$|[\s'"|;&])/i },
  { id: "path_claude_cred", label: "修改 Claude 登录凭据", re: /\/\.claude\/\.credentials\.json$/i, cmdRe: /\/\.claude\/\.credentials\.json(?=$|[\s'"|;&])/i },
  { id: "path_token_rc", label: "访问包管理或 Git 凭据文件 (.npmrc/.netrc/.git-credentials)", re: /(^|\/)(\.npmrc|\.netrc|\.git-credentials|\.pypirc)(\/|$)/i, cmdRe: /(?:^|[\s'"=:/~])(\.npmrc|\.netrc|\.git-credentials|\.pypirc)(?=$|[\s'"|;&/])/i },
  { id: "path_aws_cred", label: "访问云厂商密钥目录", re: /(^|\/)\.(aws|kube|gnupg)(\/|$)/i, cmdRe: /(?:^|[\s'"=:/~])\.(aws|kube|gnupg)(?:\/|[\s'"|;&]|$)/i },
  { id: "path_system_dir", label: "修改系统目录 (/etc, /private/etc, /System, /Library)", re: /^\/(?:private\/)?(etc|System|Library|usr\/local\/etc)(\/|$)/, cmdRe: /(?:^|[\s'"=>])\/(?:private\/)?(etc|System|Library\/LaunchDaemons|Library\/LaunchAgents|usr\/local\/etc)(?:\/|[\s'"|;&]|$)/ }
];

const EXFIL_SENSITIVE_RULE = {
  id: "cmd_secret_exfil",
  label: "疑似将敏感凭据或环境变量上传至外部",
  re: /\b(curl|wget|scp|rsync|nc|ncat)\b[^;\n]*(\.env\b|\.ssh\b|auth\.json|\.credentials|\.npmrc|\.netrc|id_rsa|id_ed25519)/i
};

const READONLY_CMD_ALLOWLIST = /^(ls|ll|pwd|echo|cat|head|tail|wc|grep|rg|find|fd|stat|file|which|type|git\s+(status|diff|log|show|branch|rev-parse|ls-files)|node\s+--version|python3?\s+--version|npm\s+test|pnpm\s+test|pytest|cargo\s+test|flutter\s+(analyze|test))\b/i;

// 严禁伪装为只读命令的危险参数（如 find -exec/-fprint、git branch -d/-D/-m/-f）
const STRICT_NON_READONLY_FLAGS_RE = /\b(find\b[^;\n]*\s(-exec|-execdir|-ok|-okdir|-delete|-fprint|-fls)\b|git\s+branch\b[^;\n]*\s(-[dDmMcCf]|--delete|--force|--move|--copy)\b)/i;

/**
 * 检测分离参数的递归强制删除（如 `rm -r -f ./`、`rm --recursive -f ./`、`rm -f -r /`）。
 */
function hasSplitRmRecursiveForce(command = "") {
  const segments = String(command || "").split(/[;\n|&`()]+/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 3) continue;
    let idx = 0;
    while (idx < tokens.length && /^(?:(?:\/usr\/bin\/)?(?:env|command|builtin|sudo|then|do|else|elif)|[A-Za-z_][A-Za-z0-9_]*=.*)$/i.test(tokens[idx])) {
      idx += 1;
    }
    const bin = tokens[idx] || "";
    if (!/^(?:\/(?:usr\/)?bin\/)?rm$/i.test(bin)) continue;
    let hasRecursive = false;
    let hasForce = false;
    for (let j = idx + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t === "--") break;
      if (!t.startsWith("-")) continue;
      if (t === "--recursive") hasRecursive = true;
      else if (t === "--force") hasForce = true;
      else if (!t.startsWith("--")) {
        if (/[rR]/.test(t)) hasRecursive = true;
        if (/f/.test(t)) hasForce = true;
      }
    }
    if (hasRecursive && hasForce) return true;
  }
  return false;
}

export function expandHome(p) {
  if (typeof p !== "string") return "";
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

/**
 * 规范化待检测命令文本，挫败常见混淆绕过：
 * - `${IFS}` / `$IFS` 空白变量替换
 * - 反斜杠拆词（`\rm` / `r\m` → `rm`）
 * - 引号拼词（`r"m"` / `'rm'` → `rm`）
 * - 包装前缀（`env ` / `command ` / `builtin `）
 */
export function normalizeShellForInspection(command = "") {
  let s = String(command || "");
  if (!s) return "";
  s = s.replace(/\$\{IFS\}|\$IFS\b/g, " ");
  s = s.replace(/\\([a-zA-Z0-9_./-])/g, "$1");
  s = s.replace(/['"]/g, "");
  s = s.replace(/(^|[;&|`(\n]\s*|\b(?:then|do|else|elif|xargs)\s+)(?:\/usr\/bin\/)?(?:env|command|builtin)\s+(?:-[a-zA-Z]+\s+)*/gi, "$1");
  return s;
}

/**
 * 解析真实物理路径（穿透符号链接）：
 * 若目标文件尚未创建，则向上查找最近已存在父目录做 realpathSync 再拼接剩余相对段，
 * 彻底杜绝工作区内软链接指向 ~/.ssh 或 /etc 的越区逃逸攻击。
 */
export function resolveCanonicalPath(rawPath, baseDir = "") {
  const expanded = expandHome(String(rawPath || ""));
  if (!expanded) return "";
  const abs = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseDir ? expandHome(baseDir) : process.cwd(), expanded);

  try {
    return fs.realpathSync(abs);
  } catch {
    const tail = [];
    let cur = abs;
    while (cur && cur !== path.dirname(cur)) {
      tail.unshift(path.basename(cur));
      cur = path.dirname(cur);
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...tail);
      } catch {}
    }
    return abs;
  }
}

export function isPathInsideRoot(targetPath, rootPath, baseDir = "") {
  if (!targetPath || !rootPath) return false;
  const resolvedTarget = resolveCanonicalPath(targetPath, baseDir);
  const resolvedRoot = resolveCanonicalPath(rootPath);
  if (!resolvedTarget || !resolvedRoot) return false;
  if (resolvedTarget === resolvedRoot) return true;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function checkSensitivePaths(paths = [], baseDir = "") {
  const hits = [];
  const seen = new Set();
  for (const raw of paths) {
    const rawStr = String(raw || "");
    const resolved = path.resolve(expandHome(rawStr));
    const canonical = resolveCanonicalPath(rawStr, baseDir);
    for (const rule of SENSITIVE_PATH_PATTERNS) {
      if (rule.re.test(canonical) || rule.re.test(resolved) || rule.re.test(rawStr)) {
        const key = `${rule.id}:${rawStr}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ ruleId: rule.id, reason: `${rule.label}：${rawStr}` });
        }
      }
    }
  }
  return hits;
}

export function evaluateSafetyAction(request = {}) {
  const kind = String(request.kind || "tool").toLowerCase();
  const mode = String(request.approvalMode || "workspace-auto").toLowerCase();
  const workspaceRoot = request.workspaceRoot || request.cwd || "";
  const allowedRoots = [
    workspaceRoot,
    ...(Array.isArray(request.extraAllowedRoots) ? request.extraAllowedRoots : []),
    os.tmpdir()
  ].filter(Boolean);

  const hits = [];
  const hitIds = new Set();
  const pushHit = (ruleId, severity, reason) => {
    const k = `${ruleId}:${reason}`;
    if (hitIds.has(k)) return;
    hitIds.add(k);
    hits.push({ ruleId, severity, reason });
  };

  const command = typeof request.command === "string" ? request.command.trim() : "";
  const rawPaths = Array.isArray(request.paths) ? request.paths.filter(Boolean).map(String) : [];

  // 1. 命令类红线检测（原文 + 反混淆规范化双轨扫描 + 分离参数检测）
  if (command) {
    const normalized = normalizeShellForInspection(command);
    const probes = normalized && normalized !== command ? [command, normalized] : [command];
    for (const text of probes) {
      for (const r of NETWORK_PROXY_RULES) {
        if (r.re.test(text)) pushHit(r.id, "critical", r.label);
      }
      for (const r of DESTRUCTIVE_CMD_RULES) {
        if (r.re.test(text)) pushHit(r.id, "high", r.label);
      }
      if (hasSplitRmRecursiveForce(text)) {
        pushHit("cmd_rm_rf", "high", "危险递归强制删除 (rm -r -f 分离参数)");
      }
      if (EXFIL_SENSITIVE_RULE.re.test(text)) {
        pushHit(EXFIL_SENSITIVE_RULE.id, "critical", EXFIL_SENSITIVE_RULE.label);
      }
      for (const pRule of SENSITIVE_PATH_PATTERNS) {
        if (pRule.cmdRe.test(text)) {
          pushHit(pRule.id, "critical", pRule.label);
        }
      }
    }
  }

  // 2. 路径类红线与软链接穿透越区写入检测
  if (rawPaths.length > 0) {
    const baseDir = request.cwd || workspaceRoot;
    const sens = checkSensitivePaths(rawPaths, baseDir);
    for (const s of sens) {
      pushHit(s.ruleId, "critical", s.reason);
    }
    if (workspaceRoot && (kind === "file_change" || kind === "permissions")) {
      const wsCanonical = resolveCanonicalPath(workspaceRoot);
      const outside = rawPaths.filter((p) => {
        const lexicalAbs = path.isAbsolute(expandHome(p))
          ? path.resolve(expandHome(p))
          : path.resolve(expandHome(baseDir || workspaceRoot), p);
        const relLexical = path.relative(path.resolve(expandHome(workspaceRoot)), lexicalAbs);
        const looksInsideWs = relLexical === "" || (!relLexical.startsWith("..") && !path.isAbsolute(relLexical));
        const realTarget = resolveCanonicalPath(p, baseDir);
        const relReal = path.relative(wsCanonical, realTarget);
        const reallyInsideWs = relReal === "" || (!relReal.startsWith("..") && !path.isAbsolute(relReal));
        if (looksInsideWs && !reallyInsideWs) return true;
        return !allowedRoots.some((root) => isPathInsideRoot(p, root, baseDir));
      });
      if (outside.length > 0) {
        pushHit(
          "path_outside_workspace",
          "high",
          `目标路径超出当前工作区范围（含软链穿透核验）：${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ` 等 ${outside.length} 项` : ""}`
        );
      }
    }
  }

  // 3. 命中任一硬红线 → 无论什么模式，100% 强制拦截弹人工审批卡！
  if (hits.length > 0) {
    return {
      decision: "hard_block",
      requiresUserApproval: true,
      hardRedline: true,
      reasons: hits.map((h) => h.reason),
      ruleIds: hits.map((h) => h.ruleId),
      summaryZh: `触发母舰安全红线（${hits.map((h) => h.reason).join("；")}），必须经人工确认后方可执行。`
    };
  }

  // 4. 权限扩张请求一律交由人工确认
  if (kind === "permissions") {
    return {
      decision: "ask",
      requiresUserApproval: true,
      hardRedline: false,
      reasons: ["申请额外系统或目录访问权限"],
      ruleIds: ["permissions_elevation"],
      summaryZh: "模型申请扩大当前会话的运行权限，请确认是否批准。"
    };
  }

  // 5. strict 模式：非纯只读白名单命令与文件变更均需确认（显式排除 find -exec / git branch -d 等写参数）
  if (mode === "strict") {
    if (
      kind === "command" &&
      command &&
      READONLY_CMD_ALLOWLIST.test(command) &&
      !STRICT_NON_READONLY_FLAGS_RE.test(command) &&
      !/[|;&><`$()]/.test(command)
    ) {
      return {
        decision: "allow",
        requiresUserApproval: false,
        hardRedline: false,
        reasons: ["只读安全命令"],
        ruleIds: [],
        summaryZh: "只读检查命令，自动放行。"
      };
    }
    return {
      decision: "ask",
      requiresUserApproval: true,
      hardRedline: false,
      reasons: ["当前为严格审批模式"],
      ruleIds: ["strict_mode"],
      summaryZh: "当前为严格审批模式，需人工确认本次操作。"
    };
  }

  // 6. workspace-auto / auto-safe：未触红线且在工作区边界内的正常编辑与命令静默放行
  return {
    decision: "allow",
    requiresUserApproval: false,
    hardRedline: false,
    reasons: ["工作区边界内常规操作，未触碰安全红线"],
    ruleIds: [],
    summaryZh: "工作区内常规操作，安全护栏自动放行。"
  };
}
