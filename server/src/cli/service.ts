/**
 * CLI 生命周期管理（设计文档 4.3）
 * 探测 → 安装 → 配置注入 → 校验，全部通过 docker exec 在运行中的容器内完成，
 * 不重启容器、不修改镜像。
 */
import { docker } from '../docker/engine.ts';
import { containersRepo, virtualKeyFor } from '../store/containers.repo.ts';
import { emit, logActivity } from '../core/events.ts';
import { loadSettings } from '../core/config.ts';
import {
  CLI_TOOLS,
  ENV_TEMPLATES,
  PROBE_SCRIPT,
  claudeAutoModeBlock,
  envBlock,
  fileConfigOf,
  getTool,
  mergeClaudeSettings,
  npmPlatformArgs,
  parseProbe,
  versionAtLeast,
} from './catalog.ts';
import type { ProbeResult } from './catalog.ts';
import { ensureNode, ensurePython } from './runtime.ts';
import { findModelOwner, overrideOf, providerDefaultModel } from './model-choice.ts';
import { isLocalWindows, localGatewayBase } from '../nodes/local-windows.ts';
import { windowsCliService } from './windows-service.ts';
import { providersStore } from '../config/store.ts';
import { findPreset } from '../config/presets.ts';
import { probeProtocol } from '../core/upstream-probe.ts';
import type { AnmContainer, CliStatus, EndpointProtocol, ModelProvider } from '../domain/types.ts';

/**
 * 为某类协议挑出「有真实 Key 的上游 + 一个它认得的模型名」，用于生成 CLI 配置。
 *
 * 不这么做的话，Kimi 的 config.toml 会写死 kimi-for-coding —— 那是内置预设卡的名字，
 * 真实上游（比如千帆）根本不认，用户一跑就是 403，或者干脆被模拟卡接走。
 *
 * native 表示这张卡就是该模型名的原生厂商（如 Anthropic 官方卡），
 * 这种情况下不该钉模型名，CLI 自带的模型选择更合适。
 */
function upstreamCandidates(
  need: EndpointProtocol,
  targetModel?: string | null,
): { p: ModelProvider; model: string; native: boolean }[] {
  const withKey = providersStore
    .list()
    .filter((p) => p.enabled && p.hasKey && !p.simulated && providersStore.supports(p, need));
  // 指定了具体模型：只认拥有它的那张卡，其它卡的模型名它不认，钉上去就是 403
  if (targetModel) {
    const owner = findModelOwner(targetModel, need);
    if (owner && owner.hasKey && !owner.simulated) {
      return [{ p: owner, model: targetModel, native: owner.presetKey === 'anthropic' }];
    }
  }
  const out: { p: ModelProvider; model: string; native: boolean }[] = [];
  for (const p of withKey) {
    // 默认模型取自提供商的勾选；没勾才回退到第一个别名（providerDefaultModel 内部处理）
    const model = providerDefaultModel(p);
    if (model) out.push({ p, model, native: p.presetKey === 'anthropic' });
  }
  return out;
}

interface UpstreamChoice {
  model: string;
  provider: string;
  native: boolean;
  /** 自检结论：跳过了哪些卡 / 全都不通时的说明 */
  note?: string;
}

/**
 * 配置前先做一次上游自检，选「Key 真能用」的那张卡。
 *
 * 踩过的坑：Anthropic 卡填了 Key、界面上看着「已有 Key」，但上游对这个 Key 返回 403；
 * 网关会老老实实把请求投过去，用户看到的是一句 Failed to authenticate，很像软件坏了。
 * 这里并行探一遍，能用的优先，全都不能用也照样写配置，但把原因说清楚。
 */
async function pickLiveUpstream(need: EndpointProtocol, targetModel?: string | null): Promise<UpstreamChoice | null> {
  const cands = upstreamCandidates(need, targetModel);
  if (!cands.length) return null;
  const probes = await Promise.all(
    cands.map(async (c) => {
      const key = providersStore.realKey(c.p.id) ?? '';
      if (!key) return { ...c, ok: false, message: '读不到真实 Key' };
      // 探的就是最终写进配置的那个模型，避免「探测通过但模型不在套餐内」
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
  // 本机节点走回环地址，容器仍用 publicHost
  if (containerId && isLocalWindows(containerId)) return localGatewayBase();
  const s = loadSettings();
  return `http://${s.publicHost}:${s.gatewayPort}`;
}

async function sh(containerId: string, script: string, timeoutMs = 60000): Promise<{ exitCode: number; output: string }> {
  return docker.exec(containerId, ['/bin/sh', '-c', script], { timeoutMs });
}

/** 读取当前注入的环境变量区块（用于校验配置是否指向网关） */
async function readEnvBlock(containerId: string, toolId: string): Promise<string | null> {
  const res = await sh(
    containerId,
    `grep -h -A6 "ai-node-manager:${toolId}" "$HOME/.bashrc" "$HOME/.profile" 2>/dev/null || true`,
  );
  const out = res.output.trim();
  if (out) return out;

  // 兼容升级前的无归属区块（旧版本所有工具共用一个标记）。
  // 只有内容里带本工具的关键变量才认领，避免把别的工具的配置算到自己头上。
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
  // Claude 的配置只在 settings.json 里；历史 bashrc 块即使还没清掉，也不能算"已配置"
  if (tool?.settingsPath) {
    const rel = tool.settingsPath.replace(/^~\/?/, '');
    const res = await sh(containerId, `cat "$HOME/${rel}" 2>/dev/null || true`);
    const out = res.output.trim();
    return out.includes('ANTHROPIC_BASE_URL') ? out : null;
  }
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
    for (const tool of CLI_TOOLS) {
      const configRaw = await readToolConfig(containerId, tool.id);
      tools.push({ tool: tool.id, result: parseProbe(tool, probeRes.output, configRaw, base) });
    }

    // 选择主 CLI：优先上次记录 → 已配置 → 已安装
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

  /** 写入环境变量区块（幂等）+ 工具自身配置文件 */
  async configure(containerId: string, toolId: string): Promise<{ configured: boolean; detail: string }> {
    if (isLocalWindows(containerId)) return windowsCliService.configure(containerId, toolId);
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    const c = containersRepo.get(containerId);
    if (!c) throw new Error('容器不存在');

    const key = c.virtualKey ?? virtualKeyFor(containerId);
    const base = gatewayBase();
    const need: EndpointProtocol = toolId === 'claude' ? 'anthropic' : toolId === 'kimi' ? 'openai' : 'responses';
    // 目标模型优先级：容器给这个 CLI 单独选的 > 该 CLI 所选提供商的默认模型。
    // 容器覆盖存在时锁死到该模型所属的卡，多个容器接入同一厂商也能各用各的模型。
    const override = overrideOf(c.modelOverrides, toolId);
    const upstream = await pickLiveUpstream(need, override);
    // 原生 Anthropic 卡保留 CLI 自己的模型选择；第三方兼容端点必须钉成它支持的模型名
    const pinned = toolId === 'claude' && upstream?.native && !override ? null : (upstream?.model ?? null);
    // Claude Code 原生读 ~/.claude/settings.json 的 env 字段，不需要 shell 环境变量；
    // 而且 docker exec 非交互本来就不加载 .bashrc，往里塞 export 只会重复注入、污染别的工具。
    // 有 settingsPath 的工具（目前只有 Claude）只清历史痕迹，配置全部落 settings.json。
    const settingsMode = !!tool.settingsPath;
    const block = settingsMode ? '' : envBlock(toolId, base, key, pinned);
    // Claude Code 的 auto mode 服务端安全检查在经网关中转时拿不到校验信息，
    // 必须在 shell 里关掉；用独立标记的小块，和网关 env 块彻底分开。
    const shellBlock = toolId === 'claude' ? claudeAutoModeBlock() : block;

    // 升级兼容：旧版本所有工具共用一个块标记，写新块时会被整段清掉，
    // 导致「配了 A 工具、B 工具配置消失」。先按内容判断旧块归属，就地改成有归属的标记。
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

    // 单二进制工具装在自己的目录，进不了默认 PATH；在 /usr/local/bin 建软链，
    // 让不读 .bashrc 的 docker exec 也能直接调用。没有额外路径时不生成空 if 块。
    const linkScript = tool.binPaths?.length
      ? [
          'if [ -w /usr/local/bin ]; then',
          ...tool.binPaths.map((p) => `  [ -x "${p}" ] && ln -sf "${p}" "/usr/local/bin/${tool.bin}" 2>/dev/null || true`),
          'fi',
        ].join('\n')
      : '';
    const shellScript = settingsMode
      ? [
          // 清掉历史版本写进 shell 的本工具块（含用户截图里重复的两份），网关 env 不再写 shell
          'for f in "$HOME/.bashrc" "$HOME/.profile"; do',
          // 现在要写入 auto mode 块，文件不存在就创建（原来只清理时是 continue）
          '  touch "$f" 2>/dev/null || continue',
          `  sed -i '/# >>> ai-node-manager:${toolId} >>>/,/# <<< ai-node-manager:${toolId} <<</d' "$f" 2>/dev/null || true`,
          '  sed -i \'/# >>> ai-node-manager >>>/,/# <<< ai-node-manager <<</d\' "$f" 2>/dev/null || true',
          // Claude 独有的 auto mode 开关块：先删旧块再追加，幂等；独立标记不会被上面的清理误伤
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
          // 只重写本工具自己的区块，别的 CLI 注入的变量原样保留
          `  sed -i '/# >>> ai-node-manager:${toolId} >>>/,/# <<< ai-node-manager:${toolId} <<</d' "$f" 2>/dev/null || true`,
          // 清掉旧版本的无归属区块（升级前只有一种标记），各工具下次配置时会各自重建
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

    // Claude Code 除了环境变量，还读自己的 ~/.claude/settings.json。
    // 这里补两件靠环境变量做不到的事：首启免交互（hasCompletedOnboarding）、
    // 以及 docker exec 非交互执行时不加载 .bashrc 也能拿到网关配置。
    if (tool.settingsPath) {
      const rel = tool.settingsPath.replace(/^~\/?/, '');
      const cur = await sh(containerId, `cat "$HOME/${rel}" 2>/dev/null || true`, 15000);
      const json = mergeClaudeSettings(cur.output.trim() || null, base, key, pinned);
      const sScript = [
        `TARGET="$HOME/${rel}"`,
        'mkdir -p "$(dirname "$TARGET")"',
        // 只备份「用户自己的」原文件：如果现有内容已经是上次写入的网关 env，
        // 备份它等于把我们自己的配置存成"原件"，移除配置时会被还原回来
        'if [ -f "$TARGET" ] && ! grep -q "ANTHROPIC_BASE_URL" "$TARGET" 2>/dev/null && [ ! -f "$TARGET.bak.anm" ]; then',
        '  cp "$TARGET" "$TARGET.bak.anm"',
        'fi',
        // 旧版本留下的"备份里其实是我们自己的内容"，顺手清掉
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
      // Codex / Kimi 都是「配置文件型」：整份覆盖，原文件先备份
      // Kimi Code CLI 明确不读环境变量，凭据只能落在 config.toml 里
      const content = fileConfigOf(toolId, base, key, pinned);
      if (!content) throw new Error(`${tool.name} 缺少配置模板`);
      const filePath = tool.configPath ?? (toolId === 'kimi' ? '~/.kimi-code/config.toml' : '~/.codex/config.toml');
      // 注意：`~` 放在双引号里不会被展开，必须换成 $HOME 再交给 shell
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
      // 把「模型名来自哪张卡」写进结果，用户一眼能看出请求会落到真实上游还是模拟上游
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

  /** 移除注入的配置（不卸载 CLI 本体） */
  async removeConfig(containerId: string, toolId: string): Promise<void> {
    if (isLocalWindows(containerId)) return windowsCliService.removeConfig(containerId, toolId);
    const tool = getTool(toolId);
    const cfgPath = tool?.configPath ?? '';
    const restoreFile =
      tool?.configType === 'file' && cfgPath
        ? [
            // 同样不能把 ~ 塞进引号里，用 $HOME 展开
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
      // 只清本工具的区块，其它 CLI 的配置不动
      `  sed -i '/# >>> ai-node-manager:${toolId} >>>/,/# <<< ai-node-manager:${toolId} <<</d' "$f" 2>/dev/null || true`,
      // Claude 的 auto mode 开关块用独立标记，移除配置时一并清掉
      ...(toolId === 'claude'
        ? ['  sed -i \'/# >>> ai-node-manager:claude-automode >>>/,/# <<< ai-node-manager:claude-automode <<</d\' "$f" 2>/dev/null || true']
        : []),
      'done',
      // 只删指向工具自有安装目录的软链，用户自己建的不动
      ...(tool?.binPaths?.length
        ? [
            `L="/usr/local/bin/${tool.bin}"`,
            'case "$(readlink "$L" 2>/dev/null)" in',
            '  *kimi-code*|*/.local/bin/*) rm -f "$L" ;;',
            'esac',
          ]
        : []),
      restoreFile,
      // Claude Code 的 settings.json：只有确实被我们改过（含网关 env）才动，
      // 有备份就还原，没有备份说明是新建的，直接删掉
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

  /** 卸载 CLI 本体（npm/pip uninstall） */
  async uninstall(containerId: string, toolId: string): Promise<{ output: string }> {
    if (isLocalWindows(containerId)) return windowsCliService.uninstall(containerId, toolId);
    const tool = getTool(toolId);
    if (!tool) throw new Error(`未知 CLI：${toolId}`);
    await this.removeConfig(containerId, toolId);
    // 单二进制工具的安装目录里混着用户的配置与会话记录，不做自动删除，只移除网关配置
    if (tool.install.manager === 'script') {
      logActivity('warn', 'cli', `${tool.name} 为单二进制安装，已移除网关配置；如需彻底卸载请手动删除安装目录`, containerId);
      emit('container', { id: containerId });
      return {
        output: `${tool.name} 使用官方脚本安装到独立目录，为避免误删你的会话与配置，未自动删除。\n如需彻底卸载，请在容器内执行：rm -rf ~/.kimi-code`,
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
   * 从容器内部探测网关连通性（验证 host.docker.internal / 宿主机 IP 是否正确）。
   * 依次尝试 curl → wget → node fetch。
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
/* 任务队列（抽到 jobs.ts，容器版与 Windows 本机版共用）                  */
/* ------------------------------------------------------------------ */

import { addJob, emitJob, type Job, type JobStep } from './jobs.ts';

export type { Job, JobStep } from './jobs.ts';
export { getJob, listJobs } from './jobs.ts';
import { installWindowsCli } from './windows-install.ts';

export async function installCli(containerId: string, toolId: string): Promise<Job> {
  if (isLocalWindows(containerId)) return installWindowsCli(containerId, toolId);
  const tool = getTool(toolId);
  if (!tool) throw new Error(`未知 CLI：${toolId}`);
  const c = containersRepo.get(containerId);
  if (!c) throw new Error('容器不存在');
  if (c.status === 'exited') throw new Error('容器未运行，无法执行安装');

  const settings = loadSettings();
  const override = settings.installOverrides[toolId]?.trim();
  // 旧版给 Kimi 预填的 pip 命令已失效（包被官方归档，且要求 Python 3.12），
  // 视为未覆盖，否则用户升级后会一直卡在老路线上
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

  /** 追加一个步骤并立即推送，返回它的下标 */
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
  /** 供补装过程用的日志回调：把上一个动作收尾，再开一条新动作 */
  let lastAction = -1;
  const action = (label: string, detail?: string): void => {
    if (lastAction >= 0 && job.steps[lastAction].status === 'running') {
      job.steps[lastAction].status = 'success';
    }
    lastAction = begin(label, detail);
  };

  void (async () => {
    try {
      /* ---- 1. 环境检测 ---- */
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

      /* ---- 2. 依赖自愈：缺什么补什么，不再让用户手动装 ---- */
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

      /* ---- 3. 是否已安装 ---- */
      const checkStep = begin('检查是否已安装');
      // 补装后重新探测，避免用旧快照判断（例如刚装完 Node，PATH 还没同步）
      const preProbe = tool.requiresRuntime !== 'none' ? parseProbe(tool, (await sh(containerId, PROBE_SCRIPT, 30000)).output, null, '') : self;
      const already = preProbe.installed;
      finish(checkStep, 'success', already ? `已存在 ${preProbe.binPath}` : '未安装，开始安装');

      /* ---- 4. 安装：默认源 → 国内镜像 → 官方原生脚本，逐条自动重试 ---- */
      const cmd = pipCommand ?? installCmd;
      if (already) {
        const skipStep = begin('安装 CLI');
        finish(skipStep, 'skipped', `已安装 ${preProbe.binPath}，跳过（如需升级点「重新安装」）`);
      } else {
        // 候选安装方式：官方源 → 国内镜像 → 官方原生脚本，逐条自动重试。
        // 官方源实测能通（5 分钟左右），所以默认排第一；镜像仅在官方源不可达时提前，
        // 免得国内网络下白等一次超时。
        // 用户自定义了安装命令时不再兜底官方脚本，避免绕过他指定的离线源。
        // 平台裁剪参数要用*补装后*的 npm 版本：容器原本没 Node 时，
        // 上面刚装好的 Node 22 自带 npm 10+，能识别 --os/--cpu/--libc
        const npmExtra =
          tool.install.manager === 'npm' && (!override || staleKimi)
            ? `${npmPlatformArgs(preProbe.runtimeVersions.npm, preProbe.host.arch, preProbe.host.libc)} --no-audit --no-fund`
            : '';
        const baseCmd = `${cmd}${npmExtra}`;
        const attempts: { label: string; cmd: string }[] = [
          { label: tool.install.manager === 'npm' ? 'npm 官方源' : '默认方式', cmd: baseCmd },
        ];
        if (tool.install.manager === 'npm' && tool.mirrorRegistry && !/--registry[= ]/.test(baseCmd)) {
          const host = tool.mirrorRegistry.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
          attempts.push({ label: `国内镜像 ${host}`, cmd: `${baseCmd} --registry=${tool.mirrorRegistry}` });
        }
        if (tool.fallbackCommand && !override) {
          attempts.push({ label: '官方原生脚本', cmd: tool.fallbackCommand });
        }

        // 官方源连不通（内网/被墙）时把镜像提到第一位
        if (tool.install.manager === 'npm' && attempts.length > 1) {
          const srcStep = begin('选择安装源');
          const probe = await sh(
            containerId,
            'curl -m 8 -s -o /dev/null -w "%{http_code}" https://registry.npmjs.org/ 2>/dev/null || echo 000',
            20000,
          );
          const code = probe.output.trim().slice(-3) || '000';
          const officialOk = /^[23]\d\d$/.test(code);
          if (officialOk) {
            finish(srcStep, 'success', `官方源可达（HTTP ${code}），优先用 npm 官方源`);
          } else {
            const alt = attempts.splice(1, 1)[0];
            attempts.unshift(alt);
            finish(srcStep, 'success', `官方源不可达（HTTP ${code}），优先用${alt.label}`);
          }
        }

        // npm 的全局前缀可能指向自带的 node 目录（不在 PATH），装完统一兜一层软链，
        // 保证 fresh shell 里能直接敲到命令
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
        const installScriptOf = (one: string): string =>
          [
            `${one} > /tmp/anm-install.log 2>&1`,
            'ANM_RC=$?',
            'tail -40 /tmp/anm-install.log',
            linkScript,
            'rm -f /tmp/anm-install.log',
            // 用原始退出码退出，避免被后续命令覆盖
            'exit $ANM_RC',
          ].join('\n');

        let installedOk = false;
        let lastErr = '';
        for (let i = 0; i < attempts.length; i++) {
          const a = attempts[i];
          // 脚本类路线依赖 curl；容器里没有就跳过这条，别空等一次超时
          if (/curl\s+-/.test(a.cmd)) {
            const dl = await sh(containerId, 'command -v curl >/dev/null 2>&1 && echo yes || echo no', 15000);
            if (!dl.output.includes('yes')) {
              const skip = begin(`安装 CLI · ${a.label}`, a.cmd);
              finish(skip, 'skipped', '容器内没有 curl，跳过这条安装路线');
              continue;
            }
          }
          const step = begin(attempts.length > 1 ? `安装 CLI · ${a.label}` : '安装 CLI', a.cmd);
          const install = await sh(containerId, installScriptOf(a.cmd), 900000);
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
        if (!installedOk) throw new Error(`安装命令失败：${lastErr.slice(-500)}`);
      }

      /* ---- 5. 注入网关配置 ---- */
      const cfgStep = begin('注入网关配置');
      const cfg = await cliService.configure(containerId, toolId);
      finish(cfgStep, 'success', cfg.detail);

      /* ---- 6. 校验：能跑起来 + 配置指向网关 ---- */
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
        // ~ 在双引号里不展开，先换成 $HOME 交给 shell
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
