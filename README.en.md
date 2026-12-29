# Nexus

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?logo=nodedotjs&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white">
</p>

<p align="center"><a href="README.md">简体中文</a> | English</p>

Nexus is a desktop tool that connects AI CLIs (Claude Code, Codex CLI, Kimi CLI, dsh-TUI) running on a Windows host and inside Docker containers to a single local gateway. On the Windows host it can also take over WorkBuddy's custom model list, pulling every per-entry vendor key into the gateway. CLIs are installed on the nodes; real API keys and usage data are stored centrally on the gateway.

![Overview](docs/screenshots/01-overview.png)

The tool does not modify container images: no Dockerfile changes, no rebuilds, and no container restarts. All operations run against live containers through the Docker Engine API (`exec`) and configuration injection.

## Problems addressed

| Current challenge | Nexus approach |
| --- | --- |
| Each container requires its own API key; rotation requires updating every container | The gateway holds the real keys; nodes use virtual keys (`nm_xxxxxxxx`); rotation happens in one place |
| No visibility into cost by container, CLI, or model | The gateway meters tokens and cost per request, attributed by node / CLI / model, denominated in CNY |
| CLI installation, configuration, and lifecycle management scattered across containers | A single entry point: probe → install → config injection → verify |
| Switching models requires editing every container | Model aliases (`fast` / `strong`) map to real models at the gateway, transparent to CLIs |

## Features

- One-click installation for all three CLIs; missing Node or pip dependencies are installed automatically
- Virtual key system: real keys stay on the gateway (AES-256-GCM at rest); rotation and revocation happen in one place
- Usage dashboard: 24-hour / 7-day trends, per-node and per-model breakdown, CSV export, CNY-denominated costs
- Model selection: a default model per provider, with overrides per node and CLI
- Auto-managed nodes: containers whose name or image matches a keyword (`builder`, `crosscompile`, etc.) join automatically
- Simulated upstream: authentication, metering, and the dashboard work without a real key, enabling offline testing at no cost
- WorkBuddy custom models: rewrites each entry of the user-level `~/.workbuddy/models.json` and of each project-level models.json, imports the per-entry vendor keys into the gateway, and leaves only a virtual key on the host
- dsh-TUI: registers a provider route in `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` pointing at `/dsh/v1`, stores the key in the credential file and pins the default model in `~/.dsh-tui/model.json`; every change is reversible

## Getting started

Requirements: Node.js ≥ 22.18 (the server uses only built-in modules, with no native dependencies) and network access to Docker Desktop or Docker Engine.

```bash
cd ai-node-manager
npm install        # frontend dependencies only
npm run build      # build frontend into web/dist
npm start          # start admin UI and gateway at http://127.0.0.1:8789
```

Tests:

```bash
npm test           # URL assembly regression: 143 assertions, no network access
npm run smoke      # 17 end-to-end checks; no real API key required (server must be running)
```

### Desktop build

```bash
npm run dist       # produces release/Nexus-Setup-<version>.exe (installer)
                   #     release/Nexus-Portable-<version>.exe (portable single file)
```

The desktop build runs on double-click, with a built-in window and system tray and no need for a preinstalled Node runtime. It shares the database, keys, and settings under `%APPDATA%\ai-node-manager` with the source build. See [docs/desktop.md](docs/desktop.md) for the process model and troubleshooting.

![Desktop](docs/screenshots/08-desktop.png)

## Usage workflow

1. **Select a node.** The Nodes page lists two kinds: the Windows host (the machine running the app) and Docker containers (auto-managed by keyword match or registered manually).
2. **Attach a CLI.** In the node detail view, install any missing CLI, then click "Attach to gateway". WorkBuddy ships with its own installer, so add a custom model in WorkBuddy first and then attach it. Claude Code configuration goes to `~/.claude/settings.json`, plus a standalone `CLAUDE_CODE_AUTO_MODE_SERVER=0` block that disables the auto-mode server check that fails behind a gateway; Codex and Kimi get their own `config.toml`, with the original backed up first.
3. **Select models.** Each provider card has a default model; to give one node a different model from the same provider, set it in the node detail under that CLI. Priority: node override > provider default > first alias. Re-attach that CLI once to apply.
4. **Run the CLIs.** Run `claude` / `codex` / `kimi` inside the container, or open a new PowerShell window on the host. Requests flow through the gateway automatically.
5. **Switch to real upstreams.** Enter a real API key on the Providers page; the gateway routes to providers with real keys first, and re-attaching maps model names to what that upstream actually recognizes.

## Architecture

```mermaid
flowchart TB
    subgraph ADMIN["Nexus admin plane - :8789"]
        UI["Overview / Nodes / Providers / Gateway / Usage / Settings"]
        SVC["Application services: Discovery / CLI / Config / Usage"]
        UI -->|"REST + SSE"| SVC
    end

    subgraph NODE["Node layer"]
        HOST["Windows host (PowerShell)"]
        CTR["Docker containers A / B / C<br/>AI CLIs (docker exec)"]
    end

    subgraph GATEWAY["AI gateway - :8899"]
        EP["/anthropic · /openai/v1 · /codex/v1 · /dsh/v1 · /workbuddy/v1"]
        INJ["virtual key -> real key injection"]
        MET["SSE passthrough + token metering"]
        EP --> INJ --> MET
    end

    UP["Upstream model services<br/>Anthropic / OpenAI / Kimi / GLM / DeepSeek"]

    SVC -->|"Docker Engine API (npipe / unix / tcp)"| HOST
    SVC -->|"Docker Engine API"| CTR
    SVC -.->|"control / hot reload"| EP
    HOST -->|"HTTP"| EP
    CTR -->|"HTTP"| EP
    MET --> UP

    classDef admin fill:#e8f0fe,stroke:#4285f4,color:#111
    classDef node fill:#e6f4ea,stroke:#34a853,color:#111
    classDef gw fill:#fef7e0,stroke:#f9ab00,color:#111
    classDef up fill:#fce8e6,stroke:#ea4335,color:#111
    class UI,SVC admin
    class HOST,CTR node
    class EP,INJ,MET gw
    class UP up
```

The admin UI binds to `127.0.0.1` only. The gateway binds to `0.0.0.0` so containers can reach it and authenticates requests with virtual keys.

## Built-in providers

Addresses, endpoints, and model lists are built in; adding a provider requires only selecting it. Providers whose single key drives both OpenAI-compatible and Anthropic-compatible paths share one row; plans with separate keys use separate rows.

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
| Tencent Cloud TokenHub | OpenAI + Responses + Anthropic | general | Hy4.1 flash (`hy4-flash`), Hy4, DeepSeek V4.1, GLM 5.4, Kimi K3.1, MiniMax M4, ... |
| Tencent Cloud TokenHub Token Plan | OpenAI + Responses + Anthropic | plan-only | same as the plan's model list, plus `tc-code-latest` auto routing |

### Configuration notes

- Rows marked "plan-only" require that plan's key; a pay-as-you-go key returns 401/403. The input field detects the key type from its prefix, and "Test connection" converts upstream error codes into a specific plan suggestion with a one-click fix.
- Qianfan is the only provider with three product lines, three key types, and three endpoint formats. OpenAI-compatible paths omit `/v1`; Anthropic-compatible paths include it. The two must not be mixed.
- Tencent Cloud TokenHub pay-as-you-go and Token Plan keys are not interchangeable: a general key goes to `/v1`, while an `sk-tp-` plan key goes to `/plan/v3` or `/plan/anthropic`. Guangzhou and Singapore keys are also site-bound; built-in prices follow the Guangzhou list.
- Domestic providers' Anthropic endpoints accept both authentication styles (`x-api-key` and `Authorization: Bearer`); the gateway sends both.
- USD pricing (Anthropic / OpenAI) converts to CNY at the configured rate in Settings; models without published prices are recorded as 0 and shown as "unpriced".

## WorkBuddy custom models

WorkBuddy keeps one `url` + `apiKey` per model rather than a single base URL and key, so it is taken over differently:

1. The WorkBuddy card appears only on the Windows host node (WorkBuddy has no in-container form) and probes the user-level `~/.workbuddy/models.json` plus the project-level models.json of every project WorkBuddy has opened.
2. On "Attach to gateway", each entry is read in turn: the protocol and vendor base are derived from `url`, the real key is imported as a provider (AES-256-GCM at rest; an existing keyed card is reused, never overwritten), and an alias is added for the model id.
3. The entry is rewritten to `http://127.0.0.1:8899/workbuddy/v1` with the virtual key `nm_localwin`; `name`, capability flags, and context length are preserved. The original file is backed up as `models.json.bak.anm` and restored when the config is removed.
4. Only OpenAI Chat Completions / Responses endpoints are taken over; Anthropic-native entries (`…/v1/messages`) are left untouched and reported with the reason.
5. Project-level config: when WorkBuddy opens a project it also reads that project's models.json, whose same-`id` entries override the user list. Nexus reads the opened-project list from the `workspaces` table of `~/.workbuddy/workbuddy.db` (read-only, never modified), then probes `.workbuddy/models.json` and `.codebuddy/models.json` inside each project (builds differ in the directory name; whichever exists is taken over). The card lists every project with a managed/total count and the masked file content.
6. A project-level original is backed up under the Nexus data directory (`backups/workbuddy/`), so no `.bak.anm` artifact lands in the project; removing the config restores user-level and project-level files byte for byte.
7. Usage is attributed to `workbuddy` separately from Kimi and other OpenAI-compatible clients. WorkBuddy watches these files and reloads them without a restart.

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

The Settings page also provides encrypted backup and restore (database, settings, and keys) and an activity log viewer with export.

## Security and limits

- The admin UI has no authentication but binds to `127.0.0.1` only. The gateway must be reachable from containers and authenticates requests with virtual keys. Do not expose port 8899 to the public internet.
- Gateway logs record container name, model, tokens, and cost; they never record request bodies or raw keys.
- Currently, three terminal CLIs (Claude Code, Codex CLI, Kimi Code CLI) plus WorkBuddy's custom model config on the Windows host are managed. ZCode is a desktop IDE and DeepSeek Harness a local web UI; both are out of scope.
- WorkBuddy's original `models.json` contains plaintext real keys. After attaching the gateway, only the virtual key remains locally; the original is backed up as `models.json.bak.anm` (also plaintext) and can be deleted once the migration is verified.
- Metering reads upstream `usage` fields first and estimates from character counts when they are missing; costs are indicative rather than authoritative for billing.
- Not yet implemented (roadmap): remote nodes (Node Agent + WebSocket tunnel), native OS Keychain, multi-user RBAC, cross-protocol translation.

## Docs

Each document is available in English and Chinese (switch using the link on its title line):

- [docs/implementation.en.md](docs/implementation.en.md) ([中文](docs/implementation.md)): gateway routing, upstream selection, CLI install details, and tech choices
- [docs/design.en.md](docs/design.en.md) ([中文](docs/design.md)): original technical design
- [docs/operations.en.md](docs/operations.en.md) ([中文](docs/operations.md)): deployment, monitoring, backup, and rollback
- [docs/testing.en.md](docs/testing.en.md) ([中文](docs/testing.md)): test strategy and quality gates
- [docs/desktop.en.md](docs/desktop.en.md) ([中文](docs/desktop.md)): desktop packaging and troubleshooting
- [docs/release.en.md](docs/release.en.md) ([中文](docs/release.md)): one-click tag, build, and publish to GitHub Release

## License

[MIT](LICENSE)
