# BSLab · DSH Omni Link — Codex & Claude 原生全模态桥接 (`dsh-omni-link-bslab` v0.1.3)

[![npm version](https://img.shields.io/npm/v/dsh-omni-link-bslab?style=flat-square&color=e5b869&label=npm)](https://www.npmjs.com/package/dsh-omni-link-bslab)
[![npm downloads](https://img.shields.io/npm/dm/dsh-omni-link-bslab?style=flat-square&color=34d399&label=downloads)](https://www.npmjs.com/package/dsh-omni-link-bslab)
[![GitHub stars](https://img.shields.io/github/stars/bslab-cn/dsh-omni-link-bslab?style=flat-square&color=60a5fa)](https://github.com/bslab-cn/dsh-omni-link-bslab)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b5cf6?style=flat-square)](./LICENSE)

> **简体中文** | [English](./README.en.md) | 官网：[bslab.cn](https://bslab.cn)
>
> **v0.1.3 更新亮点**：修复 `/omni attach claude` 将带连字符目录误转为斜杠路径的问题（仅定长读前 `limit` 条会话 16KB 头部提取真实 `cwd` 与首问摘要）；补齐跨重置周期过期缓存 `stale` 标记、后台轮询单飞互斥锁与中文 UTF-8 换行对齐日志轮转。
>
> **让 DeepSeek Harness (DSH) 与 DSH Go 真正拥有「原声听觉 + 短视频视觉」的官方 Codex & Claude Code 双驱动桥** — 告别普通语音转文字插件的识别损耗，直接把**静态图、原声录音与短视频（按秒抽帧＋完整音轨）**原生喂给 OpenAI Codex（`codex app-server`），同时原生接入 Claude Code（双向 `stream-json`），内置确定性高危审批红线、会话接管与双环余量统计。

---

## 效果演示

| 原生全模态直传桥（图 / 原声 / 短视频混发） | 确定性高危红线审批 & 历史会话热接管 |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/bslab-cn/dsh-omni-link-bslab/main/docs/assets/multimodal-bridge.png" alt="图文、原声语音与短视频抽帧混发直传桥" width="440" /> | <img src="https://raw.githubusercontent.com/bslab-cn/dsh-omni-link-bslab/main/docs/assets/approval-gate.png" alt="确定性高危红线审批门禁与历史会话热接管" width="440" /> |
| 原声直传零 ASR 损耗 · 短视频按秒抽帧＋完整原声音轨同条混发 | 断网/越区/`rm -rf`/`git push` 强制拦截审批 · `/omni attach` 热接管续聊 |

---

## 为什么需要它？传统转写 vs 原生全模态直传

| 对比维度 | 传统语音转文字 / 普通附件方案 | DSH Omni Link 原生全模态直传 |
| :--- | :--- | :--- |
| **语音输入保真度** | 依赖 Whisper / ASR 转成文字，丢失语气、停顿、数字纠音与环境音细节 | 通过 Codex 官方 `app-server` 直传**原声录音**，零 ASR 损耗 |
| **短视频理解** | 普通附件无法看懂视频画面，也听不到视频里的旁白与现场音 | 自动按秒**抽帧＋完整原声音轨**直传，画面与声音同步理解 |
| **多模态混发能力** | 图、音、视频往往只能分条发送，上下文容易断层 | 支持**图文 / 原声语音 / 短视频同条消息混发**，回复保持清爽纯文字 |
| **高危操作防护** | 依赖提示词“口头约束”，后台误执行难以硬拦截 | **确定性审批红线**：涉及网络/代理、越区写入、`rm -rf`、`git push`、`reset --hard`、凭据读取时强制弹窗确认 |
| **跨端会话衔接** | 终端里的半截对话难以切回 DSH 继续协作 | **`/omni attach` 历史会话热接管**，一键把本机 Codex / Claude Code 线程拉进 DSH 续聊 |

---

## 为什么装它？（核心差异化）

| 模块 | 解决的痛点 | 核心能力 |
| :--- | :--- | :--- |
| **原生看图、听原声、看短视频** | 传统语音插件靠 Whisper 转文字会丢失语气、数字、环境音；普通附件发短视频模型根本看不见也听不见 | 直接通过 Codex 官方 `app-server` 通道原生直传**图片、原声语音（免 ASR 损耗）与短视频（按秒抽帧＋完整原声音轨）**，支持图 / 音 / 视频同条消息混发，回复保持清爽纯文字 |
| **活体探测、退订即隐身** | 没装或没登录某个 CLI 时，菜单里留一堆点不动、狂报错的僵尸模型 | 启动自动探测本机已安装且已登录的 Codex / Claude Code 驱动，未登录通道静默隐身、零报错；连续异常自动熔断隔离 |
| **确定性安全审批红线** | 怕 Agent 在后台误执行破坏性命令或改坏系统网络 | 涉及断网/代理改动、越出工作区写入、`rm -rf`、`git push`、`reset --hard`、敏感凭据访问时，强制弹出 DSH / 手机端审批确认，不依赖模型自觉 |
| **会话接管 & 本地账本** | 在终端里聊到一半想切回 DSH，或者想看真实调用成功率与首字耗时 | `/omni attach` 一键把本机 Codex / Claude Code 历史线程拉进 DSH 续聊；`/omni report` 查看纯本地月度战绩、首字耗时与限流统计 |
| **DSH Go 手机端原生联动** | 手机端查不了多脑余量和顺位 | 原生声明 DSH Go v1 协议面板与桌面轻浮窗，实时落盘 `~/.dsh/omni-link/quotas.json` |

---

## 快速安装

```bash
dsh plugin add dsh-omni-link-bslab
```

### 前置依赖
- **Codex 通道**：本机已安装并登录官方 `codex` CLI（支持音频输入的模型自动开放原声与视频音轨直传；不支持音频的模型自动明确提示拦截，绝不静默丢弃）。
- **Claude Code 通道**：本机已安装并登录官方 `claude` CLI。
- **音视频转码**：发送非 PCM 音频或短视频时，需本机已安装 `ffmpeg` 并可在 `PATH` 中调用。

---

## 常用斜杠命令

| 命令 | 用途 |
| :--- | :--- |
| `/omni status` | 查看当前已探测到的驱动状态、活跃模型与余量摘要 |
| `/omni rank` | 热调整主备模型顺位（写入 `~/.dsh/omni-link/slots.json`） |
| `/omni mode` | 切换审批策略（默认 `workspace-auto`：工作区内自动放行、越区与高危必拦） |
| `/omni attach` | 将本机 Codex / Claude Code 历史会话直接接管至当前 DSH 线程 |
| `/omni report` | 查看纯本地月度出工数、成功率、首字耗时与限流账本 |
| `/omni doctor` | 一键重新活体探测本机驱动与运行环境 |

---

## 更新日志

### v0.1.3
- 修复 `/omni attach claude` 将带连字符的工作目录误转为斜杠路径的问题，改为按更新时间仅对前 `limit` 条会话定长读取头部提取真实 `cwd` 与首问摘要。
- 补齐 Claude 跨重置周期缓存的过期 `stale` 标记，为后台配额轮询增加单飞互斥锁，并升级中文 UTF-8 多字节与换行边界安全日志轮转。

### v0.1.2
- 翻新中英文说明书与市场元数据：补齐高转化双语简介、检索热词与顶层/DSH 图标双写。

### v0.1.1
- 正式更名并统一公开版包名与模块标识为 `dsh-omni-link-bslab`，对齐仓库元数据。
- 校验 `/omni attach` 接管编号并改为绑定完整线程 ID。
- 修复 Omni 会话竞争、绑定回写与驱动状态异常。

### v0.1.0
- 首发干净公开核心版（纯 ESM，零外部运行时依赖，跨平台支持 macOS / Linux / Windows）。
- 完整打通 OpenAI Codex `app-server` 原生图片、原声语音与短视频（抽帧＋完整音轨）混发输入，支持 DSH Go 手机端端到端实机验证。
- 完整支持 Claude Code `stream-json` 双向流与权限审批桥。

## 测试与许可

```bash
npm test
```

MIT License · BSLab（[GitHub](https://github.com/bslab-cn/dsh-omni-link-bslab)）
