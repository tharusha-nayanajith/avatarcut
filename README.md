# AvatarCut

**End-to-end AI avatar video production pipeline — from raw script or narration audio to a finished 1080p MP4.**

AvatarCut orchestrates voice synthesis, word-level alignment, visual research, scene planning, multi-source media generation (AI images, motion clips, web imagery, and YouTube clips), HeyGen AI presenter integration, and programmatic video composition in **Remotion**—locally or distributed on **AWS Lambda**.

Built with TypeScript, Node.js, React, Remotion 4, Hono, Vite, AWS SDK, and the Model Context Protocol (MCP).

---

## Architecture & Pipeline

AvatarCut runs as a resumable, checkpointed 8-stage pipeline with a mandatory human-in-the-loop review gate before expensive presenter generation and cloud rendering execute.

```mermaid
flowchart LR
    A["Script / Voice Audio"] --> B["1. TTS\nMulti-provider voice"]
    B --> C["2. Timing\nSTT & word alignment"]
    C --> D["3. Research\nWeb & footage catalog"]
    D --> E["4. Beats\nLLM scene planner & pacing"]
    E --> F["5. Sourcing\nAI images, clips & motion"]
    F --> G{"6. Review Gate\nStoryboard approval"}
    G -->|Approved| H["7. Avatar\nHeyGen MCP API or manual packs"]
    H --> I["8. Render\nRemotion Local / AWS Lambda"]
    I --> J["1080p MP4"]
```

### Core Engineering Highlights

- **Multi-Provider LLM Fallback Chain (`src/llm/`)**: Role-based structured-output routing (`textPlanner`, `textCheap`, `visionCheap`, `transcriptCheap`) validated with **Zod**, chaining local CLI/plan providers (Claude Agent SDK, Codex) with automatic fallback to OpenRouter and per-call cost accounting.
- **Dual HeyGen Presenter Engine (`src/avatar/`)**:
  - **API mode**: Connects to HeyGen's Streamable HTTP **MCP** server using **OAuth 2.0 + PKCE** and dynamic client registration.
  - **Manual Pack mode**: Automatically slices on-camera presenter segments into ~1-minute audio packs right after scene planning so HeyGen videos can be generated in parallel with visual sourcing, then re-imported and frame-accurately cut back into individual scenes via FFmpeg.
- **Distributed Cloud Rendering on AWS Lambda (`src/render/`)**:
  - Renders the shared React/Remotion composition either locally or across parallel AWS Lambda workers.
  - **Background S3 Pre-Upload**: Hashes (SHA-256) and uploads completed visual assets to S3 concurrently *while* earlier steps are still running, skipping unchanged objects so render startup is near-instant.
  - **Preflight & Recovery**: Verifies STS credentials before starting multi-hour runs, tracks active render IDs (`lambda fetch`) to recover outputs if the CLI disconnects, and enforces explicit `--yes` confirmation on resource creation/teardown.
- **Budget Guard & Atomic State (`src/core/`)**:
  - Append-only JSONL cost ledger (`ledger.jsonl`) with per-minute budget ceilings that halt execution before overspending.
  - Atomic JSON writes with backup files (`.bak`) and process-tree-aware run locks (`run.lock`) shared between the CLI, detached background workers, and the local Web UI.
- **Visual Sourcing & Quality Controls (`src/source/`)**:
  - Bounded-concurrency sourcing queue supporting Codex image generation, OpenRouter image/video models, `muse-protocol` motion animation, DuckDuckGo/Serper/Wikimedia search, and `yt-dlp` clip extraction.
  - Validates downloaded/generated images (truncation checks, frame luminance flash-frame trimming) and supports camera-framing hints (`wide`, `people`, `object`, `hand`) plus side-panel overlays beside the presenter.
- **Programmatic Remotion Composition (`src/remotion/`)**:
  - Renders 16:9 and 9:16 timelines with presenter split-screens, Ken Burns camera motion (`push`, `pull`, `float`), synchronized word captions, subscribe callouts, and dynamic QR-code product cards.
- **CLI + Local Web Studio + AI Agent Skills (`src/cli.ts`, `src/ui/`, `.agents/skills/`)**:
  - Full-featured Commander CLI with machine-readable `--json` output, structured exit codes, and `next` action hints designed for autonomous agent workflows.
  - Local React + Hono web dashboard (`npm run ui`) for creating projects, managing presenter characters, inspecting storyboards, and monitoring live runs.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Runtime & Language** | Node.js 24+, TypeScript (ESM), `tsx` |
| **Video & Media** | Remotion 4 (`@remotion/renderer`, `@remotion/bundler`, `@remotion/lambda`), FFmpeg / FFprobe, `yt-dlp` |
| **AI & Integrations** | Anthropic Claude Agent SDK, OpenAI Codex CLI, OpenRouter, AssemblyAI, ElevenLabs / FishAudio / xAI TTS, HeyGen MCP (`@modelcontextprotocol/sdk`) |
| **Cloud** | AWS Lambda, AWS S3 (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`) |
| **Web UI & API** | React 19, Vite 8, Hono (`@hono/node-server`) |
| **Validation & Testing** | Zod 4, Vitest 5 (500 unit & integration tests) |

---

## Quickstart

### Prerequisites

- **Node.js 22+** and **npm**
- **FFmpeg** & **FFprobe** on `PATH` (or `FFMPEG_PATH` / `FFPROBE_PATH`)
- Optional depending on enabled providers:
  - `yt-dlp` for YouTube clip sourcing
  - `@openai/codex` CLI (`codex login`) for Codex image/LLM steps
  - AWS CLI v2 (`aws login --profile <name>`) for Remotion Lambda rendering

### Install

```bash
git clone https://github.com/tharusha-nayanajith/avatarcut.git
cd avatarcut
npm install
cp .env.example .env
```

Fill in the API keys for the providers you plan to use in `.env` (see [`.env.example`](.env.example)), or configure settings interactively via the CLI / Web UI.

### Run a Preflight Check

```bash
npm run avatarcut -- doctor
```

### Create & Run a Video Project

```bash
# 1. Create a presenter character (portrait + voice config)
npm run avatarcut -- character \
  --name "Host" \
  --portrait ./path/to/portrait.png \
  --voice-service elevenlabs \
  --voice-id <voice-id>

# 2. Create a project from a script (or pre-recorded narration audio)
npm run avatarcut -- new ./script.txt --character <character-id> --aspect 16:9

# 3. Run the pipeline up to the storyboard review gate
npm run avatarcut -- run <project-id> --detach
npm run avatarcut -- wait <project-id> --timeout 40

# 4. Inspect the generated storyboard & approve to trigger avatar + render
npm run avatarcut -- storyboard <project-id>
npm run avatarcut -- approve <project-id> --detach
```

### Launch the Web Studio

```bash
npm run ui
```

Opens the local Hono + React studio dashboard (shares the same project workspace and run lock as the CLI).

---

## CLI Reference

Run commands via `npm run avatarcut -- <command>` (or `avatarcut <command>` if linked):

| Command | Description |
|---|---|
| `doctor` | Check disk space, FFmpeg, Codex, Muse, HeyGen, AWS sign-in, and defaults |
| `characters` / `character` | List or register presenter characters and voice profiles |
| `new <script>` | Initialize a new video project (`--aspect 16:9\|9:16`, `--avatar-mode api\|manual`, `--budget`) |
| `run <id>` | Execute or resume the pipeline (`--from`, `--to`, `--detach`) |
| `wait <id>` / `status [id]` / `logs <id>` | Monitor detached runs, inspect per-step status, costs, and `next` actions |
| `storyboard <id>` | Print the timed scene-by-scene storyboard for human review |
| `approve <id>` | Approve the storyboard and continue to presenter & render steps |
| `retry <id>` / `scene set` / `motion` | Retry failed scenes, override assets manually, or animate still scenes |
| `avatar-packs` / `avatar-clip-all` | Export manual HeyGen audio packs and batch-import completed presenter clips |
| `product set\|show\|clear` | Configure call-to-action product cards and QR codes (per-project or default) |
| `lambda setup\|status\|fetch\|teardown` | Manage Remotion AWS Lambda infrastructure and recover finished renders |
| `costs <id>` | Inspect the itemized USD cost ledger for a project |
| `clean` | List (or with `--yes`, remove) stale temp directories and scratch files |
| `ui` | Start the local Web Studio server |

---

## Project Structure

```text
src/
├── cli.ts                # Commander CLI entry point & structured JSON/exit-code contract
├── audio/                # Multi-provider TTS, FFmpeg mic/audio processing, word timing
├── avatar/               # HeyGen MCP client, OAuth2 PKCE, manual pack splitter & cutter
├── core/                 # Store, atomic persistence, runner, locks, budget guard, doctor, STT
├── llm/                  # Role-based LLM fallback chain (Claude, Codex, OpenRouter)
├── plan/                 # Scene planner, pacing, budget allocator, review & storyboard
├── remotion/             # React video composition (Avatar, Media, Captions, Plug/QR, Looks)
├── render/               # Timeline compiler, local Remotion renderer, AWS Lambda + S3 pre-upload
├── source/               # Concurrent sourcing queue, Codex/OpenRouter images, Muse motion, yt-dlp
├── steps/                # Individual pipeline stages (tts → timing → research → beats → sourcing → review → avatar → render)
└── ui/                   # Hono API server + React/Vite web dashboard
test/                     # Vitest unit & integration test suite
docs/                     # Guides for AWS Lambda rendering & Muse motion
aws/                      # Reference IAM policy templates for Remotion Lambda
.agents/skills/avatarcut/ # Agent skill definition for operating the CLI autonomously
```

---

## Documentation

- [AWS Lambda Rendering Guide](docs/lambda-render.md) — Regional setup, STS preflight, S3 pre-upload, concurrency tuning, and teardown
- [Muse Motion Guide](docs/muse-motion.md) — Animating still scenes via `muse-protocol`
- [Agent Skill Reference](.agents/skills/avatarcut/SKILL.md) — Structured loop and exit codes for AI-agent orchestration

---

## Development & Testing

```bash
# Type-check with TypeScript
npm run typecheck

# Run the full Vitest suite (mocked external APIs + real FFmpeg pipeline checks)
npm test

# Build the production Web UI bundle
npm run ui:build
```

---

## License

[MIT](LICENSE)
