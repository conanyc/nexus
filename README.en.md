# Nexus

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?logo=nodedotjs&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white">
</p>

<p align="center"><a href="README.md">简体中文</a> | English</p>

A desktop tool that wires AI CLIs (Claude Code, Codex CLI, Kimi CLI) running on a Windows host and inside Docker containers to a single local gateway. The CLIs live on the nodes; real API keys and usage accounting live on the gateway.

![Overview](docs/screenshots/01-overview.png)

Nothing touches your images: no Dockerfile edits, no rebuilds, no container restarts. Everything happens after the containers are up, through the Docker Engine API (`exec`) and config injection.

## The problem it solves

| Today | With Nexus |
| --- | --- |
| Every container needs its own API key; rotating one means touching each container | The gateway holds the real keys, nodes use virtual keys (`nm_xxxxxxxx`); rotate once |
| No idea which container, CLI, or model burned how much | The gateway meters tokens and cost per request, attributed by node / CLI / model, billed in CNY |
| CLI install, config, and lifecycle scattered across containers | One place: probe → one-click install → config injection → verify |
| Switching models means editing every container | Model aliases (`fast` / `strong`) map to real models at the gateway; CLIs never notice |

## Features

- One-click install for all three CLIs; missing Node or pip gets patched on the spot
- Virtual key system: real keys stay on the gateway (AES-256-GCM at rest), rotation and revocation touch one place
- Usage dashboard: 24-hour / 7-day trends, per-node and per-model breakdown, CSV export, CNY pricing throughout
- Model selection: a default model per provider, with per-node, per-CLI overrides
- Auto-managed nodes: containers whose name or image matches a keyword (`builder`, `crosscompile`, ...) join automatically
- Simulated upstream: auth, metering, and the dashboard all work without a real key, so you can test offline

## Getting started

You need Node.js ≥ 22.18 (the server uses only built-in modules, no native deps) and a reachable Docker Desktop or Docker Engine.

```bash
cd ai-node-manager
npm install        # frontend deps only
npm run build      # build frontend into web/dist
npm start          # start admin UI + gateway, open http://127.0.0.1:8789
```

Tests:

```bash
npm test           # URL assembly regression, 143 assertions, no network
npm run smoke      # 17 end-to-end checks, no real API key needed (server must be running)
```

### Desktop build

```bash
npm run dist       # produces release/Nexus-Setup-<version>.exe (installer)
                   #     release/Nexus-Portable-<version>.exe (portable single file)
```

Double-click and go — no Node preinstalled, no browser needed. The desktop build shares the database, keys, and settings under `%APPDATA%\ai-node-manager` with the source build. See [docs/desktop.md](docs/desktop.md) for process details and troubleshooting.

![Desktop](docs/screenshots/08-desktop.png)

## Workflow

1. **Pick a node.** The Nodes page lists two kinds: the Windows host (always present) and Docker containers (auto-managed on keyword match, or registered manually).
2. **Attach a CLI.** In the node detail, install anything missing, then click "Attach to gateway". Claude Code config goes to `~/.claude/settings.json`, plus a standalone `CLAUDE_CODE_AUTO_MODE_SERVER=0` block that disables the auto-mode server check that fails behind a gateway; Codex / Kimi get their own `config.toml`, with the original backed up first.
3. **Pick models.** Each provider card has a default model; to give one node a different model from the same provider, set it in the node detail under that CLI. Priority: node override > provider default > first alias. Re-attach that CLI once to apply.
4. **Use it.** Run `claude` / `codex` / `kimi` inside the container, or open a new PowerShell window on the host. Requests flow through the gateway automatically.
5. **Go live.** Enter a real API key on the Providers page; the gateway routes to providers with real keys first, and re-attaching pins model names to what that upstream actually recognizes.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                  Nexus (admin UI :8789)                       │
│   Overview / Nodes / Providers / Gateway / Usage / Settings   │
│   REST + SSE ──► app services (Discovery / CLI / Config/Usage)│
└───────────────┬──────────────────────────────┬───────────────┘
                │ Docker Engine API            │ control (hot reload)
                │ (npipe / unix / tcp)         ▼
┌───────────────▼──────────────┐      ┌────────────────────────┐
│  Node Layer                   │      │ AI Gateway (:8899)      │
│  · Windows host (PowerShell)  │      │ /anthropic              │
│  · Docker containers A/B/C    ├─────►│ /openai/v1              │
│    AI CLIs (docker exec)      │ HTTP │ /codex/v1               │
└──────────────────────────────┘      │ virtual→real key inject │
                                      │ SSE passthrough + meter │
                                      └───────────┬────────────┘
                                                  ▼
                                    Anthropic / OpenAI / Kimi / GLM / DeepSeek
```

The admin UI binds to `127.0.0.1` only; the gateway binds `0.0.0.0` so containers can reach it, authenticated by virtual keys.

## Built-in providers

Addresses, endpoints, and model lists ship built in. Providers whose single key drives both OpenAI-compatible and Anthropic-compatible paths get one row; plans with separate keys get their own.

| Provider | Endpoints | Key | Built-in models |
| --- | --- | --- | --- |
| Anthropic | Anthropic Messages | general | `claude-haiku-4-5`, `claude-sonnet-4-5` |
| OpenAI | OpenAI + Responses | general | `gpt-5-mini`, `gpt-5` |
| DeepSeek | OpenAI + Anthropic | general | `deepseek-flash`, `deepseek-v4-pro` |
| Baidu Qianfan | OpenAI + Anthropic | general | ERNIE 5.5 / 5.1, ERNIE 4.5 Turbo, DeepSeek V4, Qwen3, Kimi K2.6, GLM 5.1 |
| Qianfan Token Plan | OpenAI + Anthropic | plan-only | same as Qianfan, plus `qianfan-code-latest` |
| Qianfan Coding Plan | OpenAI + Anthropic | plan-only | `qianfan-code-latest`, `deepseek-v4-pro`, `glm-5.1` |
| Kimi Code (membership) | OpenAI + Responses + Anthropic | membership-only | `k3.1-pro`, `k3`, `kimi-for-coding`, ... |
| Kimi open platform | OpenAI | general | `kimi-k3.1-pro`, `kimi-k2.6` |
| GLM open platform | OpenAI | general | `glm-5.1`, `glm-4.6`, `glm-4.5-air` |
| GLM Coding Plan | Anthropic | plan-only | same as GLM, endpoint `/api/anthropic` |

A few things that bite people:

- Rows marked "plan-only" need that plan's key; a pay-as-you-go key gets 401/403. The input field detects the key prefix on the spot, and "Test connection" translates upstream error codes into which plan the key belongs to, with a one-click fix.
- Qianfan is the only provider with three product lines, three keys, and three URL shapes. The OpenAI-compatible paths have no `/v1`; the Anthropic-compatible paths do.
- Domestic Anthropic endpoints accept both auth styles (`x-api-key` and `Authorization: Bearer`); the gateway sends both.
- USD pricing (Anthropic / OpenAI) converts to CNY at the rate in Settings; models without published prices cost 0 and show "unpriced".

## Configuration

`%APPDATA%/ai-node-manager/settings.json`; restart to apply:

| Field | Default | Description |
| --- | --- | --- |
| `keywords` | embedded / builder / crosscompile, ... | auto-manage keywords |
| `apiPort` | 8789 | admin UI port |
| `gatewayPort` | 8899 | gateway port |
| `gatewayBind` | 0.0.0.0 | gateway bind address |
| `publicHost` | host.docker.internal | hostname containers use to reach the gateway |
| `autoProbe` | true | probe CLIs on newly managed containers |
| `installOverrides` | {} | override install commands (offline mirrors / private registries) |
| `usdCnyRate` | 7.1 | USD→CNY rate for USD-priced models |
| `theme` / `language` | system / zh | UI theme and language (nav and page titles localize) |
| `launchAtStartup` / `startMinimized` | false | desktop build: autostart, start minimized |

The Settings page also offers encrypted backup / restore (database + settings + keys) and an activity log viewer with export.

## Security and limits

- The admin UI has no auth but binds to `127.0.0.1` only; the gateway must be reachable from containers and authenticates via virtual keys. Do not expose 8899 to the internet.
- Gateway logs record container name, model, tokens, and cost — never request bodies or raw keys.
- Only three terminal CLIs are managed today: Claude Code, Codex CLI, Kimi Code CLI. ZCode is a desktop IDE and DeepSeek Harness a local web UI; both are out of scope.
- Metering reads upstream `usage` fields first and estimates from character counts when missing; costs are indicative, not billing.
- Not implemented (roadmap): remote nodes (Node Agent + WebSocket tunnel), native OS Keychain, multi-user RBAC, cross-protocol translation.

## Docs

Each document is available in English and Chinese (switch via the link on its title line):

- [docs/implementation.en.md](docs/implementation.en.md) ([中文](docs/implementation.md)) — gateway routing, upstream selection, CLI install details, tech choices
- [docs/design.en.md](docs/design.en.md) ([中文](docs/design.md)) — original technical design
- [docs/operations.en.md](docs/operations.en.md) ([中文](docs/operations.md)) — deployment, monitoring, backup, rollback
- [docs/testing.en.md](docs/testing.en.md) ([中文](docs/testing.md)) — test strategy and quality gates
- [docs/desktop.en.md](docs/desktop.en.md) ([中文](docs/desktop.md)) — desktop packaging and troubleshooting
- [docs/release.en.md](docs/release.en.md) ([中文](docs/release.md)) — one-click tag, build, and publish to GitHub Release

## License

[MIT](LICENSE)
