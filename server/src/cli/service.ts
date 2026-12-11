/**
 * CLI lifecycle management (design doc 4.3).
 * Probe → install → config injection → verification: all run inside live containers via docker exec,
 * without restarting containers or modifying images.
 */
import { docker } from '../docker/engine.ts';
import { containersRepo, virtualKeyFor } from '../store/containers.repo.ts';
import { emit, logActivity } from '../core/events.ts';
import { loadSettings } from '../core/config.ts';
import {
  CONTAINER_TOOLS,
  ENV_TEMPLATES,
  PROBE_SCRIPT,
  claudeAutoModeBlock,
  envBlock,
  fileConfigOf,
  getTool,
  isLocalOnlyTool,
  mergeClaudeSettings,
  npmPlatformArgs,
  parseProbe,
  versionAtLeast,
} from './catalog.ts';
import type { ProbeResult } from './catalog.ts';
import { ensureNode, ensurePython } from './runtime.ts';
import {
  NPM_OFFICIAL_REGISTRY,
  buildNpmAttempts,
  buildRegistryProbeScript,
  formatMs,
  npmCleanupScript,
  npmFailureHint,
  npmPackumentUrl,
  parseRegistryProbeOutput,
  pickNpmSource,
  tempUserconfigPreludePosix,
  type NpmAttempt,
} from './npm-source.ts';
import { findModelOwner, overrideOf, providerDefaultModel } from './model-choice.ts';
import {
  DSH_CRED_REL,
  DSH_FALLBACK_MODEL,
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
import { isLocalWindows, localGatewayBase } from '../nodes/local-windows.ts';
import { windowsCliService } from './windows-service.ts';
import { providersStore } from '../config/store.ts';
import { findPreset } from '../config/presets.ts';
import { probeProtocol } from '../core/upstream-probe.ts';
import type { AnmContainer, CliStatus, EndpointProtocol, ModelProvider } from '../domain/types.ts';

/**
 * Pick an upstream with a real Key plus a model name it recognizes for a given protocol, for generating CLI configs.
 *
 * Without this, Kimi's config.toml would hard-code kimi-for-coding — that is the name of a built-in preset card,
 * which real upstreams (such as Qianfan) do not recognize at all, so the user gets a 403 on first run, or the request is simply hijacked by a simulated card.
 *
 * native means this card is the original provider of that model name (e.g. the official Anthropic card),
 * in which case the model name should not be pinned — the CLI's own model selection is more appropriate.
 */
function upstreamCandidates(
  need: EndpointProtocol,
  targetModel?: string | null,
): { p: ModelProvider; model: string; native: boolean }[] {
  const withKey = providersStore
    .list()
    .filter((p) => p.enabled && p.hasKey && !p.simulated && providersStore.supports(p, need));
  // When a specific model is given: only the card that owns it is valid; other cards don't recognize its name, so pinning it yields a 403
  if (targetModel) {
    const owner = findModelOwner(targetModel, need);
    if (owner && owner.hasKey && !owner.simulated) {
      return [{ p: owner, model: targetModel, native: owner.presetKey === 'anthropic' }];
    }
  }
  const out: { p: ModelProvider; model: string; native: boolean }[] = [];
  for (const p of withKey) {
    // The default model comes from the provider's selection; if none is set, fall back to the first alias (handled internally by providerDefaultModel)
    const model = providerDefaultModel(p);
    if (model) out.push({ p, model, native: p.presetKey === 'anthropic' });
  }
  return out;
}

interface UpstreamChoice {
  model: string;
  provider: string;
  native: boolean;
  /** Self-check result: which cards were skipped / explanation when none are reachable */
  note?: string;
}

/**
 * Before configuring, run an upstream self-check to pick the card whose Key actually works.
 *
 * A pitfall encountered: an Anthropic card has a Key filled in and the UI shows "Key present", but the upstream returns 403 for that Key;
 * the gateway faithfully forwards the request anyway, and the user just sees "Failed to authenticate", which looks like the software is broken.
 * Here we probe in parallel, prefer the ones that work, and still write the config even if none work — but state the reason clearly.
 */
async function pickLiveUpstream(need: EndpointProtocol, targetModel?: string | null): Promise<UpstreamChoice | null> {
  const cands = upstreamCandidates(need, targetModel);
  if (!cands.length) return null;
  const probes = await Promise.all(
    cands.map(async (c) => {
      const key = providersStore.realKey(c.p.id) ?? '';
      if (!key) return { ...c, ok: false, message: '读不到真实 Key' };
      // Probe the exact model that will be written into the config, to avoid "probe passed but model not in the plan"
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

export function gatewayBase(containerId?: string): string {
  // The local node uses the loopback address; containers still use publicHost
  if (containerId && isLocalWindows(containerId)) return localGatewayBase();
  const s = loadSettings();
  return `http://${s.publicHost}:${s.gatewayPort}`;
}

async function sh(containerId: string, script: string, timeoutMs = 60000): Promise<{ exitCode: number; output: string }> {
  return docker.exec(containerId, ['/bin/sh', '-c', script], { timeoutMs });
}

/* ------------------------------------------------------------------ *
 * dsh-TUI: three user-owned files, spliced rather than rewritten
 *
 *   $DSH_HOME/profiles/dsh-tui/cordis.patch.yml  provider route (llm-pi-ai.providers.nexus)
 *   $DSH_HOME/.credentials.yaml                  NEXUS_API_KEY
 *   ~/.dsh-tui/model.json                        the `/model` pick, which outranks the profile default
 *
 * `$DSH_HOME` defaults to ~/.dsh but the client honours the env var, so every path hangs off it.
 * ------------------------------------------------------------------ */

const DSH_HOME_SH = 'DSH="${DSH_HOME:-$HOME/.dsh}"';
const DSH_PATCH_SH = '"$DSH/profiles/dsh-tui/cordis.patch.yml"';
const DSH_CRED_SH = '"$DSH/.credentials.yaml"';
const DSH_MODEL_SH = '"$HOME/.dsh-tui/model.json"';

/** Files may hold Chinese text, so they travel base64-encoded in both directions */
async function readDshFile(containerId: string, pathExpr: string): Promise<string | null> {
  const res = await sh(
    containerId,
    `${DSH_HOME_SH}\nif [ -f ${pathExpr} ]; then base64 < ${pathExpr} | tr -d '\\r\\n'; fi`,
    15000,
  );
  const token = res.output.trim();
  if (!token || !/^[A-Za-z0-9+/=]+$/.test(token)) return null;
  const text = Buffer.from(token, 'base64').toString('utf8');
  return text.trim() ? text : null;
}

async function writeDshFile(
  containerId: string,
  pathExpr: string,
  content: string,
  markerRe: string,
  mode?: '600',
): Promise<void> {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const script = [
    'set -e',
    `${DSH_HOME_SH}`,
    `TARGET=${pathExpr}`,
    'mkdir -p "$(dirname "$TARGET")"',
    // Back up only the user's own original: content we wrote ourselves is not "the original" to restore later
    `if [ -f "$TARGET" ] && ! grep -qE '${markerRe}' "$TARGET" 2>/dev/null && [ ! -f "$TARGET.bak.anm" ]; then`,
    '  cp "$TARGET" "$TARGET.bak.anm"',
    'fi',
    // A backup that already carries our marker is our own leftover, not the user's original
    `if [ -f "$TARGET.bak.anm" ] && grep -qE '${markerRe}' "$TARGET.bak.anm" 2>/dev/null; then`,
    '  rm -f "$TARGET.bak.anm"',
    'fi',
    `printf '%s' '${b64}' | base64 -d > "$TARGET"`,
    'test -s "$TARGET" || { echo ANM_DSH_EMPTY; exit 3; }',
    ...(mode ? [`chmod ${mode} "$TARGET" 2>/dev/null || true`] : []),
    'echo ANM_DSH_WRITE_OK',
  ].join('\n');
  const r = await sh(containerId, script, 30000);
  if (!r.output.includes('ANM_DSH_WRITE_OK')) throw new Error(`写入 ${pathExpr} 失败：${r.output.slice(-300)}`);
}

/**
 * Put a file back the way the user had it.
 *
 * `next` is what our removal left behind: when it is null the file only existed because of us, so the backup is
 * restored (or the file deleted). When it still holds the user's own content it is written as-is, keeping edits the
 * user made after we took over.
 */
async function restoreDshFile(containerId: string, pathExpr: string, next: string | null): Promise<boolean> {
  const b64 = next === null ? '' : Buffer.from(next, 'utf8').toString('base64');
  const script = [
    'set -e',
    `${DSH_HOME_SH}`,
    `TARGET=${pathExpr}`,
    '[ -f "$TARGET" ] || { echo ANM_DSH_ABSENT; exit 0; }',
    'if [ "' + (next === null ? '1' : '0') + '" = "1" ]; then',
    '  if [ -f "$TARGET.bak.anm" ]; then mv -f "$TARGET.bak.anm" "$TARGET"; else rm -f "$TARGET"; fi',
    'else',
    `  printf '%s' '${b64}' | base64 -d > "$TARGET"`,
    '  rm -f "$TARGET.bak.anm"',
    'fi',
    'echo ANM_DSH_RESTORE_OK',
  ].join('\n');
  const r = await sh(containerId, script, 30000);
  return r.output.includes('ANM_DSH_RESTORE_OK');
}

/** Read the currently injected environment block (to verify whether the config points to the gateway) */
async function readEnvBlock(containerId: string, toolId: string): Promise<string | null> {
  const res = await sh(
    containerId,
    `grep -h -A6 "ai-node-manager:${toolId}" "$HOME/.bashrc" "$HOME/.profile" 2>/dev/null || true`,
  );
  const out = res.output.trim();
  if (out) return out;

  // Stay compatible with pre-upgrade unowned blocks (older versions shared one marker for all tools).
  // Only claim a block if its content contains this tool's key variables, to avoid counting another tool's config as ours.
  const keys = (ENV_TEMPLATES[toolId] ?? []).map((t) => t.key);
  if (!keys.length) return null;
  const legacy = await sh(
    containerId,
    'awk \'/# >>> ai-node-manager >>>/{s=1} s{print} /# <<< ai-node-manager <<</{s=0}\' "$HOME/.bashrc" 2>/dev/null || true',
  );
  const body = legacy.output.trim();
  return body && keys.some((k) => body.includes(k)) ? body : null;
}

async function readToolConfig(containerId: string, toolId: string): Promise<string | null> {
  const tool = getTool(toolId);
  // Claude's config lives only in settings.json; even if a legacy bashrc block has not been cleared, it does not count as "configured"
  if (tool?.settingsPath) {
    const rel = tool.settingsPath.replace(/^~\/?/, '');
    const res = await sh(containerId, `cat "$HOME/${rel}" 2>/dev/null || true`);
    const out = res.output.trim();
    return out.includes('ANTHROPIC_BASE_URL') ? out : null;
  }
  // dsh-TUI has no single "gateway config" file: the route lives in the profile patch layer
  if (toolId === 'dsh-tui') return readDshFile(containerId, DSH_PATCH_SH);
  const file =
    toolId === 'codex'
      ? '"$HOME/.codex/config.toml"'
      : toolId === 'kimi'
        ? '"$HOME/.kimi-code/config.toml"'
        : null;
  if (file) {
    const res = await sh(containerId, `cat ${file} 2>/dev/null || true`);
    return res.output.trim() || null;
  }
  return readEnvBlock(containerId, toolId);
}

export interface ProbeAllResult {
  tools: ({ tool: string; result: ProbeResult })[];
  primary: string | null;
  status: CliStatus;
}

export const cliService = {
  async probe(containerId: string): Promise<ProbeAllResult> {
    if (isLocalWindows(containerId)) return windowsCliService.probe(containerId);
    const c = containersRepo.get(containerId);
    if (!c) throw new Error('容器不存在');
    const base = gatewayBase();

    const probeRes = await sh(containerId, PROBE_SCRIPT, 30000);
    if (probeRes.exitCode !== 0 && !probeRes.output) {
      throw new Error(`容器内无法执行命令（可能已停止）：${probeRes.output.slice(-200)}`);
    }

    const tools: ProbeAllResult['tools'] = [];
    // Local-only clients (WorkBuddy) are excluded: they have no container presence
    for (const tool of CONTAINER_TOOLS) {
      const configRaw = await readToolConfig(containerId, tool.id);
      const result = parseProbe(tool, probeRes.output, configRaw, base);
      if (tool.id === 'dsh-tui') {
        // The patch layer never inlines the virtual key (it points at a credential ref), so the generic
        // "contains base + nm_" test cannot apply; ask the spliced route instead
        result.configMatchesGateway = isDshManaged(configRaw, base);
        // Show only the route we manage, not the user's unrelated patch rows
        result.configRaw = result.configMatchesGateway ? dshRouteSnippet(configRaw) : null;
      }
      tools.push({ tool: tool.id, result });
    }

    // Choose the primary CLI: prefer the last recorded one → configured → installed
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

    containersRepo.patch(containerId, {
      cliTool: primary,
      cliStatus: status,
      gatewayConfigured: configured.length > 0,
      lastProbeAt: new Date().toISOString(),
    });
    emit('container', { id: containerId, probe: true });
    return { tools, primary, status };
  },

  /** Write the environment block (idempotent) + the tool's own config file */
  async configure(containerId: string, toolId: string): Promise<{ configured: boolean; detail: string }> {
    if (isLocalWindows(containerId)) return windowsCliService.configure(containerId, toolId);
    if (isLocalOnlyTool(toolId)) throw new Error('WorkBuddy 自定义模型仅支持在 Windows 本机纳管，容器内不适用');
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    const c = containersRepo.get(containerId);
    if (!c) throw new Error('容器不存在');

    const key = c.virtualKey ?? virtualKeyFor(containerId);
    const base = gatewayBase();

    // dsh-TUI keeps no single base/key pair: register a provider route, store the key it references, pin the pick
    if (toolId === 'dsh-tui') {
      const override = overrideOf(c.modelOverrides, toolId);
      const upstream = await pickLiveUpstream('openai', override);
      const model = override ?? upstream?.model ?? DSH_FALLBACK_MODEL;
      const patch = await readDshFile(containerId, DSH_PATCH_SH);
      const merged = mergeDshProvider(patch, base, [model]);
      await writeDshFile(containerId, DSH_PATCH_SH, merged.content, DSH_MARKERS.patch);
      const cred = await readDshFile(containerId, DSH_CRED_SH);
      await writeDshFile(containerId, DSH_CRED_SH, mergeDshCredential(cred, key), DSH_MARKERS.credentials, '600');
      const pin = await readDshFile(containerId, DSH_MODEL_SH);
      await writeDshFile(containerId, DSH_MODEL_SH, mergeDshModelPin(pin, model), DSH_MARKERS.model);

      let detail =
        `${merged.action === 'created' ? '已新建' : '已更新'} $DSH_HOME/${DSH_PATCH_REL} 的路由 nexus → 网关 /dsh/v1` +
        `，密钥写入 $DSH_HOME/${DSH_CRED_REL}（~/${DSH_MODEL_REL_HOME} 已钉选 ${model}）`;
      detail += upstream
        ? `（模型 ${model} → 真实上游「${upstream.provider}」）`
        : '（还没有填真实 Key 的上游，请求暂时落模拟上游）';
      if (upstream?.note) detail += `；${upstream.note}`;
      detail += '；重启 dsh-tui 或在会话里 /model 选中 nexus 即生效';
      containersRepo.patch(containerId, { cliTool: toolId, gatewayConfigured: true, cliStatus: 'ready' });
      logActivity('success', 'cli', `${c.name}：dsh-TUI 已接入网关`, containerId);
      emit('container', { id: containerId, configured: toolId });
      return { configured: true, detail };
    }

    const need: EndpointProtocol = toolId === 'claude' ? 'anthropic' : toolId === 'kimi' ? 'openai' : 'responses';
    // Target model priority: the model this CLI was individually assigned by the container > the default model of the provider selected for this CLI.
    // When a container override exists, lock to the card owning that model, so multiple containers using the same provider can each use their own model.
    const override = overrideOf(c.modelOverrides, toolId);
    const upstream = await pickLiveUpstream(need, override);
    // Native Anthropic cards keep the CLI's own model selection; third-party compatible endpoints must be pinned to a model name they support
    const pinned = toolId === 'claude' && upstream?.native && !override ? null : (upstream?.model ?? null);
    // Claude Code natively reads the env field of ~/.claude/settings.json and needs no shell environment variables;
    // moreover non-interactive docker exec does not load .bashrc anyway, so adding exports there only duplicates injection and pollutes other tools.
    // Tools with settingsPath (currently only Claude) only clean up legacy traces; all config goes into settings.json.
    const settingsMode = !!tool.settingsPath;
    const block = settingsMode ? '' : envBlock(toolId, base, key, pinned);
    // Claude Code's auto mode server-side safety check cannot obtain verification info when relayed through the gateway,
    // so it must be disabled in the shell; use a small block with its own marker, completely separate from the gateway env block.
    const shellBlock = toolId === 'claude' ? claudeAutoModeBlock() : block;

    // Upgrade compatibility: older versions shared one block marker for all tools, and writing a new block would clear the whole segment,
    // causing "configuring tool A makes tool B's config disappear". Determine the legacy block's owner by content first, then convert it in place to an owned marker.
    const legacy = await sh(
      containerId,
      'awk \'/# >>> ai-node-manager >>>/{s=1} s{print} /# <<< ai-node-manager <<</{s=0}\' "$HOME/.bashrc" 2>/dev/null || true',
      20000,
    );
    if (legacy.output.trim()) {
      const body = legacy.output;
      const owner = body.includes('ANTHROPIC_BASE_URL')
        ? 'claude'
        : body.includes('OPENAI_BASE_URL') || body.includes('MOONSHOT_BASE_URL')
          ? 'kimi'
          : body.includes('ANM_API_KEY')
            ? 'codex'
            : null;
      if (owner && owner !== toolId) {
        await sh(
          containerId,
          [
            `sed -i 's|^# >>> ai-node-manager >>>$|# >>> ai-node-manager:${owner} >>>|' "$HOME/.bashrc"`,
            `sed -i 's|^# <<< ai-node-manager <<<$|# <<< ai-node-manager:${owner} <<<|' "$HOME/.bashrc"`,
          ].join('\n'),
          20000,
        );
      }
    }

    // Single-binary tools install into their own directory and are not on the default PATH; create symlinks in /usr/local/bin
    // so docker exec, which does not read .bashrc, can still invoke them. Do not emit an empty if block when there are no extra paths.
    const linkScript = tool.binPaths?.length
      ? [
          'if [ -w /usr/local/bin ]; then',
          ...tool.binPaths.map((p) => `  [ -x "${p}" ] && ln -sf "${p}" "/usr/local/bin/${tool.bin}" 2>/dev/null || true`),
          'fi',
        ].join('\n')
      : '';
    const shellScript = settingsMode
      ? [
          // Remove this tool's block written into the shell by older versions (including the two duplicates seen in the user's screenshot); gateway env is no longer written to the shell
          'for f in "$HOME/.bashrc" "$HOME/.profile"; do',
          // Now we need to write the auto mode block, so create the file if missing (previously it was continue when only cleaning)
          '  touch "$f" 2>/dev/null || continue',
          `  sed -i '/# >>> ai-node-manager:${toolId} >>>/,/# <<< ai-node-manager:${toolId} <<</d' "$f" 2>/dev/null || true`,
          '  sed -i \'/# >>> ai-node-manager >>>/,/# <<< ai-node-manager <<</d\' "$f" 2>/dev/null || true',
          // Claude-only auto mode switch block: delete the old block then append, idempotent; its separate marker is not affected by the cleanup above
          ...(shellBlock
            ? [
                '  sed -i \'/# >>> ai-node-manager:claude-automode >>>/,/# <<< ai-node-manager:claude-automode <<</d\' "$f" 2>/dev/null || true',
                '  cat >> "$f" <<\'ANM_AUTOMODE_EOF\'',
                shellBlock,
                'ANM_AUTOMODE_EOF',
              ]
            : []),
          'done',
          'echo ANM_SHELL_CLEAN_OK',
        ].join('\n')
      : [
          'set -e',
          'for f in "$HOME/.bashrc" "$HOME/.profile"; do',
          '  touch "$f" 2>/dev/null || continue',
          // Only rewrite this tool's own block; leave variables injected by other CLIs untouched
          `  sed -i '/# >>> ai-node-manager:${toolId} >>>/,/# <<< ai-node-manager:${toolId} <<</d' "$f" 2>/dev/null || true`,
          // Remove the legacy unowned block (before the upgrade there was only one marker); each tool will rebuild its own on next configuration
          '  sed -i \'/# >>> ai-node-manager >>>/,/# <<< ai-node-manager <<</d\' "$f" 2>/dev/null || true',
          '  cat >> "$f" <<\'ANM_EOF\'',
          block,
          'ANM_EOF',
          'done',
          'echo ANM_ENV_OK',
        ].join('\n');

    const okFlag = settingsMode ? 'ANM_SHELL_CLEAN_OK' : 'ANM_ENV_OK';
    const res = await sh(containerId, [shellScript, linkScript].filter(Boolean).join('\n'), 30000);
    if (!res.output.includes(okFlag)) {
      throw new Error(`${settingsMode ? '清理历史 shell 配置' : '写入环境变量'}失败：${res.output.slice(-300)}`);
    }

    let detail = settingsMode
      ? `已写入 ${tool.settingsPath}`
      : `已向 ~/.bashrc、~/.profile 注入 ${tool.name} 环境变量`;
    if (override) detail += `（模型 ${override}：本节点单独指定）`;

    // Besides environment variables, Claude Code also reads its own ~/.claude/settings.json.
    // Here we handle two things env vars cannot do: skip first-run interaction (hasCompletedOnboarding),
    // and make the gateway config available even when non-interactive docker exec does not load .bashrc.
    if (tool.settingsPath) {
      const rel = tool.settingsPath.replace(/^~\/?/, '');
      const cur = await sh(containerId, `cat "$HOME/${rel}" 2>/dev/null || true`, 15000);
      const json = mergeClaudeSettings(cur.output.trim() || null, base, key, pinned);
      const sScript = [
        `TARGET="$HOME/${rel}"`,
        'mkdir -p "$(dirname "$TARGET")"',
        // Only back up the file if it is "the user's own": if the current content is already the gateway env we wrote last time,
        // backing it up would save our own config as the "original" and restore it when config is removed
        'if [ -f "$TARGET" ] && ! grep -q "ANTHROPIC_BASE_URL" "$TARGET" 2>/dev/null && [ ! -f "$TARGET.bak.anm" ]; then',
        '  cp "$TARGET" "$TARGET.bak.anm"',
        'fi',
        // Clean up the "backup that actually contains our own content" left by older versions
        'if [ -f "$TARGET.bak.anm" ] && grep -q "ANTHROPIC_BASE_URL" "$TARGET.bak.anm" 2>/dev/null; then',
        '  rm -f "$TARGET.bak.anm"',
        'fi',
        'cat > "$TARGET" <<\'ANM_EOF\'',
        json.trimEnd(),
        'ANM_EOF',
        'test -s "$TARGET" || { echo ANM_SETTINGS_EMPTY; exit 3; }',
        'echo ANM_SETTINGS_OK',
      ].join('\n');
      const rs = await sh(containerId, sScript, 20000);
      if (!rs.output.includes('ANM_SETTINGS_OK')) {
        throw new Error(`写入 ${tool.settingsPath} 失败：${rs.output.slice(-300)}`);
      }
      detail += shellBlock
        ? '（网关 env 只写 settings.json；已向 ~/.bashrc 写入 auto mode 服务端检查开关）'
        : '（网关环境变量 + 首启引导已跳过，未写 ~/.bashrc）';
    }

    if (tool.configType === 'file') {
      // Codex / Kimi are both "config-file type": overwrite the whole file, backing up the original first
      // Kimi Code CLI explicitly does not read environment variables; credentials can only go in config.toml
      const content = fileConfigOf(toolId, base, key, pinned);
      if (!content) throw new Error(`${tool.name} 缺少配置模板`);
      const filePath = tool.configPath ?? (toolId === 'kimi' ? '~/.kimi-code/config.toml' : '~/.codex/config.toml');
      // Note: `~` inside double quotes is not expanded; replace it with $HOME before handing to the shell
      const target = `"$HOME/${filePath.replace(/^~\/?/, '')}"`;
      const fileScript = [
        'set -e',
        `TARGET=${target}`,
        'DIR=$(dirname "$TARGET"); mkdir -p "$DIR"',
        'if [ -f "$TARGET" ] && ! grep -qE "AI Node Manager|Nexus" "$TARGET"; then',
        '  cp "$TARGET" "$TARGET.bak.anm"',
        'fi',
        'cat > "$TARGET" <<\'ANM_EOF\'',
        content,
        'ANM_EOF',
        'test -s "$TARGET" || { echo ANM_TOML_EMPTY; exit 3; }',
        'echo "ANM_TOML_OK size=$(wc -c < "$TARGET")"',
      ].join('\n');
      const r2 = await sh(containerId, fileScript, 30000);
      if (!r2.output.includes('ANM_TOML_OK')) throw new Error(`写入 ${filePath} 失败：${r2.output.slice(-300)}`);
      detail += `，并写入 ${filePath}`;
      // Record which card the model name came from in the result, so the user can see at a glance whether requests hit a real or simulated upstream
      detail += upstream
        ? `（模型 ${upstream.model} → 真实上游「${upstream.provider}」）`
        : '（还没有填真实 Key 的上游，请求暂时落模拟上游）';
      if (toolId === 'kimi') {
        detail += '；重启 shell 或 source ~/.bashrc 让 PATH 生效';
      } else if (toolId === 'codex') {
        detail += '；base_url → 网关 /codex/v1';
      }
    } else if (pinned) {
      detail += `（模型钉为 ${pinned} → 真实上游「${upstream?.provider ?? ''}」）`;
    } else if (upstream?.native) {
      detail += '（原生 Anthropic 上游，沿用 Claude Code 自带的模型选择）';
    }
    if (upstream?.note) detail += `；${upstream.note}`;
    containersRepo.patch(containerId, { cliTool: toolId, gatewayConfigured: true, cliStatus: 'ready' });

    logActivity('success', 'cli', `${c.name}：${tool.name} 配置已完成并指向网关`, containerId);
    emit('container', { id: containerId, configured: toolId });
    return { configured: true, detail };
  },

  /** Remove injected config (without uninstalling the CLI itself) */
  async removeConfig(containerId: string, toolId: string): Promise<void> {
    if (isLocalWindows(containerId)) return windowsCliService.removeConfig(containerId, toolId);
    if (isLocalOnlyTool(toolId)) throw new Error('WorkBuddy 自定义模型仅支持在 Windows 本机纳管，容器内不适用');

    // dsh-TUI: splice our route out of the patch layer, drop the credential ref and the pinned model choice.
    // Each file keeps whatever the user added after we took over; the backup is restored only when the file would
    // otherwise be left empty (i.e. it only existed because of us).
    if (toolId === 'dsh-tui') {
      const patch = await readDshFile(containerId, DSH_PATCH_SH);
      await restoreDshFile(containerId, DSH_PATCH_SH, removeDshProvider(patch));
      const cred = await readDshFile(containerId, DSH_CRED_SH);
      await restoreDshFile(containerId, DSH_CRED_SH, removeDshCredential(cred));
      const pin = await readDshFile(containerId, DSH_MODEL_SH);
      await restoreDshFile(containerId, DSH_MODEL_SH, removeDshModelPin(pin));
      containersRepo.patch(containerId, { gatewayConfigured: false, cliStatus: 'installed' });
      logActivity('warn', 'cli', '已移除 dsh-TUI 的网关配置', containerId);
      emit('container', { id: containerId });
      return;
    }

    const tool = getTool(toolId);
    const cfgPath = tool?.configPath ?? '';
    const restoreFile =
      tool?.configType === 'file' && cfgPath
        ? [
            // Likewise, do not put ~ inside quotes; expand via $HOME
            `F="$HOME/${cfgPath.replace(/^~\/?/, '')}"`,
            '[ -f "$F" ] || exit 0',
            'if grep -qE "AI Node Manager|Nexus" "$F" 2>/dev/null; then',
            '  if [ -f "$F.bak.anm" ]; then mv -f "$F.bak.anm" "$F"; else rm -f "$F"; fi',
            'fi',
          ].join('\n')
        : 'true';
    const script = [
      'for f in "$HOME/.bashrc" "$HOME/.profile"; do',
      '  [ -f "$f" ] || continue',
      // Only clear this tool's block; leave other CLIs' config untouched
      `  sed -i '/# >>> ai-node-manager:${toolId} >>>/,/# <<< ai-node-manager:${toolId} <<</d' "$f" 2>/dev/null || true`,
      // Claude's auto mode switch block uses a separate marker; clear it as well when removing config
      ...(toolId === 'claude'
        ? ['  sed -i \'/# >>> ai-node-manager:claude-automode >>>/,/# <<< ai-node-manager:claude-automode <<</d\' "$f" 2>/dev/null || true']
        : []),
      'done',
      // Only delete symlinks pointing to the tool's own install directory; leave user-created ones alone
      ...(tool?.binPaths?.length
        ? [
            `L="/usr/local/bin/${tool.bin}"`,
            'case "$(readlink "$L" 2>/dev/null)" in',
            '  *kimi-code*|*/.local/bin/*) rm -f "$L" ;;',
            'esac',
          ]
        : []),
      restoreFile,
      // Claude Code's settings.json: only touch it if we actually modified it (contains gateway env),
      // restore from backup if one exists; no backup means it was newly created, so just delete it
      ...(tool?.settingsPath
        ? [
            `S="$HOME/${tool.settingsPath.replace(/^~\/?/, '')}"`,
            'if [ -f "$S" ] && grep -q "ANTHROPIC_BASE_URL" "$S" 2>/dev/null; then',
            '  if [ -f "$S.bak.anm" ]; then mv -f "$S.bak.anm" "$S"; else rm -f "$S"; fi',
            'fi',
          ]
        : []),
      'echo ANM_CLEAN_OK',
    ].join('\n');
    await sh(containerId, script, 30000);
    containersRepo.patch(containerId, { gatewayConfigured: false, cliStatus: 'installed' });
    logActivity('warn', 'cli', `已移除 ${toolId} 的网关配置`, containerId);
    emit('container', { id: containerId });
  },

  /**
   * Full removal of dsh-TUI inside a container: npm packages, their shims and the bootstrapped profile.
   *
   * `~/.dsh-tui` is deliberately NOT removed — it holds session history and settings. removeConfig already
   * stripped only the model fields we wrote. The user's cordis.patch.yml is likewise kept; only the install
   * artifacts inside the profile directory are deleted.
   */
  dshUninstallScript(): string {
    const artifacts = DSH_PROFILE_ARTIFACTS.join(' ');
    const shims = DSH_SHIMS.filter((s) => !s.includes('.')).join(' ');
    const pkgs = DSH_NPM_PACKAGES.join(' ');
    return [
      'DSH="${DSH_HOME:-$HOME/.dsh}"',
      // npm uninstall removes its packages and shims; keep going even when npm leaves a partial tree
      `npm uninstall -g ${pkgs} >/dev/null 2>&1 || true`,
      // Drop orphan shims from every npm bin dir on PATH plus the common defaults
      'for d in $(npm bin -g 2>/dev/null) /usr/local/bin /usr/bin "$HOME/.local/bin"; do',
      '  [ -n "$d" ] || continue',
      `  for s in ${shims}; do rm -f "$d/$s" 2>/dev/null || true; done`,
      'done',
      // Bootstrap artifacts only; cordis.patch.yml and cordis.yml belong to the user
      `for a in ${artifacts}; do rm -rf "$DSH/${DSH_PROFILE_DIR}/$a" 2>/dev/null || true; done`,
      'echo ANM_DSH_UNINSTALL_OK',
    ].join('\n');
  },

  /** Uninstall the CLI itself (npm/pip uninstall) */
  async uninstall(containerId: string, toolId: string): Promise<{ output: string }> {
    if (isLocalWindows(containerId)) return windowsCliService.uninstall(containerId, toolId);
    if (isLocalOnlyTool(toolId)) throw new Error('WorkBuddy 自定义模型仅支持在 Windows 本机纳管，容器内不适用');
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    await this.removeConfig(containerId, toolId);
    // A single-binary tool's install directory mixes in user config and session records, so do not auto-delete it; only remove the gateway config
    if (tool.install.manager === 'script') {
      logActivity('warn', 'cli', `${tool.name} 为单二进制安装，已移除网关配置；如需彻底卸载请手动删除安装目录`, containerId);
      emit('container', { id: containerId });
      return {
        output: `${tool.name} 使用官方脚本安装到独立目录，为避免误删你的会话与配置，未自动删除。\n如需彻底卸载，请在容器内执行：rm -rf ~/.kimi-code`,
      };
    }
    if (toolId === 'dsh-tui') {
      // Full removal: packages + shims + profile bootstrap. Config files were already restored above.
      const res = await sh(containerId, this.dshUninstallScript(), 180000);
      const ok = res.output.includes('ANM_DSH_UNINSTALL_OK');
      logActivity('warn', 'cli', `已卸载 ${tool.name}（含安装目录）`, containerId);
      emit('container', { id: containerId });
      return {
        output:
          `已卸载 dsh-TUI：全局包、可执行 shim 与 ${DSH_PROFILE_DIR} 下的自举产物均已删除。\n` +
          `~/.dsh-tui 的会话历史与设置保留；如需清空请手动处理。${ok ? '' : `\n清理脚本未正常结束：${res.output.slice(-200)}`}`,
      };
    }
    const cmd =
      tool.install.manager === 'npm'
        ? `npm uninstall -g ${tool.install.pkg}`
        : `pip uninstall -y ${tool.install.pkg}`;
    const res = await sh(containerId, `${cmd} 2>&1 | tail -20`, 180000);
    logActivity('warn', 'cli', `已卸载 ${tool.name}`, containerId);
    emit('container', { id: containerId });
    return { output: res.output };
  },

  async probeAndPersist(containerId: string): Promise<ProbeAllResult> {
    return this.probe(containerId);
  },

  /**
   * Probe gateway connectivity from inside the container (verify host.docker.internal / host IP are correct).
   * Try curl → wget → node fetch in order.
   */
  async gatewayCheck(containerId: string): Promise<{ ok: boolean; via: string; detail: string }> {
    if (isLocalWindows(containerId)) return windowsCliService.gatewayCheck();
    const base = gatewayBase();
    const script = [
      `BASE="${base}"`,
      'if command -v curl >/dev/null 2>&1; then',
      '  VIA=curl; BODY=$(curl -s -m 5 "$BASE/health" 2>&1)',
      'elif command -v wget >/dev/null 2>&1; then',
      '  VIA=wget; BODY=$(wget -q -T 5 -O - "$BASE/health" 2>&1)',
      'elif command -v node >/dev/null 2>&1; then',
      '  VIA=node',
      '  BODY=$(node -e \'fetch(process.env.BASE + "/health").then(r=>r.text()).then(t=>console.log(t)).catch(e=>console.log("ERR:" + e.message))\' 2>&1)',
      'else',
      '  VIA=none; BODY="容器内没有 curl / wget / node，无法自检"',
      'fi',
      'echo "ANM_VIA=$VIA"',
      'printf "ANM_BODY=%s\\n" "$BODY"',
    ].join('\n');

    const res = await sh(containerId, script, 25000);
    const via = res.output.match(/ANM_VIA=(.*)/)?.[1]?.trim() ?? 'none';
    const body = res.output.match(/ANM_BODY=([\s\S]*)/)?.[1]?.trim() ?? '';
    return { ok: /"ok"\s*:\s*true/.test(body), via, detail: body.slice(0, 400) };
  },
};

/* ------------------------------------------------------------------ */
/* Job queue (extracted to jobs.ts, shared by the container and Windows local editions)                  */
/* ------------------------------------------------------------------ */

import { addJob, emitJob, type Job, type JobStep } from './jobs.ts';

export type { Job, JobStep } from './jobs.ts';
export { getJob, listJobs } from './jobs.ts';
import { installWindowsCli } from './windows-install.ts';

export async function installCli(containerId: string, toolId: string): Promise<Job> {
  if (isLocalWindows(containerId)) return installWindowsCli(containerId, toolId);
  if (isLocalOnlyTool(toolId)) throw new Error('WorkBuddy 随桌面版安装，Nexus 只纳管它的自定义模型配置');
  const tool = getTool(toolId);
  if (!tool) throw new Error(`未知 CLI：${toolId}`);
  const c = containersRepo.get(containerId);
  if (!c) throw new Error('容器不存在');
  if (c.status === 'exited') throw new Error('容器未运行，无法执行安装');

  const settings = loadSettings();
  const override = settings.installOverrides[toolId]?.trim();
  // The pip command pre-filled for Kimi in older versions is obsolete (the package was archived officially and requires Python 3.12),
  // so treat it as no override; otherwise users would stay stuck on the old route after upgrading
  const staleKimi = toolId === 'kimi' && !!override && /^\s*pip\s+install[^|]*kimi-cli/i.test(override);
  const installCmd = !override || staleKimi ? tool.install.command : override;
  const runtimeLabel = tool.requiresRuntime === 'node' ? 'Node.js / npm' : tool.requiresRuntime === 'python' ? 'Python / pip' : '内置运行时';
  const job: Job = {
    id: `job_${Date.now().toString(36)}`,
    kind: 'install',
    title: `安装 ${tool.name}`,
    containerId,
    tool: toolId,
    status: 'running',
    steps: [],
    output: '',
    startedAt: new Date().toISOString(),
  };
  addJob(job);
  logActivity('info', 'cli', `开始安装 ${tool.name} → ${c.name}`, containerId);

  /** Append a step and push immediately, returning its index */
  const begin = (label: string, detail?: string): number => {
    job.steps.push({ label, status: 'running', detail });
    emitJob({ ...job });
    return job.steps.length - 1;
  };
  const finish = (i: number, status: JobStep['status'], detail?: string): void => {
    job.steps[i].status = status;
    if (detail) job.steps[i].detail = detail;
    emitJob({ ...job });
  };
  /** Log callback for the auto-install process: finish the previous action, then start a new one */
  let lastAction = -1;
  const action = (label: string, detail?: string): void => {
    if (lastAction >= 0 && job.steps[lastAction].status === 'running') {
      job.steps[lastAction].status = 'success';
    }
    lastAction = begin(label, detail);
  };

  void (async () => {
    try {
      /* ---- 1. Environment detection ---- */
      const envStep = begin('检测容器环境');
      const probe0 = await sh(containerId, PROBE_SCRIPT, 30000);
      const self = parseProbe(tool, probe0.output, null, '');
      const host = self.host;
      finish(
        envStep,
        'success',
        [
          host.os ?? '未知发行版',
          host.pkg ?? '无包管理器',
          host.arch ?? '',
          host.uid ? `uid=${host.uid}` : '',
          host.libc ?? '',
        ]
          .filter(Boolean)
          .join(' · '),
      );

      /* ---- 2. Dependency self-healing: install whatever is missing, no manual install by the user ---- */
      let pipCommand: string | undefined;
      if (tool.requiresRuntime !== 'none') {
        const nodeOk = !!self.runtimes.npm && versionAtLeast(self.runtimeVersions.node, tool.minRuntime);
        const pipOk = !!self.runtimes.pip && versionAtLeast(self.runtimeVersions.python3, tool.minRuntime);
        const ready = tool.requiresRuntime === 'node' ? nodeOk : pipOk;
        const ver = tool.requiresRuntime === 'node'
          ? `Node ${self.runtimeVersions.node ?? '未安装'}`
          : `${self.runtimeVersions.python3 ?? '未安装'} · pip ${self.runtimes.pip ? '✓' : '缺'}`;

        const rtStep = begin(`检查 ${runtimeLabel} 运行时`);
        if (ready) {
          finish(rtStep, 'success', `${ver}（满足 ≥ ${tool.minRuntime ?? '任意'}）`);
        } else {
          finish(rtStep, 'success', `${ver}，低于要求 ≥ ${tool.minRuntime ?? '—'}，开始自动补装`);
          lastAction = -1;
          const outcome =
            tool.requiresRuntime === 'node'
              ? await ensureNode(containerId, tool.minRuntime, action)
              : await ensurePython(containerId, tool.minRuntime, action, tool.install.pkg);
          if (lastAction >= 0 && job.steps[lastAction].status === 'running') {
            job.steps[lastAction].status = outcome.ok ? 'success' : 'error';
          }
          if (!outcome.ok) {
            job.output = outcome.actions.join('\n');
            throw new Error(outcome.reason ?? '依赖补齐失败');
          }
          pipCommand = outcome.pipCommand;
          emitJob({ ...job });
        }
      } else {
        const rtStep = begin('运行时依赖');
        finish(rtStep, 'skipped', `${tool.name} 为单二进制分发，不需要容器内有 Node / Python`);
      }

      /* ---- 3. Whether already installed ---- */
      const checkStep = begin('检查是否已安装');
      // Re-probe after the auto-install to avoid judging from a stale snapshot (e.g. Node was just installed but PATH is not synced yet)
      const preProbe = tool.requiresRuntime !== 'none' ? parseProbe(tool, (await sh(containerId, PROBE_SCRIPT, 30000)).output, null, '') : self;
      const already = preProbe.installed;
      finish(checkStep, 'success', already ? `已存在 ${preProbe.binPath}` : '未安装，开始安装');

      /* ---- 4. Install: official registry → domestic mirror (two flavours) → official native script ---- */
      const cmd = pipCommand ?? installCmd;
      if (already) {
        const skipStep = begin('安装 CLI');
        finish(skipStep, 'skipped', `已安装 ${preProbe.binPath}，跳过（如需升级点「重新安装」）`);
      } else {
        // Platform pruning args must use the npm version *after auto-install*: if the container had no Node initially,
        // the Node 22 just installed above ships with npm 10+, which understands --os/--cpu/--libc
        const npmExtra =
          tool.install.manager === 'npm' && (!override || staleKimi)
            ? `${npmPlatformArgs(preProbe.runtimeVersions.npm, preProbe.host.arch, preProbe.host.libc)} --no-audit --no-fund`
            : '';
        const baseCmd = `${cmd}${npmExtra}`;
        // An override command usually points at an offline source the user chose; do not reroute it to our mirror list
        const mirror =
          tool.install.manager === 'npm' && (!override || staleKimi) && !/--registry[= ]/.test(baseCmd)
            ? tool.mirrorRegistry ?? null
            : null;

        // Probe with real package metadata: registry.npmjs.org's root path answers from a CDN edge even when
        // tarballs crawl, so "root reachable" says nothing about whether the install will finish tonight.
        let mirrorFirst = false;
        if (mirror) {
          const srcStep = begin('选择安装源');
          const probe = await sh(
            containerId,
            buildRegistryProbeScript(
              npmPackumentUrl(NPM_OFFICIAL_REGISTRY, tool.install.pkg),
              npmPackumentUrl(mirror, tool.install.pkg),
            ),
            45000,
          );
          const samples = parseRegistryProbeOutput(probe.output);
          const pick = pickNpmSource(samples.official, samples.mirror);
          mirrorFirst = pick.mirrorFirst;
          finish(
            srcStep,
            'success',
            `官方 ${samples.official.code}/${formatMs(samples.official.ms)} · 镜像 ${samples.mirror.code}/${formatMs(samples.mirror.ms)} → ${pick.reason}`,
          );
        }

        const attempts: NpmAttempt[] = buildNpmAttempts({
          baseCmd,
          mirrorRegistry: mirror,
          mirrorFirst,
          officialLabel: tool.install.manager === 'npm' ? 'npm 官方源' : '默认方式',
          fallbackCommand: tool.fallbackCommand && !override ? tool.fallbackCommand : null,
        });

        // npm's global prefix may point to its bundled node directory (not on PATH), so add a layer of symlinks after install
        // to ensure the commands are directly available in a fresh shell
        const linkScript =
          tool.install.manager === 'npm'
            ? [
                'for d in /usr/local/node-*/bin "$HOME/.local/bin"; do',
                '  [ -d "$d" ] || continue',
                '  for f in "$d"/*; do',
                '    [ -f "$f" ] || continue',
                '    b=$(basename "$f")',
                '    [ -e "/usr/local/bin/$b" ] || ln -sf "$f" "/usr/local/bin/$b" 2>/dev/null || true',
                '  done',
                'done',
                'hash -r 2>/dev/null || true',
              ].join('\n')
            : 'true';
        const installScriptOf = (a: NpmAttempt): string => {
          const tmpRc = '/tmp/anm-npmrc-$$';
          const prelude = a.pinRegistry ? tempUserconfigPreludePosix(a.pinRegistry, tmpRc) : [];
          const one = a.pinRegistry ? `${a.cmd} --userconfig="$ANM_TMPRC"` : a.cmd;
          return [
            ...prelude,
            `${one} > /tmp/anm-install.log 2>&1`,
            'ANM_RC=$?',
            'tail -40 /tmp/anm-install.log',
            linkScript,
            'rm -f /tmp/anm-install.log',
            ...(a.pinRegistry ? [`rm -f "$ANM_TMPRC"`] : []),
            // Exit with the original exit code to avoid it being overwritten by subsequent commands
            'exit $ANM_RC',
          ].join('\n');
        };

        let installedOk = false;
        let lastErr = '';
        for (let i = 0; i < attempts.length; i++) {
          const a = attempts[i];
          // Script-based routes depend on curl; skip this route if the container lacks it, instead of waiting for a timeout
          if (a.script || /curl\s+-/.test(a.cmd)) {
            const dl = await sh(containerId, 'command -v curl >/dev/null 2>&1 && echo yes || echo no', 15000);
            if (!dl.output.includes('yes')) {
              const skip = begin(`安装 CLI · ${a.label}`, a.cmd);
              finish(skip, 'skipped', '容器内没有 curl，跳过这条安装路线');
              continue;
            }
          }
          // A failed attempt leaves a half-written tree behind (.staging, partial package dir); retrying on top of it
          // ends in ENOTEMPTY / EEXIST, which is exactly why the second attempt used to fail as well.
          if (i > 0 && tool.install.manager === 'npm') {
            const cleanStep = begin('清理上次中断的残留');
            const clean = await sh(containerId, npmCleanupScript(tool.install.pkg), 60000);
            finish(cleanStep, clean.exitCode === 0 ? 'success' : 'skipped', 'node_modules/.staging 与半成品包目录');
          }
          const step = begin(
            attempts.length > 1 ? `安装 CLI · ${a.label}` : '安装 CLI',
            a.pinRegistry ? `${a.cmd}（临时 userconfig 指向镜像，不改用户 npm 配置）` : a.cmd,
          );
          const install = await sh(containerId, installScriptOf(a), 900000);
          job.output = install.output;
          if (install.exitCode === 0) {
            finish(step, 'success', i === 0 ? '安装完成' : `${a.label} 安装成功`);
            installedOk = true;
            break;
          }
          lastErr = install.output;
          finish(
            step,
            'error',
            `退出码 ${install.exitCode}${i + 1 < attempts.length ? '，自动换下一种方式重试' : ''}`,
          );
        }
        if (!installedOk) {
          const hint =
            tool.install.manager === 'npm' && mirror ? `\n${npmFailureHint(tool.install.pkg, mirror)}` : '';
          throw new Error(`安装命令失败：${lastErr.slice(-500)}${hint}`);
        }

        // Some clients need a post-install step: dsh-TUI ships as a launcher and bootstraps its runnable
        // profile on first run, and needs the engine reachable on PATH (see finalizeDshInstall)
        if (isLocalWindows(containerId)) {
          const fin = await windowsCliService.finalizeInstall(toolId);
          if (fin) {
            const finStep = begin('补齐运行时');
            finish(finStep, fin.ok ? 'success' : 'error', fin.detail);
            if (!fin.ok) {
              throw new Error(
                `${tool.name} 已安装但无法启动：${fin.detail}。` +
                  '请在 dsh-tui 里执行一次 `dsh-tui update` 完成自举，并确认 npm 全局目录在 PATH 中。',
              );
            }
          }
        }
      }

      /* ---- 5. Inject gateway config ---- */
      const cfgStep = begin('注入网关配置');
      const cfg = await cliService.configure(containerId, toolId);
      finish(cfgStep, 'success', cfg.detail);

      /* ---- 6. Verify: runs correctly + config points to the gateway ---- */
      const verifyStep = begin('校验可执行与配置');
      const after = await cliService.probe(containerId);
      const entry = after.tools.find((t) => t.tool === toolId)?.result;
      const execOk = entry?.installed ?? false;
      const cfgOk = entry?.configMatchesGateway ?? false;
      let verifyDetail = execOk
        ? cfgOk
          ? '已指向网关，可直接在容器内使用'
          : '二进制可用，但配置未指向网关，请检查文件权限'
        : '安装后找不到可执行文件';
      if (execOk && tool.verifyCommand) {
        // ~ is not expanded inside double quotes; replace it with $HOME before handing to the shell
        const pathEntry = (tool.pathEntry ?? '').replace(/^~/, '$HOME');
        const prefix = pathEntry ? `export PATH="${pathEntry}:$PATH"; ` : '';
        const v = await sh(containerId, `${prefix}${tool.verifyCommand} 2>&1 | head -2`, 60000);
        const ver = v.output.trim().split('\n')[0] ?? '';
        if (v.exitCode === 0 && ver) verifyDetail = `${ver} · ${cfgOk ? '配置已指向网关' : '配置未指向网关'}`;
      }
      const ok = execOk && cfgOk;
      finish(verifyStep, ok ? 'success' : 'error', verifyDetail);

      job.status = ok ? 'success' : 'error';
      job.finishedAt = new Date().toISOString();
      emitJob({ ...job });
      logActivity(
        ok ? 'success' : 'error',
        'cli',
        ok ? `${c.name}：${tool.name} 已就绪` : `${c.name}：${tool.name} 安装后校验失败`,
        containerId,
      );
      emit('container', { id: containerId });
    } catch (e) {
      job.status = 'error';
      job.error = (e as Error).message;
      job.finishedAt = new Date().toISOString();
      const running = job.steps.findIndex((s) => s.status === 'running');
      if (running >= 0) job.steps[running].status = 'error';
      emitJob({ ...job });
      logActivity('error', 'cli', `${c.name}：安装失败 — ${(e as Error).message}`, containerId);
    }
  })();

  return job;
}
