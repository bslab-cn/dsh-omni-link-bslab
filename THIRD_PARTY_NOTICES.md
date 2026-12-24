# Third-Party Notices

This package (`dsh-omni-link-bslab`) has **zero third-party runtime npm dependencies** and bundles no third-party source code. It uses only Node.js built-in modules and optional peer integration with the DeepSeek Harness (DSH) host packages:

- `@deepseek-ai/cordis` (optional peer dependency)
- `@deepseek-ai/dsh-llm` (optional peer dependency)
- `@deepseek-ai/dsh-tools` (optional peer dependency)
- `@deepseek-ai/dsh-commands` (optional peer dependency)

Optional external CLI tools invoked locally when installed by the user are not bundled or redistributed:

- OpenAI Codex CLI (`codex app-server --stdio`)
- Claude Code CLI (`claude -p --input-format stream-json --output-format stream-json`)
- `ffmpeg` (for non-PCM audio conversion and short-video frame/audio extraction)

See `LICENSE` for the MIT license covering this repository.
