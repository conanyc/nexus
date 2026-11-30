/**
 * Windows local CLI lifecycle.
 *
 * Parallel implementation of the container version (service.ts), sharing catalog's pure config-generation functions and upstream selection logic,
 * but all commands run via PowerShell (see nodes/local-windows.ts).
 *
 * Environment variables are not written to the system/user-level Environment (needs terminal restart and pollutes the user machine);
 * Claude / Codex / Kimi all write to their own config files, with Claude using settings.json's env field.
 */
import type { ProbeResult } from './catalog.ts';
import { fileConfigOf, getTool, mergeClaudeSettings, parseProbe, versionAtLeast } from './catalog.ts';
import { findModelOwner, overrideOf, providerDefaultModel } from './model-choice.ts';
import { CLI_TOOLS } from './catalog.ts';
import { logActivity, emit } from '../core/events.ts';
import { loadSettings } from '../core/config.ts';
import { providersStore } from '../config/store.ts';
import { findPreset } from '../config/presets.ts';
import { probeProtocol } from '../core/upstream-probe.ts';
import {
  isLocalWindows,
  localGatewayBase,
  powershell,
} from '../nodes/local-windows.ts';
import { containersRepo, virtualKeyFor } from '../store/containers.repo.ts';
import type { AnmContainer, CliStatus, EndpointProtocol, ModelProvider } from '../domain/types.ts';

/** PowerShell probe script: outputs the same ANM|/ANMV|/ANMO| format as the container version's PROBE_SCRIPT */
export const WINDOWS_PROBE_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue"',
  'function Loc($n) { $c = Get-Command $n -ErrorAction SilentlyContinue; if ($c) { $c.Source } else { "" } }',
  'foreach ($b in @("claude","codex","kimi","node","npm","python","python3","pip","pip3","uv","curl")) {',
  '  Write-Output ("ANM|" + $b + "|" + (Loc $b))',
  '}',
  // Recognize single-binary tools installed in their own directory even when PATH has not been refreshed
  '$homeBins = @("$env:USERPROFILE\\.claude\\local\\claude.exe", "$env:LOCALAPPDATA\\Programs\\claude\\claude.exe", "$env:USERPROFILE\\AppData\\Roaming\\npm\\claude.cmd", "$env:USERPROFILE\\.kimi-code\\bin\\kimi.exe", "$env:USERPROFILE\\.kimi-code\\bin\\kimi.cmd")',
  'foreach ($p in $homeBins) { if (Test-Path $p) { $n = [IO.Path]::GetFileNameWithoutExtension($p); Write-Output ("ANM|" + $n + "|" + $p) } }',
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

/** Read a local config file (path uses ~ relative to the user directory) */
async function readConfig(rel: string): Promise<string | null> {
  const win = rel.replace(/^~\/?/, '').replace(/\//g, '\\');
  const script = [
    `$p = Join-Path -Path $env:USERPROFILE -ChildPath (${psLiteral(win)})`,
    'if (Test-Path $p) { Get-Content $p -Raw -Encoding UTF8 }',
  ].join('\n');
  const r = await powershell(script, 15000);
  return r.output.trim() || null;
}

async function readToolConfig(toolId: string): Promise<string | null> {
  if (toolId === 'claude') {
    const raw = await readConfig('.claude/settings.json');
    return raw?.includes('ANTHROPIC_BASE_URL') ? raw : null;
  }
  if (toolId === 'codex') return readConfig('.codex/config.toml');
  if (toolId === 'kimi') return readConfig('.kimi-code/config.toml');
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
    '$utf8 = New-Object System.Text.UTF8Encoding($false)',
    `[IO.File]::WriteAllText($p, ${psLiteral(content)}, $utf8)`,
    'if (-not (Test-Path $p) -or (Get-Item $p).Length -eq 0) { throw "写入为空" }',
    'Write-Output "ANM_WRITE_OK"',
  ].join('\n');
  const r = await powershell(script, 30000);
  if (!r.output.includes('ANM_WRITE_OK')) throw new Error(`写入 ${rel} 失败：${r.output.slice(-400)}`);
}

export interface ProbeAllResult {
  tools: { tool: string; result: ProbeResult }[];
  primary: string | null;
  status: CliStatus;
}

export const windowsCliService = {
  isLocal(id: string): boolean {
    return isLocalWindows(id);
  },

  async probe(id: string): Promise<ProbeAllResult> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const c = containersRepo.get(id);
    if (!c) throw new Error('本机节点不存在');
    const base = localGatewayBase();

    const probeRes = await powershell(WINDOWS_PROBE_SCRIPT, 30000);
    const tools: ProbeAllResult['tools'] = [];
    for (const tool of CLI_TOOLS) {
      const configRaw = await readToolConfig(tool.id);
      tools.push({ tool: tool.id, result: parseProbe(tool, probeRes.output, configRaw, base) });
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
    return { tools, primary, status };
  },

  async configure(id: string, toolId: string): Promise<{ configured: boolean; detail: string }> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const c = containersRepo.get(id);
    if (!c) throw new Error('本机节点不存在');
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);

    const key = c.virtualKey ?? virtualKeyFor(id);
    const base = localGatewayBase();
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
    const rel = toolId === 'claude' ? '.claude/settings.json' : (tool?.configPath ?? '').replace(/^~\/?/, '');
    if (!rel) return;
    const win = rel.replace(/\//g, '\\');
    // Recognize both old and new brand markers: config.toml written by old versions starts with "AI Node Manager" on the first line; new versions use "Nexus"
    const markerRe = toolId === 'claude' ? 'ANTHROPIC_BASE_URL' : 'AI Node Manager|Nexus';
    const script = [
      `$p = Join-Path -Path $env:USERPROFILE -ChildPath (${psLiteral(win)})`,
      'if (-not (Test-Path $p)) { Write-Output "ANM_CLEAN_OK"; exit 0 }',
      `if ((Get-Content $p -Raw -Encoding UTF8) -match "${markerRe}") {`,
      '  if (Test-Path "$p.bak.anm") { Move-Item "$p.bak.anm" $p -Force } else { Remove-Item $p -Force }',
      '}',
      'Write-Output "ANM_CLEAN_OK"',
    ].join('\n');
    await powershell(script, 30000);
    containersRepo.patch(id, { gatewayConfigured: false, cliStatus: 'installed' });
    logActivity('warn', 'cli', `已移除本机 ${toolId} 的网关配置`, id);
    emit('container', { id });
  },

  async uninstall(id: string, toolId: string): Promise<{ output: string }> {
    if (!isLocalWindows(id)) throw new Error('不是 Windows 本机节点');
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    await this.removeConfig(id, toolId);
    if (tool.install.manager === 'npm') {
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
   */
  async installCommand(toolId: string): Promise<{ label: string; cmd: string; script: boolean }[]> {
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    const settings = loadSettings();
    const override = settings.installOverrides[toolId]?.trim();
    if (override) return [{ label: '自定义命令', cmd: override, script: false }];
    if (tool.install.manager === 'npm') {
      const mirror = tool.mirrorRegistry;
      return [
        { label: 'npm 官方源', cmd: tool.install.command, script: false },
        ...(mirror ? [{ label: '国内镜像', cmd: `${tool.install.command} --registry=${mirror}`, script: false }] : []),
      ];
    }
    // Official Kimi PowerShell install script (tested to support PowerShell 5.1+)
    return [{ label: '官方脚本', cmd: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex', script: true }];
  },

  async runInstall(cmd: string, timeoutMs = 900000): Promise<{ exitCode: number; output: string }> {
    return powershell(
      [
        '$ErrorActionPreference = "Continue"',
        '$global:LASTEXITCODE = 0',
        cmd,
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
