# Implementation Notes
> [中文版](implementation.md) | English

For maintainers and secondary developers. The README keeps only the usage perspective; mechanism details and design trade-offs are collected here.

## 1. Virtual Keys and Source Identification

Each managed container is assigned a virtual Key of the form `nm_<first 8 chars of container ID>`; the local Windows node always uses `nm_localwin`. The gateway looks up the node from the request's `x-api-key` or `Authorization: Bearer` value, and uses this to attribute every call to a specific node and CLI.

## 2. Gateway Routing and Protocol Adaptation

The endpoint prefix determines the protocol and the upstream path rewrite rule:

- `/anthropic/v1/messages` → `${endpoint}/v1/messages`
- Same for `/openai/v1/chat/completions` and `/codex/v1/responses`
- `/workbuddy/v1/chat/completions` and `/workbuddy/v1/responses` serve WorkBuddy custom models and map to the openai and codex protocols respectively (see 9.1)
- `/dsh/v1/chat/completions` and `/dsh/v1/responses` serve dsh-TUI provider routes and map to the openai and codex protocols respectively (see 9.3)

When the endpoint address already contains a version segment (`/v1`, `/v2`, `/v1beta`), duplicates are removed by the actually matched length, so no duplicated segment like `/v2/v1/...` is produced. The root path `/v1/*` also works, with the protocol inferred from the path. `npm test` contains 143 URL-assembly assertions guarding this logic; changing the path rules will fail them immediately.

## 3. Protocol Splitting, No Protocol Conversion

The gateway only performs "same-protocol forwarding + Key replacement"; it does not translate OpenAI requests into Anthropic format, or vice versa. Therefore, an upstream with only OpenAI endpoints enabled cannot serve Claude Code, and an upstream with only Anthropic endpoints enabled cannot serve OpenAI-compatible tools.

This is intentional. The two protocols differ in the position of `system`, whether `max_tokens` is required, and the streaming event sequence (`message_start → content_block_delta → message_delta` vs. `data: [DONE]`); forcing a translation would silently drop fields.

## 4. Upstream Capability Determined by Endpoints

Each provider records a set of endpoints (`anthropic` / `openai` / `responses`), rather than one baseUrl plus one kind. Codex uses the Responses API, while most domestic vendors only support chat/completions, so when a request arrives the gateway first checks whether the vendor has a responses endpoint; if not, it returns 503 stating which endpoint is missing. It will not send the request to a chat-only vendor and leave the user to hit an upstream 404 with no clear cause.

## 5. Metering

Both streaming and non-streaming responses extract `usage` uniformly:

- Anthropic: `message_start.message.usage.input_tokens` + `message_delta.usage.output_tokens`
- OpenAI: `usage` from the chunk/body
- Responses API: `response.usage`

When missing, usage is estimated by character count (Chinese and English weighted separately). Models with time-of-day pricing (DeepSeek, ERNIE) are billed at the peak rate—better to overestimate cost. Models without an officially published list price have their price left blank, their cost recorded as 0, and are marked "Unpriced" on the dashboard. All costs are recorded in RMB: RMB prices are used directly, USD prices are converted at the exchange rate from "Settings → Pricing", and historical USD records are converted in one pass on upgrade.

## 6. Encrypted Storage

Real Keys are encrypted with AES-256-GCM before being stored. The master key is derived from `scrypt(hostname + username + local random salt)`, with the salt stored separately in `secret.key` (0600). Copying the database to another machine cannot decrypt it. The interface is isolated and can be replaced with an OS Keychain.

## 7. Mock Upstreams

When no real Key is configured, the gateway generates protocol-compliant responses locally (including SSE events and usage), so the full flow of authentication → metering → dashboard can be exercised without entering a Key, which is convenient for offline verification.

## 8. Upstream Selection Order and Demotion/Rerouting

Upstream selection order: model alias match → reverse lookup by real model name → claim ownership by preset model list → pick by protocol capability (real Key preferred).

The key rule is that mock cards do not steal real traffic: names seeded from built-in presets such as `fast` / `strong` / `kimi-for-coding` are all attached to mock cards. Once a card with a real Key and the required protocol capability appears in the database, requests are rerouted to it (an "Rerouted" entry is recorded in the activity log). The third position (claim by preset model list) solves a different problem: when a model name configured in the CLI appears only in one preset card's model list and is not registered as an alias, the gateway previously fell back to "pick the first card with a Key", sending the request to a vendor that did not recognize the model at all. Now ownership is looked up via `preset.models`, making routing predictable.

The gateway also self-checks upstreams at runtime. Having a Key filled in does not guarantee usability—the upstream may return 401/403 (wrong plan for the Key, model not allowed), or may be unreachable. On either error, the gateway temporarily demotes that card for 5 minutes, and subsequent requests are automatically rerouted to another card that has a Key, supports the protocol, and is not demoted, with the model name switched to one the new card recognizes (e.g. `claude-haiku-4-5` → `qianfan-code-latest`). Any response with status <500 immediately clears the demotion.

## 9. Installation and Configuration of the Three CLIs (Verified 2026-11)

The three CLIs are installed differently:

- **Claude Code**: `npm install -g @anthropic-ai/claude-code`, requires Node ≥ 18. One-click install automatically: detects/completes Node → probes the install source → trims platform packages by current architecture (`--os=linux --cpu=x64 --libc=glibc`; without trimming, all darwin/win32 binaries are downloaded—600MB+ and over 5 minutes; trimmed, about 235MB and a dozen seconds) → merges writes into `~/.claude/settings.json` (`hasCompletedOnboarding` written together with `env` to skip the first-launch onboarding). The gateway address/Key is written only to settings.json, not `~/.bashrc`; a separate block `export CLAUDE_CODE_AUTO_MODE_SERVER=0` is also written to disable the auto mode server-side security check that is unavailable when routed through the gateway (the same switch is also written into settings.json's env as a non-interactive fallback), and legacy gateway blocks are automatically removed. Finally, `claude --version` is used to verify. If the entire npm path fails, it falls back to the official native script `curl -fsSL https://claude.ai/install.sh | bash` (`irm https://claude.ai/install.ps1 | iex` on the Windows host).
- **Codex CLI**: `npm install -g @openai/codex`, requires Node ≥ 22; configuration is written to `~/.codex/config.toml` (`wire_api = "responses"` → gateway `/codex/v1`).
- **Kimi Code CLI**: the official `kimi-cli` on PyPI has been archived (the summary explicitly states "no longer maintained", and it requires Python ≥ 3.12, which cannot be installed on the base image's 3.10). The current version is distributed as a single binary: `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`, installed to `~/.kimi-code/bin`, requiring neither Node nor Python in the container. It does not read environment variables such as `OPENAI_BASE_URL`; configuration can only be written to `~/.kimi-code/config.toml` (`type = "openai"` + `base_url` + `api_key`), so config is written to that file.

When integrating Claude Code, only `~/.claude/settings.json` is written, which clears the user's existing auth keys for other vendors (such as `ANTHROPIC_AUTH_TOKEN`). Codex / Kimi write their respective `config.toml` in the container and inject variables in shell marker blocks; on the local Windows machine only `%USERPROFILE%\.codex\config.toml` / `%USERPROFILE%\.kimi-code\config.toml` are written. Original files are backed up automatically and restored as-is when the configuration is removed.

### 9.1 WorkBuddy Custom Models (Windows Host Only)

WorkBuddy does not use a single base URL and key: `~/.workbuddy/models.json` holds one `url` and `apiKey` per model, shared by the desktop app and the `codebuddy` CLI, which watches the file and reloads it on change. Taking it over therefore differs from the three CLIs:

- The file itself is the probe target (its presence makes the client manageable). The tool is marked `scope: local`; container probe and container config paths reject it outright so no config that can never work is written.
- Each entry's protocol is derived from the tail of `url`: `/chat/completions` → OpenAI, `/responses` → Responses, `/messages` → Anthropic. The first two are imported as providers (matched against existing cards by base; created if absent; key encrypted at rest, and a card that already has a key keeps the gateway-side key), with an `id → id` alias. Anthropic-native entries are out of scope for this version: they are left untouched and reported with the reason.
- Entries are rewritten to `http://127.0.0.1:8899/workbuddy/v1` plus the virtual key; every other field (`name`, `vendor`, `supportsToolCall`, `maxInputTokens`, `reasoning`, …) is preserved, as are the document shape (bare array or `{models, availableModels}`) and unknown top-level fields. The original is backed up as `models.json.bak.anm` and restored when the config is removed.
- A `/workbuddy` prefix was added to the gateway so these calls are attributed to `workbuddy` in usage instead of being mixed with Kimi on `/openai`.
- `models.json` has no comment syntax, so the virtual key `nm_localwin` doubles as the ownership marker: probes use it to report "attached", and writes use it to avoid backing up our own config as the "original".
- The file contains plaintext real keys, so the raw config returned to the admin plane masks every non-virtual key as `sk-…abcd`; real keys stay server-side.
- Project-level config is taken over as well. When a project is open, the client also reads that project's models.json and, under `SmartMerge`, lets same-`id` entries override the user list — so touching only the user file would leave real keys behind. The project list comes from WorkBuddy's own `~/.workbuddy/workbuddy.db` (`workspaces(path, last_opened_at)`): that table is the only reliable machine-wide list, while `~/.workbuddy/projects/<slug>` folder names are lossy and cannot be mapped back to real paths. The database is opened read-only; when the client's WAL lock refuses that, the `db`/`-wal`/`-shm` files are copied to a temp directory and read there. The registry is never written.
- Each project is probed for `.workbuddy/models.json` and `.codebuddy/models.json`: the client derives the directory name from its product config (`dataLayout.configDir.projectDirName`) — `.workbuddy` for WorkBuddy, `.codebuddy` for native CodeBuddy builds — so whichever exists is used, and both are taken over when both exist.
- Project files are read and written by Node directly (absolute paths, no shell channel), and their backups live under the Nexus data directory at `backups/workbuddy/<sha1>.json`, self-describing the original path, so no `.bak.anm` artifact lands in the user's repository; removing the config restores user-level and project-level files byte for byte. Re-running does not overwrite an existing backup, and a backup that turns out to be our own output is discarded.
- The probe result gained `workbuddyProjects` (root, directory name, file path, entry count, managed count, masked content) and the card lists every project. With project files but no user-level file the card still counts as found, so it can be attached directly.
- Two Windows-host fixes were required: config reads now fetch file bytes as base64 (Chinese text was being mangled by the OEM code page), and a progress-preference / UTF-8 output prologue is prepended (progress records were leaking CLIXML into config content).

### 9.2 npm source probing and retry hardening (2026-12)

Installing Claude Code (Codex is npm-distributed too, so the same applies) from a domestic network rarely fails at "cannot reach registry.npmjs.org"; it fails at "metadata answers, tarballs crawl". npm's per-request default is a 5-minute timeout with 2 retries, so a single dead socket can consume the whole 900-second job budget. Once the job is killed, `node_modules/.staging` and a half-written package directory stay behind in the global prefix, and the mirror retry then hits `ENOTEMPTY`/`EEXIST` — both attempts fail. The workaround users found by hand is to temporarily `npm config set registry <mirror>`, install, then switch back. `npm-source.ts` turns exactly that into code, shared by the container and Windows host paths:

- Probe with **real package metadata**, not the registry root: `/` is answered by a CDN edge, so "reachable" says nothing about installability. The probe URL looks like `https://registry.npmjs.org/@anthropic-ai%2fclaude-code` (the scope's `/` must be encoded) and records status plus elapsed time; curl first, wget / Invoke-WebRequest as fallback, with `--speed-limit/--speed-time` to cut off sockets that connect but never deliver data.
- Ordering: official unreachable → mirror first; official slower than `max(1.5s, mirror × 2)` → mirror first; otherwise official stays first (mirrors sync with a delay, so there is no reason to detour on a good link). Measured on one machine: official 5.0–8.0s versus mirror 0.7–1.7s, which lands on the "mirror first" side.
- Every npm command gets `--fetch-retries=1 --fetch-timeout=60000`, so a bad link fails within a minute and switches sources instead of burning the job timeout.
- Route order: official → mirror (`--registry`) → mirror (throwaway userconfig) → official native script (`install.sh` in a container, `install.ps1` on Windows). The third route copies the user's `~/.npmrc` minus `registry` (proxy, private-registry auth) into a temp file, appends the mirror `registry`, and points `--userconfig` at it; the file is deleted afterwards. Same effect as editing the config by hand and reverting it, but the user's global npm config is never written.
- Before each retry, the leftovers of the interrupted run are cleaned: the package directory, sibling platform packages under the same scope, and `.staging` — only for the package being installed.
- When every route fails, the error message includes the manual commands that are known to work, including the line that restores the official registry.

### 9.3 dsh-TUI provider routes (2026-12)

dsh-TUI (the terminal front end for DeepSeek Harness) takes neither an environment variable nor a single "base + key" file. Its model access is spread over three files it owns:

| Artifact | Location | What we write |
| --- | --- | --- |
| Provider route | `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` (`DSH_HOME` defaults to `~/.dsh`) | `llm-pi-ai.providers.nexus`: `baseURL` pointing at the gateway `/dsh/v1`, `apiKeyEnv: NEXUS_API_KEY`, `api: openai-completions`, `models` listing the pinned model |
| Credential | `$DSH_HOME/.credentials.yaml` (0600) | `NEXUS_API_KEY: <virtual key>` |
| Active choice | `~/.dsh-tui/model.json` | `{provider: "nexus", model: "<model>"}`, which outranks the profile default |

- The patch layer belongs to the user: it may hold `!!js` expressions, MCP `insert` rows and other providers, and the client rewrites the whole file on every `/provider` change. So it is **never parsed and re-serialized**: we locate the top-level `- id: llm-pi-ai` row, splice a `nexus` entry under `providers:` line by line, and leave the rest byte for byte. Reconnecting replaces that entry only (no duplicate keys); removing cuts the entry by indentation, drops the `providers:` level when it becomes empty, drops the whole row when nothing but the skeleton is left, and so restores the user's original file exactly. A flow-style `config: { ... }` is rejected with an actionable message instead of being rewritten lossily.
- A dedicated `/dsh` prefix was added: `/dsh/v1/chat/completions` → openai, `/dsh/v1/responses` → codex, and a bare `/dsh` or `/dsh/v1` defaults to chat. dsh-TUI usage is therefore attributed to `dsh-tui` instead of mixing with Kimi on `/openai`.
- Each of the three files keeps a `<file>.bak.anm` backup, written only when the current content lacks our markers (`nexus-gateway` comment, `NEXUS_API_KEY`, `"provider": "nexus"`) and no backup exists yet — so reconnecting never saves the gateway config as "the user's original". On removal the file is edited in place when the user added entries after the takeover; the backup is restored (or the file deleted) only when the file existed solely because of us.
- The client hot-reloads both the patch and `model.json`; no restart is needed, and picking `nexus` in `/model` has the same effect.
- Install (the final shape, after running the whole chain on a real Windows box): `npm install -g @deepseek-ai/dsh@0.2.1-rc.5 @deepseek-harness-tui/dsh-tui@latest pnpm` (the pinned version is `DSH_RUNTIME_PIN` in `catalog.ts`), which requires Node `^22.19 || >=24`; all three packages are installed and removed together, each for its own reason:
  - The TUI side needs the explicit `@latest` tag: the harness publishes prereleases only, and a bare package name resolves to `*`, which semver will not match against a prerelease (fails with `ETARGET`, observed). The packument probe must strip the tag too — `…%2fdsh-tui@latest` answers 404 on both npmjs and the mirror, so the probe used to call the mirror unreachable.
  - The runtime side is deliberately pinned instead of following `@latest`: dsh-tui 0.20.2 hardcodes a validated-runtime list in `cli/adapters/dsh/index.mjs` (stopping at `0.2.1-rc.5`) that is narrower than its own `peerDependencies` (which already list `0.2.2-rc.5`).
  - `pnpm` gates the profile bootstrap: the global package is only a launcher, the runnable TUI lives in `$DSH_HOME/profiles/dsh-tui` and is installed by the first `dsh-tui update` through `dsh plugin`, which forwards the install to pnpm and refuses to start without it.
- The host install also runs a "finalize runtime" step (`finalizeDshInstall`), which addresses three problems observed in practice:
  - **Invisible on PATH**: dsh-TUI locates its engine from `env.PATH` (`cli/adapters/dsh/locate.mjs`), while npm's global prefix is often absent from PATH on Windows, so `dsh.cmd` lands where the TUI never looks. The step prepends `npm prefix -g` to PATH and the probe looks the shims up in that prefix directly.
  - **Still missing in the user's own terminal**: prepending PATH inside the install step only affects that child process, so typing `dsh-tui` in PowerShell still raised `CommandNotFoundException` (observed). The finalize step therefore appends `npm prefix -g`, its `bin`, and `%APPDATA%\npm` to the **persistent user PATH** (append only, deduplicated, existing entries never rewritten). It also scans for entries where a lost semicolon glued two paths together (e.g. `…\Roaming\npmc:\Users\…`) and reports them, but deliberately does **not** rewrite them — a wrong automatic PATH rewrite costs far more than it saves.
  - **Profile never bootstrapped**: one `update` run materializes the profile.
  - **`update` pushes the engine past the gate**: it aligns the engine to the newest peer-allowed version (`0.2.2-rc.5`), so a "successful" bootstrap makes the next run fail with `ADAPTER_UNAVAILABLE` (reproduced end to end). The bootstrap therefore sets `DSH_TUI_UPDATE_ENGINE=0`, and an engine already past the gate is reinstalled at the pinned version first.
  - PowerShell always calls `npm.cmd`, never bare `npm`: the latter resolves to `npm.ps1` first and silently no-ops under a restrictive `ExecutionPolicy` while still exiting 0.
- Containers and the Windows host share the same file semantics and differ only in the command channel (`/bin/sh` vs PowerShell); both move file contents as base64 so non-ASCII text survives the code page.
- "Remove gateway config" and "uninstall" are different operations: the former only splices our fields out of the three files (the user's own lines stay); the latter additionally removes the real install. A full dsh-TUI uninstall deletes both npm global packages, the `dsh-tui`/`dst`/`dsh` shims in every suffix, the bootstrap artifacts inside the profile directory (`node_modules`, `package.json`, pnpm lockfiles, `.plugin-manager`), and the PATH directories Nexus added.
- Deliberately NOT deleted: the whole `~/.dsh-tui/` directory (session history, usage and settings live there — only our fields in `model.json` are removed), `cordis.patch.yml`/`cordis.yml` in the profile (user config), and `pnpm` (may be shared). PATH cleanup follows the same rule: `%APPDATA%\npm` often hosts Claude/Codex, so the script checks for their shims and keeps the entry when they are present, removing only directories left with dsh artifacts. `dshPathRemovals()` is the pure-function form of that decision and has its own assertions. PowerShell array literals must be `@(...)`; inserting `JSON.stringify`'s `[...]` directly parses as an index expression (caught by an isolated test).

## 10. Automatic Dependency Provisioning

When "One-Click Install" is clicked, missing runtimes or insufficient versions are installed in place:

- Insufficient Node version → download the official tarball (`nodejs.org/dist`, automatically falling back to `npmmirror` on failure), extract to `/usr/local/node-<ver>`, symlink `node/npm/npx` into `/usr/local/bin`, and set the npm global prefix to `/usr/local`; Alpine/musl uses `apk add nodejs npm` instead.
- Missing `pip` → try `python3 -m ensurepip` first, then fall back to the package manager; if the Python version is below the requirement, use `uv` to fetch a standalone interpreter without touching the system Python.
- Each step appears as an independent step in "Task Progress", with specific reasons on failure (no network, unsupported architecture, no package manager, etc.).
- Injected environment variables are blocked by tool (`# >>> ai-node-manager:<tool> >>>`), so configuring one tool does not overwrite another tool's variables.
- An upstream self-check runs before configuration: cards with a real Key and protocol support are probed in parallel (empty requests, no billing), preferring ones that actually work; if a card's Key is rejected by the upstream, it is automatically skipped and the reason is written in the result.

## 11. Technology Choices (Differences from the Design Document)

The design document recommended Tauri (Rust + React) for the GUI and Go for the gateway. The actual delivery uses an integrated implementation with Node.js 22 + React/Vite/Tailwind:

| Design Recommendation | This Implementation | Reason |
| --- | --- | --- |
| Tauri desktop shell (Rust) | Electron 45 desktop shell, with the main process hosting windows and the server running as a child process in pure Node mode | Electron ships Chromium + Node, so one runtime covers both the window and server environments, and the packaged app runs on double-click; the cost is an installer of about 120 MB. The frontend is a pure static build and the server is a single mjs file; when migrating to Tauri the former can be reused directly and the latter kept as a sidecar, with about 200 lines of main-process logic being portable |
| Go gateway (separate process) | Embedded gateway in the same process (Node `http`/`https`) | Single-process deployment is better suited to this scale anyway; it eliminates cross-process config synchronization, and hot updates work naturally. The gateway module is decoupled from the business logic (`server/src/gateway/*`) and can be ported to Go or a separate Node process if needed |
| SQLite (better-sqlite3) | `node:sqlite` (built into Node) | Zero native dependencies, no compilation |
| OS Keychain for Keys | AES-256-GCM + machine-bound key | Pure Node cannot call Credential Manager; an equivalent-strength solution is used instead, with the `core/crypto.ts` interface isolated |
| Docker Engine API | Same (no dependency on docker CLI) | Direct connection via Windows named pipe has been verified |

The boundaries of the real trade-offs are documented in `docs/testing.md` §6.

## 12. Update Check (GitHub Releases)

"Settings → About → Check for updates" calls the local API `GET /api/system/update-check`. The server requests
`https://api.github.com/repos/conanyc/nexus/releases/latest`, compares the tag with the installed `package.json`
version and returns a structured result.

- Every release created by `scripts/release.mjs` is tagged `v<version>` and carries two exe assets, so the check
  reads the version from the tag (stripping `v`) and compares `major.minor.patch` numerically, with no semver
  dependency.
- Only the `latest` endpoint is used: drafts and prereleases are excluded, so an unpublished build is never
  offered. Unparseable tags are rejected.
- The request is read-only and unauthenticated — public releases need no token, so neither side touches GitHub
  credentials. A `User-Agent` and API version header are sent, with an 8-second timeout.
- Network failures, rate limiting (HTTP 403) and "no releases yet" (404) are returned as an `error` field with
  HTTP 200 and rendered inline. Raw exceptions are never forwarded (they could expose proxy details).
- Results appear in the About panel: version badge, publish date, release notes and asset download links.
  `target="_blank"` links are routed to the system browser by the desktop shell's `setWindowOpenHandler`, so
  the management UI is never replaced.
- Version lookup must handle two layouts: from source, `server/src/api/system.ts` can read
  `../../../package.json`; packaged, `server.mjs` sits in `<install-dir>/resources/server/` so that relative
  path resolves to the install directory's parent (observed as `D:\softwares\package.json`), and plain Node
  (`ELECTRON_RUN_AS_NODE`) cannot read the manifest inside app.asar. The Electron main process therefore passes
  `app.getVersion()` via `ANM_VERSION`; `appVersion()` prefers it, then tries a few candidate paths and finally
  returns `0.0.0`. It never throws — otherwise both `/version` and `/update-check` would fail with 500.

## 13. Qianfan Price Auto-Sync

`node scripts/sync-qianfan-prices.mjs` previews differences; add `--apply` to write them. A weekly job is configured to automatically fetch the official "Model Service Billing" page every Monday at 09:00. The rule is: promotional prices take priority + the peak tier, with units converted to yuan per million Tokens; only models already in the presets are updated (no additions, no guessed prices), writing both to `presets.ts` (effective for new seeds) and to local database aliases (effective for existing users). If a website redesign causes parsing to fail, an error is reported and nothing is written. After source presets are updated, the desktop app must be repackaged to take effect; before running `--apply`, it is advisable to close the running app to avoid database locks.
