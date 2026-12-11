/**
 * Windows local CLI lifecycle.
 *
 * Parallel implementation of the container version (service.ts), sharing catalog's pure config-generation functions and upstream selection logic,
 * but all commands run via PowerShell (see nodes/local-windows.ts).
 *
 * Environment variables are not written to the system/user-level Environment (needs terminal restart and pollutes the user machine);
 * Claude / Codex / Kimi all write to their own config files, with Claude using settings.json's env field.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ProbeResult } from './catalog.ts';
import { DSH_RUNTIME_PIN, fileConfigOf, getTool, mergeClaudeSettings, parseProbe, versionAtLeast } from './catalog.ts';
import { findModelOwner, overrideOf, providerDefaultModel } from './model-choice.ts';
import { CLI_TOOLS } from './catalog.ts';
import { logActivity, emit } from '../core/events.ts';
import { loadSettings } from '../core/config.ts';
import { providersStore } from '../config/store.ts';
import { findPreset, findPresetModel } from '../config/presets.ts';
import { probeProtocol } from '../core/upstream-probe.ts';
import {
  isLocalWindows,
  localGatewayBase,
  powershell,
  LOCAL_WINDOWS_KEY,
} from '../nodes/local-windows.ts';
import {
  NPM_OFFICIAL_REGISTRY,
  buildNpmAttempts,
  buildRegistryProbeScriptWindows,
  npmCleanupPowerShell,
  npmPackumentUrl,
  parseRegistryProbeOutput,
  pickNpmSource,
  wrapWithTempUserconfigPowerShell,
  type NpmAttempt,
  type RegistrySample,
} from './npm-source.ts';
import { containersRepo, virtualKeyFor } from '../store/containers.repo.ts';
import {
  baseUrlVariants,
  isResponsesEntry,
  isWorkbuddyManagedEntry,
  maskWorkbuddyKeys,
  parseWorkbuddyModels,
  serializeWorkbuddyModels,
  splitWorkbuddyEndpoint,
  workbuddyGatewayUrl,
} from './workbuddy.ts';
import type { WorkbuddyModel, WorkbuddyProtocol } from './workbuddy.ts';
import {
  clearProjectBackup,
  discoverProjectConfigs,
  readProjectBackup,
  saveProjectBackup,
} from './workbuddy-projects.ts';
import type { WorkbuddyProjectFile } from './workbuddy-projects.ts';
import {
  DSH_CRED_REL,
  DSH_FALLBACK_MODEL,
  DSH_HOME_LABEL,
  DSH_MARKERS,
  DSH_MODEL_REL_HOME,
  DSH_NPM_PACKAGES,
  DSH_PATCH_REL,
  DSH_PROFILE_ARTIFACTS,
  DSH_PROFILE_DIR,
  DSH_SHIMS,
  dshRouteSnippet,
  isDshManaged,
  mergeDshCredential,
  mergeDshModelPin,
  mergeDshProvider,
  removeDshCredential,
  removeDshModelPin,
  removeDshProvider,
} from './dshtui.ts';
import type { AnmContainer, CliStatus, EndpointProtocol, ModelProvider, ProviderEndpoint } from '../domain/types.ts';

/** WorkBuddy stores its custom models here; the file is watched by the client, so a rewrite takes effect immediately */
const WORKBUDDY_CONFIG = '.workbuddy/models.json';

/* ------------------------------------------------------------------ *
 * dsh-TUI: the route lives in the profile patch layer, the key in the credential store, the pick in model.json.
 * `$DSH_HOME` relocates the first two (default ~/.dsh); model.json stays under the user profile.
 * ------------------------------------------------------------------ */

const DSH_HOME_PS = '$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }';

type DshFile = 'patch' | 'cred' | 'model';

function dshPathOf(which: DshFile): string {
  if (which === 'patch') return `(Join-Path $dshHome 'profiles\\dsh-tui\\cordis.patch.yml')`;
  if (which === 'cred') return `(Join-Path $dshHome '.credentials.yaml')`;
  return `(Join-Path $env:USERPROFILE '.dsh-tui\\model.json')`;
}

/** Read one of the three files as text; base64 keeps Chinese content intact across the PowerShell boundary */
async function readDshLocal(which: DshFile): Promise<string | null> {
  const script = [
    '$ProgressPreference = "SilentlyContinue"',
    DSH_HOME_PS,
    `$p = ${dshPathOf(which)}`,
    'if (Test-Path $p) { [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)) }',
  ].join('\n');
  const r = await powershell(script, 15000);
  const token = r.output
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && /^[A-Za-z0-9+/=]+$/.test(s))
    .sort((a, b) => b.length - a.length)[0];
  if (!token) return null;
  const text = Buffer.from(token, 'base64').toString('utf8');
  return text.trim() ? text : null;
}

/**
 * Write one of the three files, backing up the user's own original first.
 *
 * A file that already carries our marker is not the original: it is either what we wrote last time or a leftover
 * backup of our own writing, so backing it up would restore the gateway config later instead of the user's content.
 */
async function writeDshLocal(which: DshFile, content: string, markerRe: string): Promise<void> {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    DSH_HOME_PS,
    `$p = ${dshPathOf(which)}`,
    '$dir = Split-Path $p -Parent',
    'if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    'if (Test-Path $p) {',
    '  $old = Get-Content $p -Raw -Encoding UTF8',
    `  if ($old -notmatch '${markerRe}' -and -not (Test-Path "$p.bak.anm")) { Copy-Item $p "$p.bak.anm" -Force }`,
    '  if (Test-Path "$p.bak.anm") {',
    '    $bak = Get-Content "$p.bak.anm" -Raw -Encoding UTF8',
    `    if ($bak -match '${markerRe}') { Remove-Item "$p.bak.anm" -Force }`,
    '  }',
    '}',
    `[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${b64}'))`,
    'if ((Get-Item $p).Length -eq 0) { throw "写入为空" }',
    'Write-Output "ANM_DSH_WRITE_OK"',
  ].join('\n');
  const r = await powershell(script, 30000);
  if (!r.output.includes('ANM_DSH_WRITE_OK')) throw new Error(`写入 dsh-TUI 配置失败：${r.output.slice(-300)}`);
}

/**
 * Put a file back: `next` is what our removal left behind. Null means the file only existed because of us, so the
 * backup is restored (or the file deleted); anything else preserves edits the user made after we took over.
 */
async function restoreDshLocal(which: DshFile, next: string | null): Promise<void> {
  const b64 = next === null ? '' : Buffer.from(next, 'utf8').toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    DSH_HOME_PS,
    `$p = ${dshPathOf(which)}`,
    'if (-not (Test-Path $p)) { Write-Output "ANM_DSH_ABSENT"; exit 0 }',
    next === null
      ? 'if (Test-Path "$p.bak.anm") { Move-Item "$p.bak.anm" $p -Force } else { Remove-Item $p -Force }'
      : `[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${b64}')); Remove-Item "$p.bak.anm" -Force -ErrorAction SilentlyContinue`,
    'Write-Output "ANM_DSH_RESTORE_OK"',
  ].join('\n');
  await powershell(script, 30000);
}

/**
 * Finalize a dsh-TUI install: make the engine resolvable and bootstrap the profile.
 *
 * Two things a plain `npm i -g` does not do, both observed on a real Windows box:
 *
 *  1. dsh-TUI resolves its `dsh` engine from PATH (cli/adapters/dsh/locate.mjs walks env.PATH). When Nexus
 *     installs under Node 24 while the user's shell PATH carries a different Node prefix, `dsh.cmd` lands in a
 *     directory the TUI never looks at, and every run ends in `TASK_FAILED`.
 *  2. The global package is only a launcher; the runnable TUI lives in `$DSH_HOME/profiles/dsh-tui` and is
 *     bootstrapped by the first `dsh-tui` run. Without that step `doctor` reports "profile: 未安装".
 *
 * So: prepend the npm global prefix to PATH for the lifetime of this step, make sure pnpm exists, put the engine
 * back on a version the adapter accepts, then run `update` with the engine alignment disabled.
 */
async function finalizeDshInstall(): Promise<{ engineOk: boolean; profileOk: boolean; detail: string }> {
  const script = [
    '$ProgressPreference = "SilentlyContinue"',
    DSH_HOME_PS,
    '$prefix = ""',
    'try { $g = (npm.cmd prefix -g 2>$null | Select-Object -First 1); if ($g) { $prefix = "$g".Trim() } } catch {}',
    'if ($prefix) { $env:PATH = "$prefix;$prefix\\bin;$env:PATH" }',
    // The process-only PATH above is not enough: the user's own shell never sees it, so `dsh-tui` typed into
    // PowerShell still reports CommandNotFoundException (observed). Register both the npm prefix and its bin
    // in the *user* PATH — appending, never rewriting, so nothing already there is lost.
    '$pathDirs = @()',
    'if ($prefix) { $pathDirs += $prefix; $pathDirs += (Join-Path $prefix "bin") }',
    'if ($env:APPDATA) { $pathDirs += (Join-Path $env:APPDATA "npm") }',
    '$cur = [Environment]::GetEnvironmentVariable("Path", "User")',
    '$curParts = @($cur -split ";" | Where-Object { $_ -and $_.Trim() })',
    '$added = @()',
    'foreach ($d in ($pathDirs | Where-Object { $_ } | Select-Object -Unique)) {',
    '  if (-not (Test-Path $d)) { continue }',
    '  if ($curParts -notcontains $d) { $curParts += $d; $added += $d }',
    '}',
    'if ($added.Count -gt 0) { [Environment]::SetEnvironmentVariable("Path", ($curParts -join ";"), "User") }',
    'Write-Output ("ANM_DSH_PATH_ADDED=" + ($added -join ";"))',
    // Report (do not touch) entries that look corrupted: an existing entry with a semicolon-less join such as
    // `…\Roaming\npmc:\Users\…` means two paths were glued together, which silently drops both from PATH.
    // Rewriting a user PATH automatically is too destructive; the UI shows this and the user decides.
    // Look for a drive letter glued directly onto ordinary path text (`…\npmc:\Users\…`). A path that
    // legitimately starts with a drive letter is excluded by requiring a backslash right before it.
    '$broken = @($curParts | Where-Object { $_ -match "\\\\[A-Za-z]:\\\\" })',
    'if ($broken.Count -gt 0) { Write-Output ("ANM_DSH_PATH_BROKEN=" + ($broken -join " ; ")) }',
    // Never call bare `npm` here: PowerShell resolves it to npm.ps1 first, which a restrictive
    // ExecutionPolicy blocks — the install would silently no-op and the version check would lie
    '$npmCmd = "npm.cmd"',
    'if (-not (Get-Command $npmCmd -ErrorAction SilentlyContinue)) { $npmCmd = "npm" }',
    // pnpm gates the profile bootstrap; install it here rather than failing the whole install step
    '$pnpmOk = [bool](Get-Command pnpm -ErrorAction SilentlyContinue)',
    'if (-not $pnpmOk) {',
    '  try { $o = & $npmCmd install -g pnpm --no-audit --no-fund 2>&1 | Out-String; $pnpmOk = [bool](Get-Command pnpm -ErrorAction SilentlyContinue) } catch { $pnpmOk = $false }',
    '}',
    'Write-Output ("ANM_DSH_PNPM=" + $pnpmOk)',
    // Keep the engine where the adapter can run it. `dsh-tui update` aligns the engine to the newest version
    // its peerDependencies allow (0.2.2-rc.5), while its own adapter gate stops at 0.2.1-rc.5 — so the update
    // itself breaks the next run with ADAPTER_UNAVAILABLE (reproduced end to end). With this set, update only
    // materializes the profile and leaves the engine alone.
    '$env:DSH_TUI_UPDATE_ENGINE = "0"',
    // The engine bin the TUI searches for, plus the package.json that carries its version. Tracked as a
    // {bin, manifest} pair so the version is read from the installation the bin actually belongs to,
    // not from whichever prefix happens to be first.
    '$pairs = @()',
    'foreach ($d in @($prefix, (Join-Path $env:APPDATA "npm"))) {',
    '  if (-not $d) { continue }',
    '  $js = Join-Path $d "node_modules\\@deepseek-ai\\dsh\\lib\\bin.js"',
    '  if (Test-Path $js) { $pairs += [pscustomobject]@{ Bin = (Join-Path $d "dsh.cmd"); Man = (Join-Path $d "node_modules\\@deepseek-ai\\dsh\\package.json") } }',
    '}',
    '$engine = ""',
    'if ($pairs.Count -gt 0) { $engine = $pairs[0].Bin }',
    'Write-Output ("ANM_DSH_ENGINE=" + $engine)',
    // A previous `update` may already have pushed the engine past the gate; compare and put the accepted one back
    '$engineVer = ""',
    'if ($pairs.Count -gt 0) { try { $engineVer = (Get-Content $pairs[0].Man -Raw | ConvertFrom-Json).version } catch {} }',
    `if ($pairs.Count -gt 0 -and $engineVer -ne "${DSH_RUNTIME_PIN}") {`,
    `  try { & $npmCmd install -g "@deepseek-ai/dsh@${DSH_RUNTIME_PIN}" --no-audit --no-fund 2>&1 | Out-Null } catch {}`,
    '  try { $engineVer = (Get-Content $pairs[0].Man -Raw | ConvertFrom-Json).version } catch {}',
    '}',
    'Write-Output ("ANM_DSH_ENGINE_FINAL=" + $engineVer)',
    // Bootstrap the profile: `update` aligns TUI and launcher (engine deliberately excluded above)
    '$bin = Get-Command dsh-tui -ErrorAction SilentlyContinue',
    'if (-not $bin) { foreach ($d in @($prefix, (Join-Path $env:APPDATA "npm"))) { $c = Join-Path $d "dsh-tui.cmd"; if ($d -and (Test-Path $c)) { $bin = Get-Item $c; break } } }',
    'if ($bin) {',
    '  $out = & $bin.Source update 2>&1 | Out-String',
    '  Write-Output ("ANM_DSH_UPDATE_RC=" + $LASTEXITCODE)',
    '  Write-Output ("ANM_DSH_UPDATE_TAIL=" + (($out -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 3) -join " | "))',
    '} else { Write-Output "ANM_DSH_UPDATE_RC=127" }',
    'Write-Output ("ANM_DSH_PROFILE=" + (Test-Path (Join-Path $dshHome "profiles\\dsh-tui\\node_modules")))',
  ].join('\n');
  const r = await powershell(script, 600000);
  const engine = /ANM_DSH_ENGINE=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
  const rc = /ANM_DSH_UPDATE_RC=(-?\d+)/.exec(r.output)?.[1] ?? '';
  const tail = /ANM_DSH_UPDATE_TAIL=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
  // The engine version is checked against DSH_RUNTIME_PIN, and a drifted install is put back on it above.
  // `update` itself is told to leave the engine alone (`DSH_TUI_UPDATE_ENGINE=0`) for the same reason.
  const engineVer = /ANM_DSH_ENGINE_FINAL=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
  const pathAdded = /ANM_DSH_PATH_ADDED=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
  const pathBroken = /ANM_DSH_PATH_BROKEN=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
  const profileOk = /ANM_DSH_PROFILE=True/i.test(r.output);
  const pnpmOk = /ANM_DSH_PNPM=True/i.test(r.output);
  // The adapter only accepts a fixed list of engine versions; anything else fails at the first run
  const engineOk = !!engine && engineVer === DSH_RUNTIME_PIN;
  const parts: string[] = [];
  parts.push(engineOk ? `引擎 ${engineVer}` : engine ? `引擎 ${engineVer || '未知'}（应为 ${DSH_RUNTIME_PIN}）` : '引擎未找到');
  if (!pnpmOk) parts.push('pnpm 未就绪（profile 自举会失败）');
  parts.push(profileOk ? 'profile 已就绪' : rc === '0' ? 'profile 自举后仍缺失' : `profile 自举失败（update 退出码 ${rc || '?'}）`);
  if (tail && !profileOk) parts.push(tail);
  if (pathAdded) parts.push(`已加入用户 PATH（${pathAdded}），重开终端后可直接运行 dsh-tui`);
  if (pathBroken) parts.push(`用户 PATH 里有粘连条目（疑似丢分号：${pathBroken}），请在「系统属性 → 环境变量」里手工修正`);
  return { engineOk, profileOk: profileOk && pnpmOk && engineOk, detail: parts.join(' · ') };
}

/**
 * Build the PowerShell script that removes dsh-TUI's install artifacts, not just its config.
 *
 * Safety rules, learned from a real Windows box:
 *  - `~/.dsh-tui` is left alone: session history / usage / settings live there. removeConfig already
 *    stripped only the model fields we wrote.
 *  - The profile directory keeps the user's cordis.patch.yml; only bootstrap artifacts are removed.
 *  - npm global shims are removed by npm itself, but a broken/partial install can leave orphans, so the
 *    known shim names are deleted explicitly.
 *  - PATH entries we added are removed only when no Claude / Codex / Kimi shim remains in that directory.
 */
export function dshUninstallScript(): string {
  // PowerShell array literals must be @(...); JSON.stringify produces [...], which parses as an index expression
  const psArray = (xs: readonly string[]): string => `@(${xs.map((x) => JSON.stringify(x)).join(',')})`;
  const artifacts = psArray(DSH_PROFILE_ARTIFACTS);
  const shims = psArray(DSH_SHIMS);
  const pkgs = DSH_NPM_PACKAGES.join(' ');
  const npmCmd = 'npm.cmd';
  return [
    '$ProgressPreference = "SilentlyContinue"',
    DSH_HOME_PS,
    // 1. npm packages first — this removes their own shims and package directories
    `$npmCmd = "${npmCmd}"`,
    'if (-not (Get-Command $npmCmd -ErrorAction SilentlyContinue)) { $npmCmd = "npm" }',
    `try { & $npmCmd uninstall -g ${pkgs} --no-audit --no-fund 2>&1 | Out-Null } catch {}`,
    // 2. npm global prefix (and its default Windows location) — drop orphan shims / broken package dirs
    '$dirs = @()',
    `try { $g = (& $npmCmd prefix -g 2>$null | Select-Object -First 1); if ($g) { $dirs += "$g".Trim() } } catch {}`,
    'if ($env:APPDATA) { $dirs += (Join-Path $env:APPDATA "npm") }',
    '$dirs = @($dirs | Where-Object { $_ } | Select-Object -Unique)',
    '$removed = @()',
    `foreach ($d in $dirs) {`,
    `  foreach ($s in ${shims}) {`,
    '    $shim = Join-Path $d $s',
    '    if (Test-Path $shim) { Remove-Item -LiteralPath $shim -Force -ErrorAction SilentlyContinue; $removed += $shim }',
    '  }',
    '}',
    // 3. profile bootstrap artifacts, preserving the user's cordis patch
    `$profile = Join-Path $dshHome "${DSH_PROFILE_DIR}"`,
    `foreach ($a in ${artifacts}) {`,
    '  $p = Join-Path $profile $a',
    '  if (Test-Path $p) { Remove-Item -LiteralPath $p -Force -Recurse -ErrorAction SilentlyContinue; $removed += $p }',
    '}',
    'Write-Output ("ANM_DSH_REMOVED=" + ($removed -join " ; "))',
    // 4. PATH cleanup: only entries we added AND that no other CLI still needs
    '$cur = [Environment]::GetEnvironmentVariable("Path", "User")',
    '$parts = @($cur -split ";" | Where-Object { $_ -and $_.Trim() })',
    '$candidates = @($dirs)',
    'foreach ($d in $dirs) { $candidates += (Join-Path $d "bin") }',
    '$candidates = @($candidates | Where-Object { $_ } | Select-Object -Unique)',
    '$kept = @()',
    '$dropped = @()',
    'foreach ($p in $parts) {',
    '  $hit = $false',
    '  foreach ($c in $candidates) { if ($p -eq $c) { $hit = $true; break } }',
    '  if (-not $hit) { $kept += $p; continue }',
    // A shared npm dir still hosting Claude / Codex / Kimi must stay on PATH
    '  $busy = $false',
    '  foreach ($cli in @("claude","codex","kimi")) {',
    '    foreach ($ext in @("","\.cmd","\.ps1","\.exe")) {',
    '      if (Test-Path (Join-Path $p ($cli + $ext))) { $busy = $true; break }',
    '    }',
    '    if ($busy) { break }',
    '  }',
    '  if ($busy) { $kept += $p } else { $dropped += $p }',
    '}',
    'if ($dropped.Count -gt 0) { [Environment]::SetEnvironmentVariable("Path", ($kept -join ";"), "User") }',
    'Write-Output ("ANM_DSH_PATH_DROPPED=" + ($dropped -join " ; "))',
    'Write-Output "ANM_DSH_UNINSTALL_OK"',
  ].join('\n');
}

/** PowerShell probe script: outputs the same ANM|/ANMV|/ANMO| format as the container version's PROBE_SCRIPT */
export const WINDOWS_PROBE_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue"',
  'function Loc($n) { $c = Get-Command $n -ErrorAction SilentlyContinue; if ($c) { $c.Source } else { "" } }',
  'foreach ($b in @("claude","codex","kimi","dsh-tui","dst","node","npm","python","python3","pip","pip3","uv","curl")) {',
  '  Write-Output ("ANM|" + $b + "|" + (Loc $b))',
  '}',
  // WorkBuddy has no PATH entry of its own; what we manage is its custom model config, so that file is the probe result
  '$wb = Join-Path $env:USERPROFILE ".workbuddy\\models.json"',
  'if (Test-Path $wb) { Write-Output ("ANM|workbuddy|" + $wb) }',
  // Recognize single-binary tools installed in their own directory even when PATH has not been refreshed
  '$homeBins = @("$env:USERPROFILE\\.claude\\local\\claude.exe", "$env:LOCALAPPDATA\\Programs\\claude\\claude.exe", "$env:USERPROFILE\\.kimi-code\\bin\\kimi.exe", "$env:USERPROFILE\\.kimi-code\\bin\\kimi.cmd")',
  'foreach ($p in $homeBins) { if (Test-Path $p) { $n = [IO.Path]::GetFileNameWithoutExtension($p); Write-Output ("ANM|" + $n + "|" + $p) } }',
  // npm global shims: `%APPDATA%\npm` is npm's default prefix on Windows but is frequently absent from PATH
  // (observed: a fresh `npm i -g` succeeds while Get-Command still finds nothing, so the card reports
  // "not installed" right after a successful install). Ask npm for the real prefix and look the CLI names
  // up there directly — `npm prefix -g` covers custom prefixes, the two static dirs cover a missing npm.
  '$npmDirs = @()',
  'try { $g = (npm prefix -g 2>$null | Select-Object -First 1); if ($g) { $npmDirs += "$g".Trim() } } catch {}',
  '$npmDirs += (Join-Path $env:APPDATA "npm")',
  '$npmDirs += (Join-Path $env:ProgramFiles "nodejs")',
  'foreach ($d in ($npmDirs | Where-Object { $_ } | Select-Object -Unique)) {',
  '  if (-not (Test-Path $d)) { continue }',
  '  foreach ($n in @("claude","codex","kimi","dsh-tui","dst","dsh")) {',
  '    foreach ($ext in @(".cmd",".exe")) {',
  '      $p = Join-Path $d ($n + $ext)',
  '      if (Test-Path $p) { Write-Output ("ANM|" + $n + "|" + $p) }',
  '    }',
  '  }',
  '}',
  'Write-Output ("ANMV|node|" + (node -v 2>$null))',
  'Write-Output ("ANMV|npm|" + (npm -v 2>$null))',
  'try { Write-Output ("ANMV|python3|" + (python -V 2>&1 | Out-String).Trim()) } catch {}',
  'Write-Output ("ANMO|os|windows")',
  'Write-Output ("ANMO|arch|" + $env:PROCESSOR_ARCHITECTURE)',
  'Write-Output ("ANMO|pkg|winget")',
  'Write-Output ("ANMO|uid|" + $env:USERNAME)',
  'Write-Output ("ANMO|libc|msvc")',
].join('\n');

interface UpstreamChoice {
  model: string;
  provider: string;
  native: boolean;
  note?: string;
}

function upstreamCandidates(
  need: EndpointProtocol,
  targetModel?: string | null,
): { p: ModelProvider; model: string; native: boolean }[] {
  const withKey = providersStore
    .list()
    .filter((p) => p.enabled && p.hasKey && !p.simulated && providersStore.supports(p, need));
  if (targetModel) {
    const owner = findModelOwner(targetModel, need);
    if (owner && owner.hasKey && !owner.simulated) {
      return [{ p: owner, model: targetModel, native: owner.presetKey === 'anthropic' }];
    }
  }
  const out: { p: ModelProvider; model: string; native: boolean }[] = [];
  for (const p of withKey) {
    const model = providerDefaultModel(p);
    if (model) out.push({ p, model, native: p.presetKey === 'anthropic' });
  }
  return out;
}

async function pickLiveUpstream(need: EndpointProtocol, targetModel?: string | null): Promise<UpstreamChoice | null> {
  const cands = upstreamCandidates(need, targetModel);
  if (!cands.length) return null;
  const probes = await Promise.all(
    cands.map(async (c) => {
      const key = providersStore.realKey(c.p.id) ?? '';
      if (!key) return { ...c, ok: false, message: '读不到真实 Key' };
      const r = await probeProtocol(c.p, key, need, c.model);
      return { ...c, ok: r.ok, message: r.message };
    }),
  );
  const chosen = probes.find((x) => x.ok) ?? probes[0];
  const dead = probes.filter((x) => !x.ok);
  const brief = (x: (typeof probes)[number]): string =>
    `${x.p.name}：${x.message.replace(/\s+/g, ' ').slice(0, 80)}`;
  return {
    model: chosen.model,
    provider: chosen.p.name,
    native: chosen.native,
    note: chosen.ok
      ? dead.length
        ? `已跳过不可用的上游（${dead.map(brief).join('；')}）`
        : undefined
      : `上游自检未通过（${dead.map(brief).join('；')}），配置仍已写入，修好 Key 后点「重新配置」即可`,
  };
}

/**
 * Safely embed any string into a PowerShell script: UTF-8 base64 + FromBase64String.
 * Concatenating string literals directly gets broken by $, backticks and Chinese quotes (tested: MissingEndParenthesisInMethodCall).
 */
function psLiteral(value: string): string {
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}'))`;
}

/**
 * Read a local config file (path uses ~ relative to the user directory).
 *
 * Contents come back base64-encoded: JSON/TOML files may contain Chinese, and PowerShell's console encoding would
 * otherwise mangle them. Base64 also keeps stray progress records from being confused with the payload.
 */
async function readConfig(rel: string): Promise<string | null> {
  const win = rel.replace(/^~\/?/, '').replace(/\//g, '\\');
  const script = [
    `$p = Join-Path -Path $env:USERPROFILE -ChildPath (${psLiteral(win)})`,
    'if (Test-Path $p) { [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)) }',
  ].join('\n');
  const r = await powershell(script, 15000);
  const token = r.output
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && /^[A-Za-z0-9+/=]+$/.test(s))
    .sort((a, b) => b.length - a.length)[0];
  if (!token) return null;
  const text = Buffer.from(token, 'base64').toString('utf8');
  return text.trim() ? text : null;
}

async function readToolConfig(toolId: string): Promise<string | null> {
  if (toolId === 'claude') {
    const raw = await readConfig('.claude/settings.json');
    return raw?.includes('ANTHROPIC_BASE_URL') ? raw : null;
  }
  if (toolId === 'codex') return readConfig('.codex/config.toml');
  if (toolId === 'kimi') return readConfig('.kimi-code/config.toml');
  // Real Keys in models.json must never reach the browser (the admin UI is loopback-only, but plaintext is still plaintext)
  if (toolId === 'workbuddy') return maskWorkbuddyKeys(await readConfig(WORKBUDDY_CONFIG));
  // dsh-TUI's effective config is the provider route spliced into the user's profile patch layer
  if (toolId === 'dsh-tui') return readDshLocal('patch');
  return null;
}

/**
 * Write a file (UTF-8 without BOM) and back up the user's original file when needed.
 * markers is an array of regex fragments; any match counts as "written by us"; both old and new brand markers are recognized,
 * so config.toml written before and after an upgrade can both be correctly identified.
 */
async function writeConfig(rel: string, content: string, markers: string[]): Promise<void> {
  const win = rel.replace(/^~\/?/, '').replace(/\//g, '\\');
  const markerRe = markers.join('|');
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$p = Join-Path -Path $env:USERPROFILE -ChildPath (${psLiteral(win)})`,
    '$dir = Split-Path $p -Parent',
    'if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    // Back up only the user's own original file; do not back up content we wrote, so "remove config" won't restore the gateway config
    'if (Test-Path $p) {',
    '  $old = Get-Content $p -Raw -Encoding UTF8',
    `  if ($old -notmatch "${markerRe}" -and -not (Test-Path "$p.bak.anm")) { Copy-Item $p "$p.bak.anm" -Force }`,
    '  if (Test-Path "$p.bak.anm") {',
    '    $bak = Get-Content "$p.bak.anm" -Raw -Encoding UTF8',
    `    if ($bak -match "${markerRe}") { Remove-Item "$p.bak.anm" -Force }`,
    '  }',
    '}',
    // Write raw bytes: the payload is UTF-8 base64, so Chinese model names / vendor labels survive the round trip
    `[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${Buffer.from(content, 'utf8').toString('base64')}'))`,
    'if (-not (Test-Path $p) -or (Get-Item $p).Length -eq 0) { throw "写入为空" }',
    'Write-Output "ANM_WRITE_OK"',
  ].join('\n');
  const r = await powershell(script, 30000);
  if (!r.output.includes('ANM_WRITE_OK')) throw new Error(`写入 ${rel} 失败：${r.output.slice(-400)}`);
}

/**
 * Import one WorkBuddy custom model as a Nexus provider.
 *
 * Credential policy: the gateway becomes the only holder of real Keys. If the matched card already has a Key we keep
 * it (it is the centralized copy and may have been rotated since), otherwise the Key from models.json is imported and
 * encrypted. Either way the entry's Key is removed from the local file afterwards.
 */
function importWorkbuddyProvider(
  split: { protocol: WorkbuddyProtocol; baseUrl: string },
  entry: WorkbuddyModel,
  realKey: string,
  modelId: string,
): { providerName: string; importedKey: boolean; created: boolean; note?: string } {
  const responses = isResponsesEntry(entry, split.protocol);
  let provider = providersStore.findByBaseUrl(baseUrlVariants(split.baseUrl));
  let created = false;
  let importedKey = false;
  let note: string | undefined;

  if (!provider) {
    const vendor = typeof entry.vendor === 'string' ? entry.vendor.trim() : '';
    let host = split.baseUrl;
    try {
      host = new URL(split.baseUrl).host;
    } catch {
      /* keep the raw base as the name */
    }
    const endpoints: ProviderEndpoint[] = [{ protocol: 'openai', baseUrl: split.baseUrl, label: 'OpenAI 兼容' }];
    if (responses) endpoints.push({ protocol: 'responses', baseUrl: split.baseUrl, label: 'Responses API' });
    provider = providersStore.create({
      name: vendor || host,
      kind: 'openai',
      baseUrl: split.baseUrl,
      apiKey: realKey,
      endpoints,
      defaultModel: modelId,
    });
    created = true;
    importedKey = true;
  } else {
    if (!provider.hasKey) {
      providersStore.update(provider.id, { apiKey: realKey });
      importedKey = true;
    } else {
      note = `「${provider.name}」已有 Key，保留网关侧 Key`;
    }
    // A responses-model entry proves the vendor speaks the Responses API, so expose that endpoint for routing
    if (responses && !provider.endpoints.some((e) => e.protocol === 'responses')) {
      providersStore.update(provider.id, {
        endpoints: [...provider.endpoints, { protocol: 'responses', baseUrl: split.baseUrl, label: 'Responses API' }],
      });
    }
  }

  // The model id is what WorkBuddy sends in the body, so the gateway needs an alias that resolves it back to the same card
  const fresh = providersStore.get(provider.id)!;
  if (!fresh.aliases.some((a) => a.alias === modelId)) {
    const preset = findPreset(fresh.presetKey);
    const known = findPresetModel(preset, modelId);
    providersStore.upsertAlias({
      providerId: fresh.id,
      alias: modelId,
      realModel: modelId,
      inputPrice: known?.input ?? 0,
      outputPrice: known?.output ?? 0,
      currency: preset?.currency ?? 'CNY',
    });
  }
  return { providerName: fresh.name, importedKey, created, note };
}

/**
 * One models.json to take over: the user-level file (driven through PowerShell, like the other CLIs) or a
 * project-level file (plain Node fs — absolute path, no shell escaping and no console code page to fight).
 */
interface ModelsFileTarget {
  /** Label used in probe results and activity logs */
  label: string;
  read(): Promise<string | null>;
  write(content: string): Promise<void>;
  /** Put the user's original file back; returns whether anything was restored */
  restore(): Promise<boolean>;
}

async function readProjectModelsFile(file: string): Promise<string | null> {
  try {
    const text = await fs.promises.readFile(file, 'utf8');
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

function userModelsTarget(): ModelsFileTarget {
  return {
    label: '用户级',
    read: () => readConfig(WORKBUDDY_CONFIG),
    write: (content) => writeConfig(WORKBUDDY_CONFIG, content, [LOCAL_WINDOWS_KEY]),
    restore: () => restoreConfigByScript(WORKBUDDY_CONFIG, LOCAL_WINDOWS_KEY),
  };
}

function projectModelsTarget(project: WorkbuddyProjectFile): ModelsFileTarget {
  const label = `项目 ${path.basename(project.root) || project.root}`;
  return {
    label,
    read: () => readProjectModelsFile(project.file),
    write: async (content) => {
      await fs.promises.mkdir(path.dirname(project.file), { recursive: true });
      const current = await readProjectModelsFile(project.file);
      if (current !== null && !current.includes(LOCAL_WINDOWS_KEY)) {
        // Keep the user's own content once; a later rewrite must not replace that backup with our own output
        if (!readProjectBackup(project.file)) saveProjectBackup(project.file, current);
      } else if (current !== null) {
        const stale = readProjectBackup(project.file);
        // A backup that already carries the virtual Key is our own leftover, not the user's original
        if (stale && stale.content.includes(LOCAL_WINDOWS_KEY)) clearProjectBackup(project.file);
      }
      await fs.promises.writeFile(project.file, content, 'utf8');
    },
    restore: async () => {
      const current = await readProjectModelsFile(project.file);
      if (current === null || !current.includes(LOCAL_WINDOWS_KEY)) {
        clearProjectBackup(project.file);
        return false;
      }
      const backup = readProjectBackup(project.file);
      if (backup) await fs.promises.writeFile(project.file, backup.content, 'utf8');
      else await fs.promises.rm(project.file, { force: true });
      clearProjectBackup(project.file);
      return true;
    },
  };
}

/**
 * Take over one models.json: every OpenAI-compatible entry is imported as a provider and rewritten to the gateway,
 * so the file only holds virtual Keys. Entries we cannot map are left untouched and reported, rather than silently
 * rewritten into a config that would fail at runtime.
 */
async function takeOverModelsFile(
  target: ModelsFileTarget,
  base: string,
  key: string,
): Promise<{ managed: string[]; imported: string[]; skipped: string[] }> {
  const file = parseWorkbuddyModels(await target.read());
  if (!file) throw new Error('文件不存在或不是合法 JSON');
  if (!file.models.length) throw new Error('里还没有自定义模型');

  const managed: string[] = [];
  const imported: string[] = [];
  const skipped: string[] = [];

  for (const entry of file.models) {
    const modelId = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!modelId) {
      skipped.push('缺少 id 的条目');
      continue;
    }
    if (isWorkbuddyManagedEntry(entry, base, key)) {
      managed.push(modelId);
      continue;
    }
    const split = splitWorkbuddyEndpoint(typeof entry.url === 'string' ? entry.url : '');
    if (!split) {
      skipped.push(`${modelId}：url 为空或不是 http(s) 地址`);
      continue;
    }
    if (split.protocol === 'anthropic') {
      skipped.push(`${modelId}：Anthropic Messages 端点暂未纳管，保留原配置`);
      continue;
    }
    const realKey = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
    if (!realKey) {
      skipped.push(`${modelId}：没有 apiKey，无法导入`);
      continue;
    }
    const outcome = importWorkbuddyProvider(split, entry, realKey, modelId);
    imported.push(
      `${modelId} → ${outcome.providerName}${outcome.created ? '（新建）' : outcome.importedKey ? '（导入 Key）' : '（复用已有 Key）'}${outcome.note ? `，${outcome.note}` : ''}`,
    );
    entry.url = workbuddyGatewayUrl(base);
    entry.apiKey = key;
    managed.push(modelId);
  }

  // Never write when nothing could be taken over: an empty rewrite would destroy the user's model list
  if (managed.length) await target.write(serializeWorkbuddyModels(file));
  return { managed, imported, skipped };
}

/** model files we can manage right now: the user-level one always, project-level ones when they exist on disk */
function workbuddyTargets(): ModelsFileTarget[] {
  return [userModelsTarget(), ...discoverProjectConfigs().map(projectModelsTarget)];
}

async function configureWorkbuddy(base: string, key: string): Promise<string> {
  const scopes: { label: string; ids: string[] }[] = [];
  const imported: string[] = [];
  const skipped: string[] = [];
  const failures: string[] = [];

  for (const target of workbuddyTargets()) {
    try {
      const outcome = await takeOverModelsFile(target, base, key);
      if (outcome.managed.length) scopes.push({ label: target.label, ids: outcome.managed });
      imported.push(...outcome.imported.map((line) => `${target.label} ${line}`));
      skipped.push(...outcome.skipped.map((line) => (target.label === '用户级' ? line : `${target.label} ${line}`)));
    } catch (e) {
      failures.push(`${target.label}：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const total = scopes.reduce((n, s) => n + s.ids.length, 0);
  if (!total) {
    throw new Error(
      `没有任何模型可以纳管：${failures.join('；') || '未发现 models.json'}。请先在 WorkBuddy 中添加自定义模型，再来接入。`,
    );
  }

  const parts = [`已纳管 ${total} 个自定义模型（${scopes.map((s) => `${s.label} ${s.ids.join('、')}`).join('；')}）`];
  if (imported.length) parts.push(`上游：${imported.join('；')}`);
  if (skipped.length) parts.push(`跳过 ${skipped.length} 个：${skipped.join('；')}`);
  if (failures.length) parts.push(`未处理：${failures.join('；')}`);
  parts.push('models.json 已改写为网关地址 + 虚拟 Key，WorkBuddy 会自动重载');
  return parts.join('；');
}

/**
 * Restore a config file we previously rewrote (PowerShell side, `~`-relative path).
 *
 * Recognize both old and new brand markers: config.toml written by old versions starts with "AI Node Manager" on the
 * first line; new versions use "Nexus". WorkBuddy's JSON has no comment syntax, so the virtual Key is the marker there.
 * Returns whether a rewrite of ours was actually found and undone.
 */
async function restoreConfigByScript(rel: string, markerRe: string): Promise<boolean> {
  const win = rel.replace(/^~\/?/, '').replace(/\//g, '\\');
  const script = [
    `$p = Join-Path -Path $env:USERPROFILE -ChildPath (${psLiteral(win)})`,
    'if (-not (Test-Path $p)) { Write-Output "ANM_CLEAN_OK"; exit 0 }',
    `if ((Get-Content $p -Raw -Encoding UTF8) -match "${markerRe}") {`,
    '  if (Test-Path "$p.bak.anm") { Move-Item "$p.bak.anm" $p -Force } else { Remove-Item $p -Force }',
    '  Write-Output "ANM_RESTORED"',
    '}',
    'Write-Output "ANM_CLEAN_OK"',
  ].join('\n');
  const r = await powershell(script, 30000);
  return r.output.includes('ANM_RESTORED');
}

export interface WorkbuddyProjectProbe {
  /** Project root (the directory WorkBuddy has open) */
  root: string;
  /** Data directory name inside the project: .workbuddy or .codebuddy */
  dirName: string;
  /** Absolute path of the project's models.json */
  file: string;
  /** Entries in the file */
  models: number;
  /** Entries already pointing at this gateway */
  managed: number;
  /** File content with real Keys masked, for display only */
  configRaw: string | null;
}

/** Project-level model files of the projects WorkBuddy has opened, for the node detail page */
async function probeWorkbuddyProjects(base: string, key: string): Promise<WorkbuddyProjectProbe[]> {
  const projects = discoverProjectConfigs();
  const out: WorkbuddyProjectProbe[] = [];
  for (const project of projects) {
    const raw = await readProjectModelsFile(project.file);
    const file = parseWorkbuddyModels(raw);
    out.push({
      root: project.root,
      dirName: project.dirName,
      file: project.file,
      models: file?.models.length ?? 0,
      managed: file ? file.models.filter((m) => isWorkbuddyManagedEntry(m, base, key)).length : 0,
      configRaw: maskWorkbuddyKeys(raw),
    });
  }
  return out;
}

export interface ProbeAllResult {
  tools: { tool: string; result: ProbeResult }[];
  primary: string | null;
  status: CliStatus;
  /** Present for WorkBuddy only: project-level model files found on this machine */
  workbuddyProjects?: WorkbuddyProjectProbe[];
}

export const windowsCliService = {
  isLocal(id: string): boolean {
    return isLocalWindows(id);
  },

  /**
   * Post-install step for clients that need more than "the npm package exists".
   * Only dsh-TUI qualifies today; other tools already resolve once npm writes their shim.
   */
  async finalizeInstall(toolId: string): Promise<{ ok: boolean; detail: string } | null> {
    if (toolId !== 'dsh-tui') return null;
    const r = await finalizeDshInstall();
    return { ok: r.engineOk && r.profileOk, detail: r.detail };
  },

  async probe(id: string): Promise<ProbeAllResult> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const c = containersRepo.get(id);
    if (!c) throw new Error('本机节点不存在');
    const base = localGatewayBase();

    const probeRes = await powershell(WINDOWS_PROBE_SCRIPT, 30000);
    const key = c.virtualKey ?? virtualKeyFor(id);
    const tools: ProbeAllResult['tools'] = [];
    let workbuddyProjects: WorkbuddyProjectProbe[] | undefined;
    for (const tool of CLI_TOOLS) {
      const configRaw = await readToolConfig(tool.id);
      const result = parseProbe(tool, probeRes.output, configRaw, base);
      if (tool.id === 'dsh-tui') {
        // The patch layer references a credential by name instead of inlining the key, so the generic
        // "base URL + nm_" test cannot apply; ask the spliced route instead
        result.configMatchesGateway = isDshManaged(configRaw, base);
        result.configRaw = result.configMatchesGateway ? dshRouteSnippet(configRaw) : null;
      }
      if (tool.id === 'workbuddy') {
        workbuddyProjects = await probeWorkbuddyProjects(base, key);
        // A project-level file counts as "WorkBuddy is configured here" even without a user-level one:
        // the client merges the project list over the user list (same-id entries win), so it is a real entry point
        if (workbuddyProjects.length && !result.installed) {
          result.installed = true;
          result.binPath = workbuddyProjects[0].file;
        }
        if (workbuddyProjects.some((p) => p.managed > 0)) result.configMatchesGateway = true;
      }
      tools.push({ tool: tool.id, result });
    }

    const installed = tools.filter((t) => t.result.installed);
    const configured = installed.filter((t) => t.result.configMatchesGateway);
    const primary =
      c.cliTool && installed.some((t) => t.tool === c.cliTool)
        ? c.cliTool
        : configured[0]?.tool ?? installed[0]?.tool ?? null;
    const primaryEntry = tools.find((t) => t.tool === primary);
    const status: CliStatus = !primaryEntry
      ? 'not_installed'
      : primaryEntry.result.configMatchesGateway
        ? 'ready'
        : 'installed';

    containersRepo.patch(id, {
      cliTool: primary,
      cliStatus: status,
      gatewayConfigured: configured.length > 0,
      lastProbeAt: new Date().toISOString(),
    });
    emit('container', { id, probe: true });
    return { tools, primary, status, workbuddyProjects };
  },

  async configure(id: string, toolId: string): Promise<{ configured: boolean; detail: string }> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const c = containersRepo.get(id);
    if (!c) throw new Error('本机节点不存在');
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);

    const key = c.virtualKey ?? virtualKeyFor(id);
    const base = localGatewayBase();
    // dsh-TUI: register a provider route, store the key it references, pin the `/model` pick — all in files the
    // client owns and hot reloads, so no environment variable (and no terminal restart) is involved
    if (toolId === 'dsh-tui') {
      const override = overrideOf(c.modelOverrides, toolId);
      const upstream = await pickLiveUpstream('openai', override);
      const model = override ?? upstream?.model ?? DSH_FALLBACK_MODEL;
      const merged = mergeDshProvider(await readDshLocal('patch'), base, [model]);
      await writeDshLocal('patch', merged.content, DSH_MARKERS.patch);
      await writeDshLocal('cred', mergeDshCredential(await readDshLocal('cred'), key), DSH_MARKERS.credentials);
      await writeDshLocal('model', mergeDshModelPin(await readDshLocal('model'), model), DSH_MARKERS.model);

      let detail =
        `${merged.action === 'created' ? '已新建' : '已更新'} ${DSH_HOME_LABEL}/${DSH_PATCH_REL} 的路由 nexus → 网关 /dsh/v1` +
        `，密钥写入 ${DSH_HOME_LABEL}/${DSH_CRED_REL}（~/${DSH_MODEL_REL_HOME} 已钉选 ${model}）`;
      detail += upstream
        ? `（模型 ${model} → 真实上游「${upstream.provider}」）`
        : '（还没有填真实 Key 的上游，请求暂时落模拟上游）';
      if (upstream?.note) detail += `；${upstream.note}`;
      detail += '；重启 dsh-tui 或在会话里 /model 选中 nexus 即生效';
      containersRepo.patch(id, { cliTool: toolId, gatewayConfigured: true, cliStatus: 'ready' });
      logActivity('success', 'cli', `Windows 本机：dsh-TUI 已接入网关`, id);
      emit('container', { id, configured: toolId });
      return { configured: true, detail };
    }
    // WorkBuddy: the model and upstream live in each models.json entry, so there is no single node-level model to pin
    if (toolId === 'workbuddy') {
      const detail = await configureWorkbuddy(base, key);
      containersRepo.patch(id, { cliTool: toolId, gatewayConfigured: true, cliStatus: 'ready' });
      logActivity('success', 'cli', `Windows 本机：${detail}`, id);
      emit('container', { id, configured: toolId });
      return { configured: true, detail };
    }
    const need: EndpointProtocol = toolId === 'claude' ? 'anthropic' : toolId === 'kimi' ? 'openai' : 'responses';
    const override = overrideOf(c.modelOverrides, toolId);
    const upstream = await pickLiveUpstream(need, override);
    const pinned = toolId === 'claude' && upstream?.native && !override ? null : (upstream?.model ?? null);

    let detail = '';
    if (toolId === 'claude') {
      const cur = await readConfig('.claude/settings.json');
      const json = mergeClaudeSettings(cur, base, key, pinned);
      await writeConfig('.claude/settings.json', json, ['ANTHROPIC_BASE_URL']);
      detail = '已写入 ~/.claude/settings.json（网关 env + 跳过首启引导）';
      if (override) detail += `（模型 ${override}：本机单独指定）`;
    } else {
      const content = fileConfigOf(toolId, base, key, pinned);
      if (!content) throw new Error(`${tool.name} 缺少配置模板`);
      const rel = tool.configPath ?? (toolId === 'kimi' ? '~/.kimi-code/config.toml' : '~/.codex/config.toml');
      await writeConfig(rel, content, ['AI Node Manager', 'Nexus']);
      detail = `已写入 ${rel}`;
      detail += upstream
        ? `（模型 ${upstream.model} → 真实上游「${upstream.provider}」）`
        : '（暂无真实 Key 上游，请求落模拟上游）';
    }
    if (upstream?.note) detail += `；${upstream.note}`;
    containersRepo.patch(id, { cliTool: toolId, gatewayConfigured: true, cliStatus: 'ready' });
    logActivity('success', 'cli', `Windows 本机：${tool.name} 已接入网关`, id);
    emit('container', { id, configured: toolId });
    return { configured: true, detail };
  },

  async removeConfig(id: string, toolId: string): Promise<void> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const tool = getTool(toolId);

    // dsh-TUI: splice our route out of the patch layer, drop the credential ref and the pinned model choice.
    // Each file keeps whatever the user added after we took over; the backup comes back only when the file would
    // otherwise be left empty (i.e. it only existed because of us).
    if (toolId === 'dsh-tui') {
      await restoreDshLocal('patch', removeDshProvider(await readDshLocal('patch')));
      await restoreDshLocal('cred', removeDshCredential(await readDshLocal('cred')));
      await restoreDshLocal('model', removeDshModelPin(await readDshLocal('model')));
      containersRepo.patch(id, { gatewayConfigured: false, cliStatus: 'installed' });
      logActivity('warn', 'cli', '已移除本机 dsh-TUI 的网关配置', id);
      emit('container', { id });
      return;
    }

    // WorkBuddy also owns project-level files: restore every one we rewrote, not just the user-level file
    if (toolId === 'workbuddy') {
      await restoreConfigByScript(WORKBUDDY_CONFIG, LOCAL_WINDOWS_KEY);
      let restored = 0;
      for (const project of discoverProjectConfigs()) {
        if (await projectModelsTarget(project).restore()) restored += 1;
      }
      containersRepo.patch(id, { gatewayConfigured: false, cliStatus: 'installed' });
      logActivity(
        'warn',
        'cli',
        `已移除本机 WorkBuddy 的网关配置${restored ? `（含 ${restored} 个项目级文件）` : ''}`,
        id,
      );
      emit('container', { id });
      return;
    }

    const rel = toolId === 'claude' ? '.claude/settings.json' : (tool?.configPath ?? '').replace(/^~\/?/, '');
    if (!rel) return;
    // Recognize both old and new brand markers: config.toml written by old versions starts with "AI Node Manager" on the first line; new versions use "Nexus"
    const markerRe = toolId === 'claude' ? 'ANTHROPIC_BASE_URL' : 'AI Node Manager|Nexus';
    await restoreConfigByScript(rel, markerRe);
    containersRepo.patch(id, { gatewayConfigured: false, cliStatus: 'installed' });
    logActivity('warn', 'cli', `已移除本机 ${toolId} 的网关配置`, id);
    emit('container', { id });
  },

  async uninstall(id: string, toolId: string): Promise<{ output: string }> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    if (tool.installable === false) {
      // WorkBuddy is uninstalled through its own uninstaller; only our config rewrite is ours to remove
      await this.removeConfig(id, toolId);
      logActivity('warn', 'cli', `${tool.name} 由自身安装包管理，已移除网关配置`, id);
      emit('container', { id });
      return { output: `已移除网关配置。${tool.name} 本身请通过系统「应用和功能」卸载。` };
    }
    await this.removeConfig(id, toolId);
    if (tool.install.manager === 'npm') {
      // dsh-TUI needs a full removal: packages + shims + profile bootstrap + PATH entries.
      // `removeConfig` (above) already stripped our route/key/model fields without touching user data.
      if (toolId === 'dsh-tui') {
        const r = await powershell(dshUninstallScript(), 180000);
        const removed = /ANM_DSH_REMOVED=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
        const dropped = /ANM_DSH_PATH_DROPPED=(.*)/.exec(r.output)?.[1]?.trim() ?? '';
        const ok = r.output.includes('ANM_DSH_UNINSTALL_OK');
        const parts = [
          '已卸载本机 dsh-TUI',
          removed ? `已删除 ${removed}` : '安装产物已清理',
          dropped
            ? `已从用户 PATH 移除：${dropped}（重开终端后生效）`
            : 'PATH 中的共享目录因仍有其它 CLI 使用而保留',
        ];
        if (!ok) parts.push(`（清理脚本未正常结束：${r.output.slice(-200)}）`);
        logActivity('warn', 'cli', `已卸载本机 ${tool.name}（含安装目录与 PATH 注册）`, id);
        emit('container', { id });
        return { output: parts.join('\n') };
      }
      const r = await powershell(`npm uninstall -g ${tool.install.pkg} 2>&1 | Select-Object -Last 20`, 180000);
      logActivity('warn', 'cli', `已卸载本机 ${tool.name}`, id);
      emit('container', { id });
      return { output: r.output };
    }
    // Single-binary installs live in their own directory, mixed with user sessions and config; do not auto-delete the directory
    const dir = toolId === 'kimi' ? '$env:USERPROFILE\\.kimi-code' : '$env:USERPROFILE\\.claude\\local';
    logActivity('warn', 'cli', `${tool.name} 为单二进制安装，已移除网关配置`, id);
    emit('container', { id });
    return { output: `已移除网关配置。如需彻底卸载，请手动删除 ${dir}` };
  },

  /**
   * Install a CLI. Step progression is driven by the caller (installCli); this only runs commands.
   * Official Windows routes:
   *   Claude / Codex → npm (Node installed by the caller if missing)
   *   Kimi          → irm https://code.kimi.com/kimi-code/install.ps1 | iex
   *
   * npm routes follow the same order as the container path (see npm-source.ts): official → mirror → mirror
   * pinned through a throwaway userconfig → official native script.
   */
  async installCommand(toolId: string, mirrorFirst = false): Promise<NpmAttempt[]> {
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    if (tool.installable === false) throw new Error(`${tool.name} 随自身安装包提供，Nexus 不支持一键安装`);
    const settings = loadSettings();
    const override = settings.installOverrides[toolId]?.trim();
    if (override) return [{ label: '自定义命令', cmd: override }];
    if (tool.install.manager === 'npm') {
      return buildNpmAttempts({
        // --no-audit / --no-fund: the audit report is an extra round trip and on a bad link it alone can hang for minutes
        baseCmd: `${tool.install.command} --no-audit --no-fund`,
        mirrorRegistry: tool.mirrorRegistry ?? null,
        mirrorFirst,
        fallbackCommand: tool.fallbackCommandWindows ?? null,
      });
    }
    // Official Kimi PowerShell install script (tested to support PowerShell 5.1+)
    return [{ label: '官方脚本', cmd: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex', script: true }];
  },

  /** Probe both registries with real package metadata (a CDN edge answering `/` proves nothing about tarballs) */
  async probeNpmSources(pkg: string, mirror: string): Promise<{
    official: RegistrySample;
    mirror: RegistrySample;
    pick: { mirrorFirst: boolean; reason: string };
  }> {
    const r = await powershell(
      buildRegistryProbeScriptWindows(npmPackumentUrl(NPM_OFFICIAL_REGISTRY, pkg), npmPackumentUrl(mirror, pkg)),
      45000,
    );
    const samples = parseRegistryProbeOutput(r.output);
    return { ...samples, pick: pickNpmSource(samples.official, samples.mirror) };
  },

  /** Remove a half-written global install left by an interrupted npm run (otherwise the retry hits ENOTEMPTY) */
  async cleanPartialInstall(pkg: string): Promise<{ exitCode: number; output: string }> {
    return powershell(npmCleanupPowerShell(pkg), 60000);
  },

  async runInstall(
    cmd: string,
    timeoutMs = 900000,
    opts: { pinRegistry?: string } = {},
  ): Promise<{ exitCode: number; output: string }> {
    // A pinned registry is the "npm config set registry <mirror>" recipe, scoped to this single command:
    // a throwaway userconfig carries the user's other npmrc settings plus our registry, so ~/.npmrc is never touched
    const body = opts.pinRegistry ? wrapWithTempUserconfigPowerShell(cmd, opts.pinRegistry) : cmd;
    return powershell(
      [
        '$ErrorActionPreference = "Continue"',
        '$global:LASTEXITCODE = 0',
        body,
        'exit $LASTEXITCODE',
      ].join('\n'),
      timeoutMs,
    );
  },

  async gatewayCheck(): Promise<{ ok: boolean; via: string; detail: string }> {
    // The local node and gateway are on the same machine, so Node can fetch the loopback address directly,
    // no PowerShell detour — in tests, Invoke-WebRequest under -EncodedCommand returns Content as byte[],
    // and converting it to a string throws an error, needlessly breaking the self-check itself.
    const base = localGatewayBase();
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
      const body = await res.text();
      return { ok: /"ok"\s*:\s*true/.test(body), via: 'Node fetch', detail: body.slice(0, 400) };
    } catch (e) {
      return { ok: false, via: 'Node fetch', detail: (e as Error).message };
    }
  },

  /** Post-install self-check: reuse catalog's probe output parser to avoid two sets of criteria */
  async verify(toolId: string): Promise<{ installed: boolean; binPath: string | null; version: string }> {
    const tool = getTool(toolId);
    if (!tool) return { installed: false, binPath: null, version: '' };
    const r = await powershell(WINDOWS_PROBE_SCRIPT, 30000);
    const parsed = parseProbe(tool, r.output, null, '');
    let version = '';
    const vr = await powershell(`${tool.bin} --version 2>&1 | Select-Object -First 1`, 60000);
    version = vr.output.trim().split('\n')[0] ?? '';
    return { installed: parsed.installed, binPath: parsed.binPath, version };
  },
};
