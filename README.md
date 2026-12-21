# DSH Omni Link (`dsh-omni-link` v0.1.0)

> **简体中文** | [English](./README.en.md)
>
> **DeepSeek Harness (DSH) & DSH Go 原生多脑桥接插件**：将本机已登录的官方 **OpenAI Codex（`codex app-server --stdio`）** 与 **Claude Code（`stream-json`）** 原生接入 DSH 桌面端与 DSH Go 手机端，提供 **Codex 原生全模态输入（图片、原声语音、短视频按秒抽帧 + 完整音轨）**、确定性安全审批门禁、会话接管与双环余量面板。零外部 npm 运行时依赖，纯 ESM 实现。

---

## 核心特性

| 模块 | 能力说明 |
| :--- | :--- |
| **原生多模态输入** | 通过 Codex 官方 JSON-RPC 通道发送静态图片（`localImage`）、原声语音（`localAudio`，免 ASR 转写损耗）与短视频（按秒抽帧 + 完整音轨），支持图文音视频同条混发 |
| **活体探测、未登录自动隐身** | 启动自动探测本机已安装且已登录的 Codex 与 Claude Code；未安装、未登录或退订的通道静默隐身，零报错、不留无效选项 |
| **确定性安全审批门禁** | 断网/代理变更、越出工作区写入（含软链接穿透检测）、`rm -rf`（含分离参数与反混淆检测）、`git push`、`reset --hard`、敏感凭据路径等高危动作一律强制弹窗确认 |
| **动态顺位表（`/omni rank`）** | 通过 `~/.dsh/omni-link/slots.json` 或 `/omni rank` 热调整主备优先顺位 |
| **双环余量注册表** | 将 Codex 与 Claude Code 的 5 小时 / 周余量快照统一写入 `~/.dsh/omni-link/quotas.json`，供桌面弹层与 DSH Go 手机端展示 |
| **会话接管与本地统计** | `/omni attach` 一键将本机 Codex / Claude Code 历史会话绑定至当前 DSH 对话续聊；`/omni report` 查看纯本地调用成功率、首字耗时与限流次数 |
| **原生工具卡片镜像** | 通过 `omni_tool` 将外部 CLI 执行的命令、文件修改与检索步骤镜像为 DSH 原生工具卡片 |

---

## 配置项（`cordis.patch.yml`）

```yaml
- insert:
    - id: omni-link
      name: "dsh-omni-link"
      config:
        enabled: true
        approvalMode: "workspace-auto" # workspace-auto | strict | auto-safe
        codexEnabled: true
        claudeEnabled: true
        codexServiceTier: "default"    # default | priority
        idleTimeoutMs: 900000
        quotaPollIntervalMs: 300000
```

也支持可选路径参数：`codexBin`、`claudeBin`、`ffmpegBin`、`stateDir`、`defaultWorkspaceRoot`、`extraAllowedRoots`、`claudePermissionMode`、`claudeDefaultEffort`、`claudeAutoCompactPct`、`showLegacyModels`。

---

## `/omni` 命令速查

| 命令 | 说明 |
| :--- | :--- |
| `/omni status` | 查看在线驱动、安全模式、顺位表与余量 |
| `/omni rank <d1> <d2>` | 热修改优先顺位（如 `/omni rank codex claude-code`） |
| `/omni mode [workspace-auto\|strict\|auto-safe]` | 查看或切换安全审批模式 |
| `/omni attach [codex\|claude-code] [序号或线程ID]` | 查看并一键接管本机历史会话 |
| `/omni report [YYYY-MM]` | 查看纯本地月度调用战绩 |
| `/omni doctor` | 重新活体探测全部驱动并刷新模型与余量 |
| `/omni tier [priority\|default]` | 切换 Codex 通道档位 |
| `/omni clear [driverId]` | 解绑当前会话的外部线程 |

---

## 多模态输入要求

- **能力动态识别**：根据 Codex 官方 `model/list` 返回的 `inputModalities` 自动判断是否开启原声与视频音轨直传；未声明音频能力的模型会明确报错拦截，绝不静默丢弃或降级为发送文件路径。
- **格式支持**：常见图片（PNG / JPEG / WebP / GIF）、语音（WAV / MP3 / M4A / AAC / OGG / OPUS / FLAC / AMR）与短视频（MP4 / MOV / WebM / MKV / 3GP / M4V）。
- **外部依赖**：处理非 16kHz 单声道 PCM16 WAV 音频或提取视频抽帧与音轨时，需要本机已安装 `ffmpeg` 并可在 `PATH` 中调用（或通过 `ffmpegBin` 指定路径）。

---

## 测试

```bash
npm test
```

## License

MIT
