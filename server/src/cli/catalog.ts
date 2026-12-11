/**
 * AI CLI tool catalog (design doc 4.3 / 6.3).
 * installCommand can be overridden in settings to accommodate different distributions or offline mirrors.
 *
 * Real-world constraints on install methods (verified 2026-11):
 *  - Claude Code / Codex use npm and need Node.
 *  - Kimi's Python package `kimi-cli` has been officially archived (PyPI says no longer maintained)
 *    and requires Python >= 3.12, while common base images only have 3.10, so the pip route basically does not work in containers.
 *    The officially active Kimi Code CLI is a single-binary distribution (curl install.sh, zero runtime dependencies),
 *    and its config no longer reads OPENAI_BASE_URL but ~/.kimi-code/config.toml.
 *    So we switch to script install + file config here: one less dependency layer, and no need to install Python for the user.
 */
import type { AICLITool } from '../domain/types.ts';

/**
 * DSH runtime version that dsh-TUI can actually run.
 *
 * dsh-tui 0.20.2 gates its `dsh` adapter on a hardcoded set of runtime versions
 * (cli/adapters/dsh/index.mjs: `new Set([...])`), and that gate is narrower than the package's own
 * peerDependencies: the set stops at 0.2.1-rc.5 while the peer range already lists 0.2.2-rc.5.
 * Installing both at @latest therefore pulls DSH 0.2.2-rc.5 and the first run dies with
 * `ADAPTER_UNAVAILABLE: This adapter validates DSH 0.2.0-rc.2, 0.2.1-rc.2 … 0.2.1-rc.5`.
 * So the runtime is pinned to the newest version inside the gate.
 *
 * Bump this when the upstream gate widens — verify against that Set, not against the peer range.
 */
export const DSH_RUNTIME_PIN = '0.2.1-rc.5';

export const CLI_TOOLS: AICLITool[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    bin: 'claude',
    // The official native installer (fallback when the npm route fails) puts the binary in ~/.local/bin
    binPaths: ['$HOME/.local/bin/claude', '$HOME/.claude/local/claude'],
    protocol: 'anthropic',
    install: {
      manager: 'npm',
      pkg: '@anthropic-ai/claude-code',
      command: 'npm install -g @anthropic-ai/claude-code',
    },
    // Direct connections to registry.npmjs.org from China often stall for minutes and time out mid-install;
    // when the default registry cannot be reached, automatically retry with a mirror, without writing the user's global npm config
    mirrorRegistry: 'https://registry.npmmirror.com',
    // Last resort when the whole npm route fails (no network / permissions / dependency tree): the official native install script, which bundles the binary and needs no Node
    fallbackCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    fallbackCommandWindows: 'irm https://claude.ai/install.ps1 | iex',
    configType: 'env',
    // Claude Code reads the env and first-run switches in settings.json:
    // without it, the first `claude` run gets stuck in the interactive onboarding for "theme / login method"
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
    // Same npm-registry problem as Claude Code: metadata answers, tarballs crawl (see npm-source.ts)
    mirrorRegistry: 'https://registry.npmmirror.com',
    docsUrl: 'https://github.com/openai/codex',
  },
  {
    id: 'kimi',
    name: 'Kimi Code CLI',
    bin: 'kimi',
    // The official installer defaults to $HOME/.kimi-code/bin; when PATH is not refreshed, command -v cannot find it
    binPaths: ['$HOME/.kimi-code/bin/kimi', '$HOME/.local/bin/kimi'],
    protocol: 'openai',
    install: {
      manager: 'script',
      pkg: '@moonshot-ai/kimi-code',
      // Official single-binary install: bundles its runtime, does not touch Node/Python in the container
      command: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    },
    configType: 'file',
    configPath: '~/.kimi-code/config.toml',
    pathEntry: '$HOME/.kimi-code/bin',
    requiresRuntime: 'none',
    verifyCommand: 'kimi --version',
    docsUrl: 'https://github.com/MoonshotAI/kimi-code',
  },
  {
    id: 'dsh-tui',
    name: 'dsh-TUI',
    // The npm package exposes both `dsh-tui` and the short alias `dst`; either resolves to the same binary
    bin: 'dsh-tui',
    binPaths: ['$HOME/.local/bin/dst'],
    protocol: 'openai',
    install: {
      manager: 'npm',
      // Two packages: the harness runtime and the terminal front end. Both are required for the TUI to start.
      // The TUI must carry an explicit `@latest` tag: the harness publishes prereleases only, and a bare package
      // name resolves to `*`, which semver refuses to match against a prerelease version (ETARGET).
      pkg: '@deepseek-harness-tui/dsh-tui@latest',
      // pnpm is the third package: the first `dsh-tui update` bootstraps its profile through `dsh plugin`,
      // which forwards the install to pnpm and refuses to start without it ("首次安装需要 pnpm").
      command: `npm install -g @deepseek-ai/dsh@${DSH_RUNTIME_PIN} @deepseek-harness-tui/dsh-tui@latest pnpm`,
    },
    mirrorRegistry: 'https://registry.npmmirror.com',
    // File type, but not a file we own: the provider route is spliced into the user's profile patch layer
    // (see dshtui.ts). DSH_HOME can relocate that directory, so the concrete path is resolved per channel.
    configType: 'file',
    configPath: '~/.dsh/profiles/dsh-tui/cordis.patch.yml',
    requiresRuntime: 'node',
    // Effective floor: the TUI itself accepts ^22.19 || >=24, but the harness runtime it depends on
    // (`@deepseek-ai/dsh`) declares >=24.9.0, so 22.x would install and then fail to start
    minRuntime: '24.9',
    verifyCommand: 'dsh-tui --version',
    docsUrl: 'https://github.com/ccch1mneyyy/dsh-TUI',
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    // Not an executable we probe: this tool's probe line reports the custom model config file,
    // because what Nexus manages here is ~/.workbuddy/models.json rather than a binary.
    bin: 'workbuddy',
    protocol: 'openai',
    install: { manager: 'script', pkg: '', command: '' },
    scope: 'local',
    installable: false,
    perEntryModel: true,
    configType: 'file',
    configPath: '~/.workbuddy/models.json',
    requiresRuntime: 'none',
    docsUrl: 'https://www.workbuddy.cn/docs/workbuddy/Overview',
  },
];

/** Tools available inside containers; local-only clients (WorkBuddy) are excluded from container probe/config */
export const CONTAINER_TOOLS: AICLITool[] = CLI_TOOLS.filter((t) => t.scope !== 'local');

export function getTool(id: string): AICLITool | undefined {
  return CLI_TOOLS.find((t) => t.id === id);
}

/** Guard used by container routes: refuse a local-only client instead of writing a config that can never work */
export function isLocalOnlyTool(id: string): boolean {
  return getTool(id)?.scope === 'local';
}

/** Environment variable templates to inject for each tool ({base}/{key}/{model} are replaced by the service layer) */
export const ENV_TEMPLATES: Record<string, { key: string; value: string }[]> = {
  claude: [
    { key: 'ANTHROPIC_BASE_URL', value: '{base}/anthropic' },
    { key: 'ANTHROPIC_API_KEY', value: '{key}' },
    // Claude Code by default requests official model names like claude-sonnet-4-5. When going through a third-party Anthropic-compatible
    // endpoint, the upstream does not recognize these names and returns 403; just pin the model name to one the real upstream supports.
    // Native Anthropic cards do not pass model, keeping the CLI's own model selection.
    { key: 'ANTHROPIC_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_SMALL_FAST_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_DEFAULT_SONNET_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_DEFAULT_OPUS_MODEL', value: '{model}' },
    { key: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', value: '{model}' },
  ],
  codex: [{ key: 'ANM_API_KEY', value: '{key}' }],
  // Kimi Code CLI does not read environment variables (officially stated), so credentials can only go in config.toml.
  // Keep a PATH entry here so the binary can still be found in non-interactive shells.
  kimi: [],
  // dsh-TUI reads its route from the profile patch layer, not from the environment
  'dsh-tui': [],
};

/**
 * Switch for Claude Code auto mode's server-side safety check.
 *
 * auto mode delegates risky actions to a server-side safety classifier for review; when requests are relayed through the gateway, the classifier cannot obtain
 * verification info from the peer (host.docker.internal:8899), and claude reports
 * "Auto mode can't check actions in this session" as soon as it starts. Setting it to 0 disables server-side review and uses local approval prompts,
 * so the CLI can start normally. Official docs:
 * https://code.claude.com/docs/en/permission-modes#server-side-classifier-review
 *
 * Note this is a separate matter from gateway config: the gateway address / Key are still written only to settings.json,
 * while here we maintain a minimal shell block with just this one export line.
 */
export const CLAUDE_AUTO_MODE_KEY = 'CLAUDE_CODE_AUTO_MODE_SERVER';
export const CLAUDE_AUTO_MODE_OFF = '0';

/** Claude-only shell block: separate marker, contains no gateway address / Key */
export function claudeAutoModeBlock(): string {
  return [
    '# >>> ai-node-manager:claude-automode >>>',
    '# 关闭 auto mode 服务端安全检查（经网关中转时该检查无法透传）',
    `export ${CLAUDE_AUTO_MODE_KEY}=${CLAUDE_AUTO_MODE_OFF}`,
    '# <<< ai-node-manager:claude-automode <<<',
  ].join('\n');
}

/** When model is empty, skip entire template lines containing {model}, to avoid breaking the CLI by injecting empty strings */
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
  // Single-binary tools (such as Kimi) install into their own directory, which needs to be merged into PATH
  if (tool?.pathEntry) lines.unshift(`export PATH="${tool.pathEntry}:$PATH"`);
  // Block markers include the tool name: each CLI gets its own block, so one cannot overwrite another tool's variables
  return [
    `# >>> ai-node-manager:${toolId} >>>`,
    '# 由 Nexus 自动注入，请勿手动编辑本区块（重新配置会被覆盖）',
    ...lines,
    `# <<< ai-node-manager:${toolId} <<<`,
  ].join('\n');
}

/**
 * Codex config.toml template (Responses API → gateway /codex endpoint).
 * model is passed by the caller based on the actually available real upstream; if omitted, the built-in alias fast is used.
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
 * Kimi Code CLI's config.toml (TOML, not JSON).
 * Officially stated: credentials are not read from shell environment variables and can only be written here.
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
 * Config file contents for each tool (used by the file type).
 * When model is empty, fall back to the built-in default name — in that case requests only reach a simulated upstream, so callers should pass a real model name whenever possible.
 */
export function fileConfigOf(toolId: string, base: string, key: string, model?: string | null): string | null {
  if (toolId === 'codex') return codexConfig(base, model || 'fast');
  if (toolId === 'kimi') return kimiConfig(base, key, model || 'kimi-for-coding');
  return null;
}

/**
 * Claude Code's `~/.claude/settings.json`.
 *
 * Two purposes:
 *  1. Non-interactive: set `hasCompletedOnboarding` to true so the first `claude` run no longer gets stuck on theme/login onboarding;
 *  2. Config fallback: settings.json's env is read by Claude Code itself, independent of whether the shell sourced .bashrc
 *     (non-interactive docker exec does not load .bashrc, so injecting only environment variables would mean "configured but not effective").
 *
 * Preserve all existing user config and only overwrite the keys we manage; native Anthropic upstreams do not pin a model name,
 * so the model keys written last time must be deleted, otherwise an old model name would remain after switching upstreams.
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
      // Only accept an object; an array/scalar means the file is corrupted, so rebuild from an empty object
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
    } catch {
      obj = {};
    }
  }
  const prevEnv = obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
    ? (obj.env as Record<string, unknown>)
    : {};
  const env: Record<string, string> = {};
  // The user may have filled in auth keys for another provider (e.g. ANTHROPIC_AUTH_TOKEN / OPENAI_API_KEY).
  // Keeping them would conflict with the gateway Key and it is unclear which one Claude Code uses — always clear them when connecting to the gateway.
  const STALE_AUTH = /^(ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL|MOONSHOT_API_KEY)$/;
  for (const [k, v] of Object.entries(prevEnv)) {
    if (typeof v === 'string' && !STALE_AUTH.test(k)) env[k] = v;
  }
  env.ANTHROPIC_BASE_URL = `${base}/anthropic`;
  env.ANTHROPIC_API_KEY = key;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  // Same as above: the server-side safety check must also be disable-able in non-interactive docker exec / no-.bashrc scenarios,
  // so put a copy in settings.json's env as a mutual fallback with the shell block (values must match)
  env[CLAUDE_AUTO_MODE_KEY] = CLAUDE_AUTO_MODE_OFF;
  if (model) for (const k of MODEL_KEYS) env[k] = model;
  else for (const k of MODEL_KEYS) delete env[k];

  const next: Record<string, unknown> = { ...obj, env };
  next.hasCompletedOnboarding = true;
  if (next.includeCoAuthoredBy === undefined) next.includeCoAuthoredBy = false;
  return `${JSON.stringify(next, null, 2)}\n`;
}

/**
 * npm platform pruning arguments (--os/--cpu/--libc).
 *
 * Packages like claude-code and codex declare every platform's binary as an optional dependency. Without pruning,
 * npm downloads darwin / win32 / musl all at once: tests showed claude-code pulls 600MB+ and takes over 5 minutes to install;
 * installing only the current platform brings it to about 235MB and finishes in tens of seconds. Containers are always linux, so only prune by architecture and libc.
 *
 * These arguments require npm >= 10 (older versions report them as unknown arguments), so decide whether to pass them based on the actual version.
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
 * One-shot probe script: outputs three kinds of lines, compatible with busybox / bash / dash
 *   ANM|bin|path       —— executable location (parseProbe only looks at this)
 *   ANMV|name|version  —— runtime version, used to decide whether an install is feasible
 *   ANMO|key|value     —— environment info (distribution / package manager / whether root)
 */
export function buildProbeScript(): string {
  // Extra install paths declared by tools (single-binary tools often install into their own directory and are not found when PATH is not refreshed)
  const extraPaths = [...new Set(CLI_TOOLS.flatMap((t) => t.binPaths ?? []))];
  return [
    'for b in claude codex kimi dsh-tui dst node npm python3 pip3 pip uv base64 awk curl wget; do',
    '  p="$(command -v "$b" 2>/dev/null || true)"',
    '  echo "ANM|$b|$p"',
    'done',
    // Only add a line when the file actually exists, to avoid overwriting an already-detected valid path with an empty one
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
 * Extract [major, minor] from "v20.18.0" / "Python 3.10.12" / "10.8.2" / "22".
 * A missing minor version is treated as 0 — otherwise minRuntime written as "22" would fail to match,
 * be misjudged as "satisfied", and skip an install that should have been performed.
 */
export function versionPair(raw: string | null | undefined): [number, number] | null {
  if (!raw) return null;
  const m = raw.match(/(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/** Check whether the actual version meets the minimum requirement (such as "22.19") */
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
      // Keep only non-empty values, to avoid the fallback loop overwriting already-detected paths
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
  // The gateway address is the most basic criterion: if it appears in the config file / environment block, it was indeed taken over by us.
  // There are two forms of Key: most tools inline a virtual key starting with nm_,
  // while Codex uses env_key pointing to an environment variable (the Key itself is in the .bashrc block); both count.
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
