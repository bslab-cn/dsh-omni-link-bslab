# DSH Omni Link (`dsh-omni-link` v0.1.0)

> [简体中文](./README.md) | **English**
>
> **Native OpenAI Codex & Claude Code Provider Bridge for DeepSeek Harness (DSH) & DSH Go** — connects your locally authenticated **OpenAI Codex (`codex app-server --stdio`)** and **Claude Code (`stream-json`)** into DSH desktop and DSH Go mobile, featuring **native multimodal input (images, raw audio, short video frame sampling + full audio track)**, deterministic safety approval gates, session attach, and a dual-ring quota registry. Pure ESM with zero external runtime npm dependencies.

---

## Key Capabilities

- **Native Multimodal Input**: Send images (`localImage`), raw audio (`localAudio`, no lossy ASR step), and short videos (per-second frame sampling + full audio track) directly through the official Codex JSON-RPC channel, including mixed attachments in a single message.
- **Live-Probe Hot-Swappable Drivers**: Automatically discovers installed and authenticated Codex and Claude Code CLIs on startup; missing, logged-out, or unsubscribed providers stay silently hidden with zero errors.
- **Deterministic Safety Approval Gate**: High-risk actions — network/proxy changes, out-of-workspace writes (with symlink resolution), `rm -rf` (including split flags and shell de-obfuscation), `git push`, `reset --hard`, and credential paths — always require explicit user confirmation.
- **Dynamic Priority Ranking (`/omni rank`)**: Hot-reorder primary and fallback drivers via `~/.dsh/omni-link/slots.json` or `/omni rank`.
- **Dual-Ring Quota Registry**: Persists 5h and weekly quota snapshots in `~/.dsh/omni-link/quotas.json` for both the desktop popover and the DSH Go mobile panel.
- **Session Attach & Local Ledger**: Resume existing local Codex or Claude Code threads inside DSH with `/omni attach`, and inspect local success rates, TTFT, and rate-limit counts with `/omni report`.
- **Native Tool Card Mirroring**: Mirrors external CLI tool steps as native DSH tool cards via `omni_tool`.

## Configuration (`cordis.patch.yml`)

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

Optional settings: `codexBin`, `claudeBin`, `ffmpegBin`, `stateDir`, `defaultWorkspaceRoot`, `extraAllowedRoots`, `claudePermissionMode`, `claudeDefaultEffort`, `claudeAutoCompactPct`, and `showLegacyModels`.

## `/omni` Commands

- `/omni status` — Show live driver status, approval mode, ranking, and quotas
- `/omni rank <d1> <d2>` — Hot-update priority ranking (e.g. `/omni rank codex claude-code`)
- `/omni mode [workspace-auto|strict|auto-safe]` — View or switch approval mode
- `/omni attach [codex|claude-code] [index|threadId]` — List and bind a local session thread to the current DSH conversation
- `/omni report [YYYY-MM]` — Show local monthly run ledger
- `/omni doctor` — Re-probe all drivers and refresh models and quotas
- `/omni tier [priority|default]` — Switch Codex service tier
- `/omni clear [driverId]` — Clear external thread bindings for the current session

## Multimodal Requirements

- **Capability-Aware Routing**: Audio and video audio tracks are enabled dynamically when the selected Codex model advertises audio input in `inputModalities`. Models without audio support reject audio cleanly instead of silently dropping it or falling back to file paths.
- **Formats**: Images (PNG / JPEG / WebP / GIF), audio (WAV / MP3 / M4A / AAC / OGG / OPUS / FLAC / AMR), and short videos (MP4 / MOV / WebM / MKV / 3GP / M4V).
- **External Tool**: `ffmpeg` on `PATH` (or via `ffmpegBin`) is required for non-PCM16-16kHz-mono WAV conversion and short-video frame/audio extraction.

## Testing

```bash
npm test
```

## License

MIT
