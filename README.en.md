# BSLab · DSH Omni Link — Native Codex & Claude Multimodal Bridge (`dsh-omni-link-bslab` v0.1.3)

[![npm version](https://img.shields.io/npm/v/dsh-omni-link-bslab?style=flat-square&color=e5b869&label=npm)](https://www.npmjs.com/package/dsh-omni-link-bslab)
[![npm downloads](https://img.shields.io/npm/dm/dsh-omni-link-bslab?style=flat-square&color=34d399&label=downloads)](https://www.npmjs.com/package/dsh-omni-link-bslab)
[![GitHub stars](https://img.shields.io/github/stars/bslab-cn/dsh-omni-link-bslab?style=flat-square&color=60a5fa)](https://github.com/bslab-cn/dsh-omni-link-bslab)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b5cf6?style=flat-square)](./LICENSE)

> [简体中文](./README.md) | **English** | Website: [bslab.cn](https://bslab.cn)
>
> **v0.1.3 Highlights**: Fixes `/omni attach claude` mangling hyphenated project paths by reading bounded 16KB JSONL headers for the top `limit` sessions to extract exact `cwd` and prompt previews; adds cross-cycle `stale` quota detection, single-flight polling mutex, and UTF-8 line-aligned log rotation.
>
> **Bring native vision, raw audio, and short-video understanding to DeepSeek Harness (DSH) & DSH Go** — connects your locally authenticated **OpenAI Codex (`codex app-server`)** and **Claude Code (`stream-json`)** into DSH with **raw audio & short-video (per-second frames + full audio track) multimodal input**, deterministic safety approval gates, session handoff, and a dual-ring quota registry.

---

## Visual Showcase

| Native Multimodal Bridge (Image / Raw Audio / Video) | Deterministic Approval Gate & Session Handoff |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/bslab-cn/dsh-omni-link-bslab/main/docs/assets/multimodal-bridge.png" alt="Mixed image, raw audio, and short-video frame/audio multimodal bridge" width="440" /> | <img src="https://raw.githubusercontent.com/bslab-cn/dsh-omni-link-bslab/main/docs/assets/approval-gate.png" alt="Deterministic high-risk approval gate and session hot handoff" width="440" /> |
| Zero ASR loss raw audio · per-second frames + full audio track in one message | Hard gate for network/out-of-workspace/`rm -rf`/`git push` · `/omni attach` resume |

---

## Why You Need It: Traditional Transcription vs. Native Multimodal Passthrough

| Dimension | Traditional ASR / Generic Attachments | DSH Omni Link Native Multimodal |
| :--- | :--- | :--- |
| **Voice Fidelity** | Relies on Whisper / ASR text conversion, losing tone, cadence, numbers, and ambient cues | Streams **raw voice audio** directly via official Codex `app-server` with zero ASR loss |
| **Short Video Understanding** | Generic attachments cannot see video frames or hear spoken narration | Extracts **per-second frames + full original audio track** for synchronized understanding |
| **Mixed Prompts** | Images, audio, and video are split across messages, breaking context | Sends **text, images, raw audio, and short video together** in a single turn |
| **Safety Enforcement** | Relies on soft prompt instructions that can slip during background runs | **Deterministic approval gate** forces explicit confirmation for proxy/network edits, out-of-workspace writes, `rm -rf`, `git push`, `reset --hard`, and credentials |
| **Session Continuity** | CLI threads started in a terminal are stranded outside DSH | **`/omni attach` hot handoff** pulls local Codex / Claude Code history straight into DSH |

---

## Highlights

- **Native Vision, Raw Audio & Short Video (Zero ASR Loss)**: Send images, raw voice recordings, and short videos (sampled frames + full audio track) directly through the official Codex `app-server` channel — including mixed image + audio + video prompts in a single message.
- **Live-Probe Hot-Swappable Drivers**: Automatically discovers locally installed & authenticated Codex and Claude Code CLIs; unavailable providers stay silently hidden with zero zombie menu items.
- **Deterministic Safety Approval Gate**: High-risk actions (network/proxy changes, out-of-workspace writes, `rm -rf`, `git push`, `reset --hard`, credential access) always trigger explicit DSH / DSH Go approval prompts.
- **Session Handoff & Local Ledger**: Pull in-progress local Codex or Claude Code sessions into DSH via `/omni attach`, and track local success rate, TTFT, and rate-limit counts via `/omni report`.
- **Desktop Popover & DSH Go Native Panel**: Ships a lightweight desktop control popover and native DSH Go v1 mobile panel backed by `~/.dsh/omni-link/quotas.json`.

## Quick Install

```bash
dsh plugin add dsh-omni-link-bslab
```

### Requirements
- Locally installed & authenticated `codex` CLI and/or `claude` CLI.
- `ffmpeg` on `PATH` for audio transcoding and short-video frame/audio extraction.

## Changelog

### v0.1.3
- Fixed `/omni attach claude` mangling hyphenated project directories by reading bounded 16KB JSONL headers for the top `limit` recent sessions to extract exact `cwd` and prompt previews.
- Marked expired cross-cycle Claude quota snapshots as `stale`, added a single-flight mutex to background quota polling, and upgraded log rotation to preserve UTF-8 character and line boundaries.

### v0.1.2
- Refreshed bilingual documentation and marketplace metadata with dual-language value proposition, search keywords, and dual icon declarations.

### v0.1.1
- Formally renamed and unified the public package and module identifiers to `dsh-omni-link-bslab`, aligning repository metadata.
- Validated `/omni attach` target indices and bound sessions using full thread IDs.
- Fixed Omni session race conditions, binding writeback, and driver status reporting.

### v0.1.0
- Initial public release (pure ESM, zero runtime npm dependencies, cross-platform).
- Native Codex `app-server` multimodal input (images, raw audio, short video frames + full audio track, mixed prompts).
- Bidirectional Claude Code `stream-json` driver with deterministic safety approval bridge.

## Testing & License

```bash
npm test
```

MIT License · BSLab ([GitHub](https://github.com/bslab-cn/dsh-omni-link-bslab))
