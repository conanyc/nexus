# Test Strategy and Acceptance Checklist — Nexus
> [中文版](testing.md) | English

## 1. Strategy Overview

| Level | Coverage | Method | Status |
| --- | --- | --- | --- |
| Static checks | Frontend TypeScript strict-mode type checking | `npx tsc --noEmit` | ✅ 0 errors |
| Build gate | Production build works, artifact size controlled | `npm run build` | ✅ ~238KB JS / 31KB CSS (gzip 72KB / 6KB) |
| End-to-end smoke | Auth, three-protocol adaptation, SSE, metering, persistence, export, settings | `npm run smoke` (16 items) | ✅ 16/16 |
| Real-environment verification | Real Docker container discovery / probing / config injection / container→gateway connectivity | Executed against 6 real toolchain containers | ✅ Verified (see §4) |
| UI visual regression | 6 pages rendering, console errors | Headless Chrome + CDP screenshots | ✅ No console errors |
| Manual acceptance | Interaction paths, destructive-operation confirmation, empty-state guidance | Manual walkthrough checklist | See §5 |

## 2. Automation: `npm run smoke`

Prerequisites: `npm start` is running, Docker is available, and at least one managed container exists.

```
✓ control-plane health check /api/health
✓ node discovery: Docker Engine online            Docker 28.4.0 · 8 containers
✓ managed container exists with a virtual key     dev-app-... → nm_xxxxxxxx
✓ gateway health check /health                    port 8899
✓ auth: missing virtual key returns 401           missing_api_key
✓ auth: forged virtual key returns 401            invalid_api_key
✓ Anthropic protocol (non-streaming)              input 3 / output 44
✓ Anthropic protocol (SSE streaming)              6 events, incl. message_delta
✓ OpenAI-compatible protocol (/openai/v1)         usage {prompt_tokens...}
✓ Codex Responses API (/codex/v1)                 object=response
✓ metering persisted: usage record added          1h 37 requests · $0.0137
✓ usage trend time buckets filled                 day · 8 buckets
✓ CSV export                                      41 rows · text/csv
✓ provider list and model aliases                 5 providers · no plaintext key leaked
✓ settings read/write                             7 keywords · gateway :8899
✓ in-container probe (real docker exec)           npm=true
```

On failure the process exits with code 1, suitable for CI or local pre-commit checks.

## 3. Quality Gates

All of the following must be satisfied before release:

1. `npx tsc --noEmit` reports no errors (frontend).
2. `npm run build` succeeds and the `web/dist` artifacts exist.
3. `npm run smoke` fully passes.
4. All six pages have no browser console errors / warnings.
5. Destructive operations (uninstalling a CLI, deleting a provider, clearing historical data) must show a confirmation dialog.
6. No plaintext API Key may appear in any API response (asserted in smoke tests).

## 4. Real-Environment Verification Record

Verification environment: Windows 11 + Docker Desktop 4.46 / Engine 28.4.0, 8 local containers (toolchain images for multiple architectures).

| Verification point | Method | Result |
| --- | --- | --- |
| Automatic enrollment | Read `/api/containers` after startup | 6 containers matched keywords and were auto-enrolled; `matrixhub-apiserver` correctly excluded |
| Real probing | `GET /api/containers/:id/cli` (internally via Engine API exec) | Correctly detected `/usr/local/bin/claude` installed, node/npm/python3 present, pip missing |
| Config injection | Ran configure on a container without a CLI | `~/.bashrc` + `~/.profile` each received a marked block; content includes `ANTHROPIC_BASE_URL` and `nm_<id8>`; repeated runs do not create duplicate blocks |
| Config rollback | Re-probe after DELETE config | `configRaw` reverts to null; container returns to its original state |
| Container → gateway connectivity | `POST /api/containers/:id/gateway-check` | Inside the container, `curl http://host.docker.internal:8899/health` returns 200 |
| Gateway end-to-end flow | 12 real HTTP requests (including SSE) | Virtual Key resolution → alias substitution (fast→claude-haiku-4-5) → simulated upstream response → usage extraction → cost calculation → SQLite persistence → dashboard display |
| Silent isolation | Provider API response bodies | No `apiKey` / `api_key_enc` fields |

## 5. Manual Acceptance Checklist

### 5.1 Overview

- [x] Four KPIs consistent with container / usage / gateway status
- [x] Empty state shown when there is no usage, with a clear "Generate demo traffic" action
- [x] Trend chart has a continuous 7-day axis (missing time buckets filled with zero)
- [x] Activity feed appends in real time (SSE)

### 5.2 Containers and Nodes

- [x] Search (name / image / ID), filter (all / managed / running / pending)
- [x] Enroll / un-enroll takes effect immediately and refreshes
- [x] "Probe" disabled for non-running containers, with a title tooltip explaining why
- [x] "Resync" action provided for an empty list

### 5.3 Container Details

- [x] Each of the three CLIs shows install state, gateway integration state, executable path, and runtime availability
- [x] Actionable suggestions when a runtime is missing (pointing to custom install commands on the Settings page)
- [x] After one-click install, the right side shows 5-stage step-by-step progress and failure reasons; install logs are expandable
- [x] Virtual Key, three endpoint types, and curl self-test snippets are one-click copyable
- [x] Uninstall goes through a confirmation dialog explaining scope of impact and recoverability

### 5.4 Providers and Models

- [x] Keys are write-only (input empty; after saving, shows "Encrypted storage")
- [x] Test connection gives a reachability result and latency
- [x] Aliases can be added/removed, prices editable; after saving, prompts "No changes needed on the container side"
- [x] Deleting a provider requires confirmation and states that the Virtual Key is unaffected

### 5.5 Gateway

- [x] Status, port, uptime, container-reachable address
- [x] Three-endpoint table + copy; Virtual Key list isolated per container
- [x] Real-time request log shows protocol / model / tokens / latency / cost / status per entry
- [x] Restart gateway button does not affect containers

### 5.6 Usage and Cost

- [x] 24h / 7d / 30d switching; hourly / daily aggregation auto-selected
- [x] Switch between three attribution dimensions: container / model / CLI
- [x] Pagination works correctly; boundary buttons disabled
- [x] CSV export correctly recognized by Excel (UTF-8 BOM)

### 5.7 Settings

- [x] Add/remove keywords, port and bind address, publicHost, auto-probe
- [x] Install command overrides set per CLI and persisted
- [x] Data directory display; clearing historical data requires confirmation
- [x] "Capability boundaries" accurately lists unimplemented items

### 5.8 UI Baseline (ui-skills / baseline-ui)

- [x] No gradients, no glow, single accent color (sky) + semantic status colors
- [x] Interaction feedback ≤ 200ms, transitions only on `colors`
- [x] Data columns `tabular-nums`, headings `text-balance`, body `text-pretty`
- [x] All icon buttons have `aria-label`; modals use native `<dialog>` (focus trap + Esc)
- [x] Every empty state includes one clear next-step action
- [x] No `h-screen` (use `min-h-dvh` / `h-dvh`)

## 6. Not Covered and Known Gaps

| Item | Reason | Follow-up |
| --- | --- | --- |
| Real upstream forwarding (Anthropic / OpenAI, etc.) | Requires a real API Key and billing; not tested in this delivery | Fill in the Key, click "Test Connection" + make one real request to confirm; forwarding logic shares the same metering/persistence path as the simulated branch |
| Real CLI installation (`npm i -g @anthropic-ai/claude-code`) | Would write 50MB+ of dependencies into the user's existing containers; not executed without permission | Run once on a disposable container; failure paths and error messages are implemented |
| Codex WebSocket channel | Marked as an optional path in the design doc; currently uses Responses API + SSE | Evaluate WS tunneling in Phase 3 |
| Remote nodes / multi-node view | Part of Phase 3 | See README roadmap |
| Long-duration stress / concurrent streaming | Single-machine scenario; no stress quantification done | When needed, use autocannon to verify with 50 concurrent requests against `/anthropic` |
