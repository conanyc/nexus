/**
 * AI CLI 工具目录（设计文档 4.3 / 6.3）
 * installCommand 可在设置中覆盖，以适配不同发行版或离线镜像。
 *
 * 安装方式的现实约束（2026-11 实测）：
 *  - Claude Code / Codex 走 npm，需要 Node。
 *  - Kimi 的 Python 包 `kimi-cli` 已被官方归档（PyPI 上写着 no longer maintained），
 *    且要求 Python >= 3.12，而常见基础镜像只有 3.10，pip 路线在容器里基本走不通。
 *    官方现役的 Kimi Code CLI 是单二进制分发（curl install.sh，零运行时依赖），
 *    配置也不再读 OPENAI_BASE_URL，而是 ~/.kimi-code/config.toml。
 *    所以这里改成 script 安装 + 文件配置，既少一层依赖，也不用替用户装 Python。
 */
import type { AICLITool } from '../domain/types.ts';

export const CLI_TOOLS: AICLITool[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    bin: 'claude',
    // 官方原生安装器（npm 路线失败时的兜底）会把二进制放到 ~/.local/bin
    binPaths: ['$HOME/.local/bin/claude', '$HOME/.claude/local/claude'],
    protocol: 'anthropic',
    install: {
      manager: 'npm',
      pkg: '@anthropic-ai/claude-code',
      command: 'npm install -g @anthropic-ai/claude-code',
    },
    // 国内直连 registry.npmjs.org 经常几分钟不动，装到一半超时；
    // 默认源拉不动时自动换镜像重试，不写用户的全局 npm 配置
    mirrorRegistry: 'https://registry.npmmirror.com',
    // npm 整条路失败（没网/权限/依赖树）时的退路：官方原生安装脚本，自带二进制不需要 Node
    fallbackCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    configType: 'env',
    // Claude Code 会读 settings.json 里的 env 和首启开关：
    // 不写它的话，第一次 `claude` 会卡在「选主题 / 登录方式」的交互引导里
    settingsPath: '~/.claude/settings.json',
    requiresRuntime: 'node',
    minRuntime: '18',
    verifyCommand: 'claude --version',
    docsUrl: 'https://claude-zh.cn/guide/getting-started',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    bin: 'codex',
    protocol: 'codex',
    install: {
      manager: 'npm',
      pkg: '@openai/codex',
      command: 'npm install -g @openai/codex',
    },
    configType: 'file',
    configPath: '~/.codex/config.toml',
    requiresRuntime: 'node',
    minRuntime: '22',
    verifyCommand: 'codex --version',
    docsUrl: 'https://github.com/openai/codex',
  },
  {
    id: 'kimi',
    name: 'Kimi Code CLI',
    bin: 'kimi',
    // 官方安装器默认落到 $HOME/.kimi-code/bin，PATH 未刷新时 command -v 找不到
    binPaths: ['$HOME/.kimi-code/bin/kimi', '$HOME/.local/bin/kimi'],
    protocol: 'openai',
    install: {
      manager: 'script',
      pkg: '@moonshot-ai/kimi-code',
      // 官方单二进制安装：自带运行时，不碰容器里的 Node/Python
      command: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    },
    configType: 'file',
    configPath: '~/.kimi-code/config.toml',
    pathEntry: '$HOME/.kimi-code/bin',
    requiresRuntime: 'none',
    verifyCommand: 'kimi --version',
    docsUrl: 'https://github.com/MoonshotAI/kimi-code',
  },
];

export function getTool(id: string): AICLITool | undefined {
  return CLI_TOOLS.find((t) => t.id === id);
}

/** 每个工具需要注入的环境变量模板（{base}/{key}/{model} 由服务层替换） */
export const ENV_TEMPLATES: Record<string, { key: string; value: string }[]> = {
  claude: [
    { key: 'ANTHROPIC_BASE_URL', value: '{base}/anthropic' },
    { key: 'ANTHROPIC_API_KEY', value: '{key}' },
    // Claude Code 默认请求 claude-sonnet-4-5 这类官方模型名。走第三方 Anthropic 兼容
    // 端点时上游不认这些名字，会直接 403；把模型名钉成真实上游支持的即可。
    // 原生 Anthropic 卡不传 model，保持 CLI 自己的模型选择。
    { key: 'ANTHROPIC_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_SMALL_FAST_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_DEFAULT_SONNET_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_DEFAULT_OPUS_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', value: '{model}' },
  ],
  codex: [{ key: 'ANM_API_KEY', value: '{key}' }],
  // Kimi Code CLI 不读环境变量（官方明确说明），凭据只能写 config.toml。
  // 这里保留一份 PATH，让二进制在非交互 shell 里也能找到。
  kimi: [],
};

/**
 * Claude Code auto mode 的服务端安全检查开关。
 *
 * auto mode 会把风险动作交给服务端的安全分类器复核；请求经网关中转时，分类器拿不到
 * 对端（host.docker.internal:8899）的校验信息，claude 一启动就报
 * "Auto mode can't check actions in this session"。置 0 关掉服务端复核、走本地审批提示，
 * CLI 才能正常起来。官方说明：
 * https://code.claude.com/docs/en/permission-modes#server-side-classifier-review
 *
 * 注意这跟网关配置是两码事：网关地址 / Key 仍只写 settings.json，
 * 这里单独维护一个最小 shell 块，只放这一行 export。
 */
export const CLAUDE_AUTO_MODE_KEY = 'CLAUDE_CODE_AUTO_MODE_SERVER';
export const CLAUDE_AUTO_MODE_OFF = '0';

/** Claude 专用 shell 区块：独立标记，不含任何网关地址 / Key */
export function claudeAutoModeBlock(): string {
  return [
    '# >>> ai-node-manager:claude-automode >>>',
    '# 关闭 auto mode 服务端安全检查（经网关中转时该检查无法透传）',
    `export ${CLAUDE_AUTO_MODE_KEY}=${CLAUDE_AUTO_MODE_OFF}`,
    '# <<< ai-node-manager:claude-automode <<<',
  ].join('\n');
}

/** model 为空时，带 {model} 的模板行整条跳过，避免注入空字符串把 CLI 搞坏 */
export function envBlock(toolId: string, base: string, key: string, model?: string | null): string {
  const lines = (ENV_TEMPLATES[toolId] ?? [])
    .filter((t) => !t.value.includes('{model}') || !!model)
    .map(
      (t) =>
        `export ${t.key}="${t.value
          .replaceAll('{base}', base)
          .replaceAll('{key}', key)
          .replaceAll('{model}', model ?? '')}"`,
    );
  const tool = getTool(toolId);
  // 单二进制工具（如 Kimi）装在自己的目录里，需要把该目录并进 PATH
  if (tool?.pathEntry) lines.unshift(`export PATH="${tool.pathEntry}:$PATH"`);
  // 块标记带工具名：各 CLI 独立成块，配一个不会把别的工具的变量冲掉
  return [
    `# >>> ai-node-manager:${toolId} >>>`,
    '# 由 Nexus 自动注入，请勿手动编辑本区块（重新配置会被覆盖）',
    ...lines,
    `# <<< ai-node-manager:${toolId} <<<`,
  ].join('\n');
}

/**
 * Codex 的 config.toml 模板（Responses API → 网关 /codex 端点）。
 * model 由调用方按「实际可用的真实上游」传入；不传则用内置别名 fast。
 */
export function codexConfig(base: string, model = 'fast'): string {
  return `# 由 Nexus 自动生成
model = "${model}"
model_provider = "ai-node-manager"

[model_providers.ai-node-manager]
name = "Nexus Gateway"
base_url = "${base}/codex/v1"
wire_api = "responses"
env_key = "ANM_API_KEY"
`;
}

/**
 * Kimi Code CLI 的 config.toml（TOML，非 JSON）。
 * 官方明确规定：不从 shell 环境变量读凭据，只能写在这里。
 */
export function kimiConfig(base: string, key: string, model = 'kimi-for-coding'): string {
  return `# 由 Nexus 自动生成
# 模型名取自当前填了真实 Key 的上游；换了上游后重新点「配置」即可刷新
default_model = "anm/${model}"

[providers.anm]
type = "openai"
base_url = "${base}/openai/v1"
api_key = "${key}"

[models."anm/${model}"]
provider = "anm"
model = "${model}"
max_context_size = 262144
`;
}

/**
 * 各工具的配置文件内容（file 类型用）。
 * model 为空时退回内置默认名——那种情况下请求只会落到模拟上游，所以调用方应尽量传真实模型名。
 */
export function fileConfigOf(toolId: string, base: string, key: string, model?: string | null): string | null {
  if (toolId === 'codex') return codexConfig(base, model || 'fast');
  if (toolId === 'kimi') return kimiConfig(base, key, model || 'kimi-for-coding');
  return null;
}

/**
 * Claude Code 的 `~/.claude/settings.json`。
 *
 * 两个作用：
 *  1. 免交互：`hasCompletedOnboarding` 置 true，首次 `claude` 不再卡在选主题/登录方式；
 *  2. 配置兜底：settings.json 的 env 由 Claude Code 自己读，不依赖 shell 是否 source 过 .bashrc
 *     （docker exec 非交互执行时 .bashrc 不会加载，只注入环境变量会出现「配了却不生效」）。
 *
 * 已有的用户配置一律保留，只覆盖我们管的键；原生 Anthropic 上游不钉模型名，
 * 需要把上次写入的模型键删掉，否则换了上游还留着旧模型名。
 */
export function mergeClaudeSettings(
  existing: string | null,
  base: string,
  key: string,
  model?: string | null,
): string {
  const MODEL_KEYS = [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  ];
  let obj: Record<string, unknown> = {};
  if (existing) {
    try {
      const parsed = JSON.parse(existing);
      // 只接受对象；数组/标量说明文件已被改坏，直接按空对象重建
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
    } catch {
      obj = {};
    }
  }
  const prevEnv = obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
    ? (obj.env as Record<string, unknown>)
    : {};
  const env: Record<string, string> = {};
  // 用户可能已填了别的厂商的鉴权键（如 ANTHROPIC_AUTH_TOKEN / OPENAI_API_KEY）。
  // 留着会和网关 Key 冲突，Claude Code 用哪个不确定——接入网关时一律清掉。
  const STALE_AUTH = /^(ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL|MOONSHOT_API_KEY)$/;
  for (const [k, v] of Object.entries(prevEnv)) {
    if (typeof v === 'string' && !STALE_AUTH.test(k)) env[k] = v;
  }
  env.ANTHROPIC_BASE_URL = `${base}/anthropic`;
  env.ANTHROPIC_API_KEY = key;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  // 同上：非交互 docker exec / 不读 .bashrc 的场景也要能关掉服务端安全检查，
  // 所以 settings.json 的 env 里再放一份，和 shell 块互为兜底（值必须一致）
  env[CLAUDE_AUTO_MODE_KEY] = CLAUDE_AUTO_MODE_OFF;
  if (model) for (const k of MODEL_KEYS) env[k] = model;
  else for (const k of MODEL_KEYS) delete env[k];

  const next: Record<string, unknown> = { ...obj, env };
  next.hasCompletedOnboarding = true;
  if (next.includeCoAuthoredBy === undefined) next.includeCoAuthoredBy = false;
  return `${JSON.stringify(next, null, 2)}\n`;
}

/**
 * npm 平台裁剪参数（--os/--cpu/--libc）。
 *
 * claude-code、codex 这类包把每个平台的二进制都声明成可选依赖。不裁剪的话，
 * npm 会把 darwin / win32 / musl 全下一遍：实测 claude-code 要拉 600MB+、装 5 分钟以上；
 * 只装当前平台后是 235MB 左右，几十秒就完事。容器一定是 linux，只需按架构和 libc 裁剪。
 *
 * 这几个参数要 npm >= 10（旧版会当成未知参数报错），所以按实际版本决定给不给。
 */
export function npmPlatformArgs(npmVersion: string | null, arch: string | null, libc: string | null): string {
  const major = Number((npmVersion ?? '').match(/^(\d+)/)?.[1] ?? 0);
  if (major < 10) return '';
  const cpu =
    arch === 'aarch64' || arch === 'arm64' ? 'arm64' : arch === 'x86_64' || arch === 'amd64' ? 'x64' : null;
  if (!cpu) return '';
  return ` --os=linux --cpu=${cpu} --libc=${libc === 'musl' ? 'musl' : 'glibc'}`;
}

/**
 * 一次性探测脚本：输出三类行，兼容 busybox / bash / dash
 *   ANM|bin|path       —— 可执行文件位置（parseProbe 只看这个）
 *   ANMV|name|version  —— 运行时版本，用于判断能否装得动
 *   ANMO|key|value     —— 环境信息（发行版 / 包管理器 / 是否 root）
 */
export function buildProbeScript(): string {
  // 各工具声明的额外安装路径（单二进制工具常装在自己的目录里，PATH 未刷新时找不到）
  const extraPaths = [...new Set(CLI_TOOLS.flatMap((t) => t.binPaths ?? []))];
  return [
    'for b in claude codex kimi node npm python3 pip3 pip uv base64 awk curl wget; do',
    '  p="$(command -v "$b" 2>/dev/null || true)"',
    '  echo "ANM|$b|$p"',
    'done',
    // 只有文件真实存在时才补一行，避免把已探测到的有效路径覆盖成空
    'for p in ' + extraPaths.map((p) => `"${p}"`).join(' ') + '; do',
    '  if [ -x "$p" ]; then echo "ANM|$(basename "$p")|$p"; fi',
    'done',
    'if [ "$(uname -s)" = "Linux" ]; then',
    '  . /etc/os-release 2>/dev/null || true',
    '  echo "ANMO|os|${ID:-unknown}"',
    '  for m in apt-get apk dnf yum microdnf zypper; do',
    '    if command -v "$m" >/dev/null 2>&1; then echo "ANMO|pkg|$m"; break; fi',
    '  done',
    '  echo "ANMO|arch|$(uname -m)"',
    '  echo "ANMO|uid|$(id -u 2>/dev/null || echo "?")"',
    '  if [ -f /lib/libc.musl-x86_64.so.1 ] || [ -f /lib/libc.musl-aarch64.so.1 ]; then echo "ANMO|libc|musl"; else echo "ANMO|libc|glibc"; fi',
    'fi',
    'echo "ANMV|node|$(node -v 2>/dev/null || true)"',
    'echo "ANMV|npm|$(npm -v 2>/dev/null || true)"',
    'echo "ANMV|python3|$(python3 -V 2>&1 | head -1 || true)"',
  ].join('\n');
}

export const PROBE_SCRIPT = buildProbeScript();

export interface RuntimeVersions {
  node: string | null;
  npm: string | null;
  python3: string | null;
}

export interface HostInfo {
  os: string | null;
  pkg: string | null;
  arch: string | null;
  uid: string | null;
  libc: string | null;
}

export interface ProbeResult {
  installed: boolean;
  binPath: string | null;
  runtimes: Record<string, string | null>;
  runtimeVersions: RuntimeVersions;
  host: HostInfo;
  configRaw: string | null;
  configMatchesGateway: boolean;
}

/**
 * 从 "v20.18.0" / "Python 3.10.12" / "10.8.2" / "22" 里抠出 [主, 次]。
 * 次版本缺省按 0 处理——否则 minRuntime 写成 "22" 时会匹配失败，
 * 被误判成「已满足」，从而跳过本该进行的补装。
 */
export function versionPair(raw: string | null | undefined): [number, number] | null {
  if (!raw) return null;
  const m = raw.match(/(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/** 判断实际版本是否满足最低要求（"22.19" 之类） */
export function versionAtLeast(raw: string | null | undefined, min: string | undefined): boolean {
  if (!min) return true;
  const have = versionPair(raw);
  if (!have) return false;
  const want = versionPair(min);
  if (!want) return true;
  if (have[0] !== want[0]) return have[0] > want[0];
  return have[1] >= want[1];
}

export function parseProbe(tool: AICLITool, raw: string, configRaw: string | null, base: string): ProbeResult {
  const bins: Record<string, string | null> = {};
  const versions: RuntimeVersions = { node: null, npm: null, python3: null };
  const host: HostInfo = { os: null, pkg: null, arch: null, uid: null, libc: null };

  for (const line of raw.split('\n')) {
    const text = line.trim();
    const bin = text.match(/^ANM\|([^|]+)\|(.*)$/);
    if (bin) {
      const value = bin[2].trim() || null;
      // 只保留非空值，避免兜底循环把已探测到的路径覆盖掉
      if (value) bins[bin[1]] = value;
      else if (!(bin[1] in bins)) bins[bin[1]] = null;
      continue;
    }
    const ver = text.match(/^ANMV\|([^|]+)\|(.*)$/);
    if (ver && ver[2].trim()) {
      const name = ver[1] as keyof RuntimeVersions;
      if (name in versions) versions[name] = ver[2].trim();
      continue;
    }
    const meta = text.match(/^ANMO\|([^|]+)\|(.*)$/);
    if (meta) {
      const key = meta[1] as keyof HostInfo;
      if (key in host) host[key] = meta[2].trim() || null;
    }
  }

  const binPath = bins[tool.bin] ?? null;
  // 网关地址是最基本的判据：配置文件/环境块里出现了它，说明确实被我们接管了。
  // Key 的形态有两种：多数工具直接内联 nm_ 开头的虚拟 Key，
  // Codex 则是 env_key 指向环境变量（Key 本体在 .bashrc 块里），两种都算数。
  const configMatchesGateway =
    !!base &&
    !!configRaw &&
    configRaw.includes(base) &&
    (configRaw.includes('nm_') || configRaw.includes('env_key'));
  const pip = bins.pip3 ?? bins.pip ?? null;

  return {
    installed: !!binPath,
    binPath,
    runtimes: {
      node: bins.node ?? null,
      npm: bins.npm ?? null,
      python3: bins.python3 ?? null,
      pip,
      uv: bins.uv ?? null,
    },
    runtimeVersions: versions,
    host,
    configRaw,
    configMatchesGateway,
  };
}
