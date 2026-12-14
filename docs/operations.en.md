# Operations Manual — Nexus
> [中文版](operations.md) | English

For engineers taking over: deployment, boot autostart, monitoring and alerting, backup and recovery, troubleshooting, rollback.

---

## 1. Deployment Model

The current version uses **single-machine local deployment**: one Node process hosts both the management plane (GUI + REST + SSE) and the gateway proxy, with data stored in local SQLite.

| Component | Process / Port | Description |
| --- | --- | --- |
| Management plane | Node process, `127.0.0.1:8789` | Static site + REST + SSE, local machine access only |
| Gateway | Same process, `0.0.0.0:8899` | CLI inside containers accessed via `host.docker.internal:8899` |
| Database | `%APPDATA%/ai-node-manager/anm.db` | SQLite (WAL mode), ~1KB / 1000 requests |
| Config | `%APPDATA%/ai-node-manager/settings.json` | Managed keywords, ports, publicHost |
| Key salt | `%APPDATA%/ai-node-manager/secret.key` | Paired with the database, **must not be lost or migrated across machines** |

macOS: `~/Library/Application Support/ai-node-manager`; Linux: `~/.local/share/ai-node-manager`.
The `ANM_DATA_DIR` environment variable can override the data directory (multi-instance / test isolation).

### 1.1 Windows Boot Autostart (Scheduled Task)

```powershell
$action  = New-ScheduledTaskAction -Execute "node.exe" `
  -Argument '--disable-warning=ExperimentalWarning "C:\path\to\ai-node-manager\server\src\main.ts"'
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "Nexus" -Action $action -Trigger $trigger -RunLevel Limited
```

Run `npm run build` first to generate `web/dist`; otherwise the management plane returns 404 (the API remains available).

### 1.2 Linux systemd

```ini
# /etc/systemd/system/ai-node-manager.service
[Unit]
Description=Nexus
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=simple
User=%i
WorkingDirectory=/opt/ai-node-manager
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server/src/main.ts
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

> On a native Linux host, `host.docker.internal` is not resolvable by default. Two options:
> 1. In "Settings", change `publicHost` to the host's LAN IP (containers can connect directly);
> 2. Add `--add-host=host.docker.internal:host-gateway` when starting the container.

---

## 2. Monitoring and Alerting

### 2.1 Collection Criteria

| Metric | Source | Recommended Threshold |
| --- | --- | --- |
| Management plane alive | `GET /api/health` | 3 consecutive failures → alert |
| Docker node online | `GET /api/overview` → `node.status` | `offline` for 2 minutes → alert |
| Gateway alive | `GET http://127.0.0.1:8899/health` | non-200 → alert |
| Gateway error rate | `GET /api/usage/summary?range=1h` → `errors / requests` | > 5% → alert |
| Today's cost | Same as above → `cost` | exceeds 80% of budget → notification |
| Container readiness rate | `/api/overview` → `readyCount / managedCount` | below 80% → notification (mostly unconfigured) |
| Upstream 5xx | Gateway log `logActivity('error','gateway',...)` | investigate immediately upon occurrence (expired Key / unpaid bill / rate limiting) |

### 2.2 Minimal Inspection Script (Can Be Used by an External Scheduled Task)

```bash
# every 5 minutes
curl -fsS http://127.0.0.1:8789/api/health || echo "manager down"
curl -fsS http://127.0.0.1:8899/health | grep -q '"running":true' || echo "gateway down"
curl -fsS "http://127.0.0.1:8789/api/usage/summary?range=1h"   # errors / cost into time-series DB
```

Logs: process stdout (startup banner, exceptions) + SQLite `activity` table (structured event stream, queryable directly via SQL or through `/api/activity`).

```sql
-- last 50 errors
SELECT ts, kind, message FROM activity WHERE level = 'error' ORDER BY id DESC LIMIT 50;
-- cost by container over the last 7 days
SELECT container_name, SUM(estimated_cost) c FROM usage_records
WHERE ts > datetime('now','-7 day') GROUP BY container_name ORDER BY c DESC;
```

---

## 3. Backup and Recovery

```bash
# cold backup after stopping the process (in WAL mode you must stop first, or use sqlite3 .backup)
cp anm.db anm.db.bak
cp settings.json settings.json.bak
cp secret.key secret.key.bak        # must be backed up together with anm.db
```

Recovery: place files with the same names back into the data directory, then start the process. **Losing secret.key = all real Keys cannot be decrypted** and must be re-entered (container-side virtual Keys are unaffected).

Migration to a new machine: because the master key is bound to hostname + username, `anm.db` + `secret.key` copied to a new machine **cannot be decrypted**. Re-enter the API Key on the new machine when migrating.

Data retention: `usage_records` and `activity` older than 90 days are automatically cleaned up at startup; you can also clean up manually on the "Settings" page.

---

## 4. Troubleshooting

| Symptom | Investigation | Resolution |
| --- | --- | --- |
| Opening 8789 shows a blank page / cannot connect | Is the process running; has `npm run build` been executed | Re-run `npm start`; if not built, run `npm run build` first |
| Overview shows "Docker Engine unavailable" | Is Docker Desktop running; has `DOCKER_HOST` been changed | Start Docker Desktop; or set a correct value such as `DOCKER_HOST=unix:///var/run/docker.sock` |
| Container list is empty but Docker has containers | Keywords do not match | Manually manage on the "Containers and Nodes" page, or add keywords in "Settings" |
| One-click install reports "missing Node.js/npm" | `npm —` in the probe line | Switch to an image that includes Node; or change the custom install command in Settings (e.g. `apk add nodejs npm && npm i -g ...`) |
| Installation fails, logs show network errors | Can the container access the registry; the “Selecting install source” step lists the status code and latency of both the official registry and the mirror | One-click install already switches sources by probe result (official → mirror → mirror via a temporary npm config → official native script) and cleans up the leftovers of an interrupted run before each retry. If it still fails, run the manual commands quoted in the error, or switch to offline installation (override installOverrides) |
| A previous install timed out halfway and retries report `ENOTEMPTY` / `EEXIST` | A half-written tree and `.staging` are left in the global prefix | Retries now clean that up automatically; manually, run `npm cache verify` and delete the package directory under the global prefix, then retry |
| `claude` inside the container still connects to the official endpoint | Environment variables only take effect in **new sessions** | Re-enter the container with `docker exec`; confirm `~/.bashrc` has the `# >>> ai-node-manager >>>` block |
| "Self-check connectivity inside container" unreachable | Is `publicHost` correct; firewall | For Docker Desktop use `host.docker.internal`; for Linux change to the host IP or add host-gateway |
| Gateway returns 401 `invalid_api_key` | Does the virtual Key match the container | Copy the container's virtual Key on the "Gateway" page and reconfigure |
| Gateway returns 502 `upstream_key_missing` | Provider has no real Key entered | Enter a Key or enable mock mode |
| Gateway returns 503 with "no Responses API endpoint configured" | Codex's request was routed to a provider that only supports chat/completions | This is expected behavior: Codex uses the Responses API, supported only by providers such as OpenAI and Kimi Code. Go to the "Providers" page and enable a provider with a Responses endpoint, or switch models |
| Upstream 401 `token_plan_person_api_key_not_allowed` | This is a Token Plan personal Key entered into the pay-as-you-go "Baidu Qianfan" | After clicking "Test Connection", the result has a **one-click refill** button that moves it directly to "Baidu Qianfan Token Plan" (`/v2/tokenplan/personal`); the original card automatically falls back to mock. You can also tell by prefix: Token Plan Keys start with `bce-v3/ALTAKSP-`, pay-as-you-go Keys with `bce-v3/ALTAK-` |
| Upstream 403 `token_plan_person_model_not_supported` | The Key is correct, but the model is not on the plan's allowlist | Use `qianfan-code-latest` (switch models in the Qianfan console under "Subscription Management", effective in about 1 minute), or use a model listed in the cost plan (verified allowlist: `qianfan-code-latest`, `ernie-5.5-flash-preview`, `deepseek-v4-pro`, `glm-5.2`, `glm-5.1`). When the probe hits this code it automatically retries once with `qianfan-code-latest`, so it will not be misreported as a Key issue |
| Upstream 401 `invalid_iam_token` | The Key itself is not accepted | Copy it again (make sure there are no newlines / spaces), confirm the Key has not been deleted, and confirm it matches the account |
| Upstream 401/403 | Key expired, wrong Key scope, or incorrect endpoint | Click "Test Connection" on the "Providers" page; it lists results per endpoint and states directly which plan to use. 401/403 almost always mean the wrong Key was used (plan Key ≠ pay-as-you-go Key) |
| Upstream 404 `page not found` / `404 page not found` | Path is malformed: a provider's OpenAI-compatible path does not necessarily include `/v1` | Qianfan's plan URLs (`/v2/coding`, `/v2/tokenplan/personal`) **do not include v1**, while Anthropic paths **do include v1**. Built-in presets are configured per the official docs; `npm test` has 14 URL-construction assertions to verify |
| Upstream 404 `/v1/responses` | The provider has no Responses API | Same as above: switch to a provider that supports Responses, or use the `/openai/v1` endpoint |
| No data on the Usage page | Requests did not go through the gateway / wrong time range | Use "Generate Demo Traffic" on the Overview page to verify the chain; or confirm the CLI uses the injected base URL |
| `npm install` hangs | Slow network to the registry | One-click install probes first and adds `--fetch-timeout=60000 --fetch-retries=1` to every npm command; when running it by hand use `npm i --registry=https://registry.npmmirror.com` |
| The dsh-TUI row says "attached" but sessions still use the old model | Whether `/model` changed `~/.dsh-tui/model.json`, and whether `llm-pi-ai.providers.nexus` still exists in `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` | Click "Reconfigure", or pick `nexus` in dsh-TUI's `/model`; both files hot-reload, no restart needed |
| dsh-TUI attach fails with "single-line form" | The user's patch layer wrote `config` / `providers` as flow style (`{ ... }`) | Add or remove a provider once in dsh-TUI's `/provider` so the block expands, then attach again; Nexus will not rewrite that structure |
| dsh-TUI install fails with `No matching version found for @deepseek-ai/dsh@*` | The package ships prereleases only, and `*` does not match a prerelease | One-click install passes an explicit tag; by hand use `npm i -g @deepseek-ai/dsh@0.2.1-rc.5 @deepseek-harness-tui/dsh-tui@latest` |
| dsh-TUI exits immediately with `ADAPTER_UNAVAILABLE: This adapter validates DSH …` | The installed runtime is one the TUI does not accept: the adapter's validated list is narrower than its own peer range, and `@latest` is past the end of it | Reinstall the runtime version named in the error: `npm i -g @deepseek-ai/dsh@0.2.1-rc.5`, then re-check `dsh-tui --version`; do not bump DSH to `@latest` by hand |
| After installing dsh-TUI, `doctor` says `dsh: not found` and the card shows it as not installed | npm's global directory is missing from PATH (common with a custom Node prefix on Windows), and dsh-TUI resolves its engine from PATH | Configure the gateway again — Nexus appends `npm prefix -g` to the **user** PATH (not just the current process); reopen any terminal that was already open |
| Typing `dsh-tui` in a terminal fails with "not recognized as the name of a cmdlet" | Same cause: the program lives in `%APPDATA%\npm`, which is not on PATH | Reopen the terminal (Nexus has written the user PATH); or add `%APPDATA%\npm` to PATH by hand |
| A PATH entry in System Properties looks like `…\Roaming\npmc:\Users\…` | The semicolon between two paths was lost, gluing them into one that resolves to neither | Split it back into two entries; Nexus detects such entries and reports them in the step detail, but never rewrites the user's PATH automatically (too destructive when wrong) |
| dsh-TUI runs fail with `TASK_FAILED: DSH exited unsuccessfully (1)` | Usually a profile that was never bootstrapped, or an engine pushed past the gate by `update` (see above) | Run `dsh-tui doctor` and check all four lines are green; if `profile` is missing, run the connect flow again |
| After uninstall, `dsh-tui` still resolves / an npm directory remains on PATH | That directory also hosts Claude/Codex, so Nexus deliberately keeps it rather than breaking them | Expected. If no other CLI depends on it, remove it by hand in System Properties → Environment Variables. dsh-TUI's packages, shims and profile artifacts are already gone |
| After uninstall, session history disappeared | Uninstall never deletes `~/.dsh-tui/`; loss would come from the client's own cleanup | That directory is preserved by design; Nexus only removes the fields it wrote in `model.json` |
| Docker CLI hangs but the page works | Docker Desktop container lifecycle API is blocked (read APIs work) | Restart Docker Desktop; this app uses the Engine API and is unaffected by CLI blocking |
| Port in use | 8789 / 8899 are occupied | Change `apiPort` / `gatewayPort` in `settings.json` and restart |
| Update check fails with `ENOENT ... package.json` (e.g. `D:\softwares\package.json`) | Older builds read the manifest by a relative path that resolves to the install directory's parent in packaged mode; plain Node also cannot read files inside app.asar | Upgrade to a build with this fix. The main process now passes the version via `ANM_VERSION`, and lookup no longer throws |
| Update check reports "cannot reach GitHub" or times out | The server cannot reach `api.github.com` (corporate network / proxy not configured); the check times out after 8 seconds | Give the app process a working network route and retry; the check is read-only and needs no GitHub token |
| Update check shows a release older than the installed version | No Release published yet: the release script tags first and uploads the Release/exes last | Expected behavior; trust the GitHub Releases page. A higher local version means this build has not been published |

---

## 5. Changes and Rollback

- **Model / Key changes**: operate on the "Providers" page to hot-update without a restart; rollback = restore the old Key.
- **Managed-rule changes**: changing keywords on the Settings page triggers an immediate re-sync; rollback = restore the old keywords.
- **Code version rollback**: this project has no database schema migration dependency; rollback only requires switching back to the old version directory and restarting; `anm.db` is forward-compatible (new tables use `CREATE TABLE IF NOT EXISTS`).
- **Config injection rollback**: "Remove Config" on the container details page deletes the marked block; Codex automatically restores the `config.toml.bak.anm` backup.
- **Gateway restart**: `POST /api/gateway/restart` (button on the "Gateway" page), does not affect running containers.

---

## 6. Security and Compliance Notes

1. The gateway binds to `0.0.0.0` so containers can reach it; do not additionally open it to the public internet in the host firewall. If cross-machine access is required, use an internal network + reverse proxy + IP allowlist instead.
2. Real API Keys are stored only as encrypted ciphertext; no API ever echoes the plaintext, and it never appears in screenshots / logs.
3. A virtual Key identifies a container; leaking it means someone else can run up usage on that container. It is recommended to unmanage the container when it is destroyed.
4. Usage costs are **estimates** (based on a custom pricing table); settlement is based on each upstream provider's bill.
5. This tool writes user-level config files inside containers (`~/.bashrc`, `~/.profile`, `~/.codex/config.toml`), all with recognizable markers, meeting the "auditable and reversible" requirement.
