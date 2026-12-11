/**
 * Domain models (correspond to the data model in chapter 6 of the design doc)
 * All use readonly + plain data, to make the contract easy to share between frontend and backend.
 */

export type NodeType = 'local' | 'remote';
export type NodeStatus = 'online' | 'offline';

export interface AnmNode {
  id: string;
  name: string;
  type: NodeType;
  /** Docker Host address (npipe / unix socket for local) */
  host: string;
  status: NodeStatus;
  dockerVersion?: string;
  lastSeenAt: string;
}

export type ContainerStatus = 'running' | 'exited' | 'dead' | 'created' | 'paused';

/**
 * Node kinds. Local Windows and Docker containers share the containers table and CLI lifecycle interface,
 * with nodeKind routing to the appropriate execution backend (docker exec / PowerShell).
 */
export type NodeKind = 'docker' | 'windows-local';

/** CLI state machine: unknown → not_installed | installed → configured → ready */
export type CliStatus = 'unknown' | 'not_installed' | 'installed' | 'configured' | 'ready';

export interface AnmContainer {
  id: string;
  name: string;
  image: string;
  nodeId: string;
  /** docker = container; windows-local = the Windows host running this software */
  nodeKind?: NodeKind;
  status: ContainerStatus;
  managed: boolean;
  cliTool: string | null;
  cliStatus: CliStatus;
  virtualKey: string | null;
  gatewayConfigured: boolean;
  createdAt: string;
  lastProbeAt: string | null;
  /** The management rule that matched (keyword / manual) */
  matchedBy: string | null;
  /**
   * Container-level model override: real model name per CLI, e.g.
   * { claude: 'qianfan-code-latest', kimi: 'ernie-5.5-flash-preview' }.
   * An empty value means use the default model of the provider selected for that CLI (provider.defaultModel).
   */
  modelOverrides: Partial<Record<CliToolId, string>>;
}

export type Protocol = 'anthropic' | 'openai' | 'codex';

/** Managed clients. workbuddy is local-only: it reads ~/.workbuddy/models.json, not container env/config. */
export type CliToolId = 'claude' | 'codex' | 'kimi' | 'dsh-tui' | 'workbuddy';

/**
 * Upstream endpoint capability. Inbound codex requests require the upstream to have the responses capability;
 * the two names differ, and the gateway converts between them via endpointProtocolOf().
 */
export type EndpointProtocol = 'anthropic' | 'openai' | 'responses';

/** A connectable endpoint: a single vendor may have several in parallel, sharing the same Key */
export interface ProviderEndpoint {
  protocol: EndpointProtocol;
  baseUrl: string;
  label: string;
  note?: string;
  /**
   * Path join style.
   *   v1 (default) — following the OpenAI/Anthropic convention, append /v1/... after baseUrl; if baseUrl already has
   *                  a version segment (/v2, /v1beta), automatically drop the version segment from path.
   *   bare         — baseUrl itself is already the full prefix, so drop /v1 from path.
   *                  Qianfan plan URLs are like this: /v2/coding/chat/completions (no v1).
   */
  pathStyle?: 'v1' | 'bare';
  /**
   * Auth header style.
   *   auto (default) — send x-api-key for the anthropic protocol, Authorization: Bearer for the others.
   *   both           — send both. Domestic vendors' anthropic endpoints accept both styles;
   *                    Claude Code uses Bearer via ANTHROPIC_AUTH_TOKEN, so sending both covers both cases.
   */
  authStyle?: 'auto' | 'both';
}

export interface AICLITool {
  id: CliToolId;
  name: string;
  bin: string;
  /** Extra probe paths (used when the installer puts binaries in a non-PATH directory; supports $HOME expansion) */
  binPaths?: string[];
  protocol: Protocol;
  /**
   * Install method:
   *   npm / pip — via a package manager, requires the corresponding runtime
   *   script    — official single-file install script, bundles its own binary, requires no runtime
   */
  install: { manager: 'npm' | 'pip' | 'script'; pkg: string; command: string };
  /**
   * Scope: all = both Windows host and Docker containers; local = Windows host only.
   * WorkBuddy ships with the desktop app and has no in-container presence, so it is local-only.
   */
  scope?: 'all' | 'local';
  /**
   * Whether Nexus can install it. WorkBuddy is delivered by its own installer; our only job is to take over
   * its custom model config, so the UI swaps "install" for a short instruction.
   */
  installable?: boolean;
  /**
   * A config that holds one entry per model (WorkBuddy models.json) cannot be pinned to a single
   * node-level model override; the UI hides the model dropdown for such clients.
   */
  perEntryModel?: boolean;
  /**
   * Fallback mirror when npm's official registry is unreachable (for faster access in China).
   * Only appended automatically when manager=npm and the main command doesn't specify --registry.
   * Never written into the user's global npm config: the last route pins it through a throwaway userconfig instead.
   */
  mirrorRegistry?: string;
  /** Fallback command if the primary install route fails entirely (e.g. the official native install script, which bundles its own binary and doesn't depend on Node) */
  fallbackCommand?: string;
  /** Same fallback for the Windows host, where the shell is PowerShell rather than bash */
  fallbackCommandWindows?: string;
  configType: 'env' | 'file';
  configPath?: string;
  /**
   * JSON settings file to merge into (Claude Code's ~/.claude/settings.json).
   * Independent of configType: Claude uses env injection, but settings.json still needs onboarding and similar switches filled in.
   */
  settingsPath?: string;
  /** Directory to add to PATH after install (supports $HOME expansion) */
  pathEntry?: string;
  /** Required runtime; none means zero runtime dependencies (single-binary distribution) */
  requiresRuntime: 'node' | 'python' | 'none';
  /** Minimum runtime version, e.g. "22.19"; below it, auto-install/upgrade is triggered */
  minRuntime?: string;
  /** Post-install self-check command; exit code 0 means executable */
  verifyCommand?: string;
  docsUrl: string;
}

export interface ModelAlias {
  id?: number;
  providerId: string;
  alias: string;
  realModel: string;
  /** Price per million Tokens; unit is given by currency */
  inputPrice: number;
  outputPrice: number;
  /** Pricing currency: USD is accounted directly, CNY is converted at the rate in settings */
  currency: 'USD' | 'CNY';
}

export interface ModelProvider {
  id: string;
  name: string;
  /** Primary protocol, decides the default auth header; whether a request type is actually accepted depends on endpoints */
  kind: 'anthropic' | 'openai';
  /** Primary endpoint URL (= endpoints[0].baseUrl), kept for reverse lookup by URL */
  baseUrl: string;
  /** Which upstream endpoints this Key can drive (protocol + URL), at least one */
  endpoints: ProviderEndpoint[];
  /** Key scope: general = pay-as-you-go, plan = plan/member-only */
  keyScope: 'general' | 'plan';
  /** Built-in preset identifier (deepseek / qianfan / …), empty for custom providers */
  presetKey: string | null;
  /** The provider's default real model name; pinned by default when a container connects, falls back to the first alias if empty */
  defaultModel: string | null;
  /** Whether a real Key exists (plaintext is never returned to the frontend) */
  hasKey: boolean;
  /** Mock upstream: no real Key required, used for integration testing and demos */
  simulated: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  aliases: ModelAlias[];
}

export interface UsageRecord {
  id: number;
  ts: string;
  containerId: string;
  containerName: string;
  virtualKey: string;
  cliTool: string;
  model: string;
  providerId: string;
  endpoint: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  statusCode: number;
  estimatedCost: number;
  streamed: boolean;
}

export interface ActivityEvent {
  id: number;
  ts: string;
  level: 'info' | 'success' | 'warn' | 'error';
  kind: string;
  message: string;
  containerId?: string | null;
}

export interface GatewayStatus {
  running: boolean;
  host: string;
  port: number;
  publicHost: string;
  startedAt: string | null;
  requestCount: number;
  endpoints: { protocol: Protocol; path: string; cli: string; note: string }[];
}

export interface Settings {
  /** Management keywords (a container name or image name containing one is automatically brought under management) */
  keywords: string[];
  apiPort: number;
  gatewayPort: number;
  gatewayBind: string;
  /** Hostname used by the container to reach the gateway (Docker Desktop: host.docker.internal) */
  publicHost: string;
  /** Auto-probe newly managed containers */
  autoProbe: boolean;
  /** Per-CLI install command override (leave empty to use the catalog default) */
  installOverrides: Record<string, string>;
  /** How many CNY one USD is worth: USD-priced models are converted to CNY for accounting at this rate (default 7.1) */
  usdCnyRate: number;
  /** UI theme: light / dark / follow system */
  theme: 'light' | 'dark' | 'system';
  /** UI language */
  language: 'zh' | 'en';
  /** Launch at startup (takes effect in the Electron desktop app; the server only persists it) */
  launchAtStartup: boolean;
  /** Minimize to tray on startup */
  startMinimized: boolean;
  /** Built-in providers already auto-seeded, to prevent them from reappearing after the user deletes them */
  seededPresets: string[];
  /**
   * Refresh revision for built-in endpoints. After endpoint URLs / join styles in presets change (e.g. a Qianfan plan URL
   * is confirmed not to include v1), the endpoints JSON in old databases stays at the old value; this revision triggers one refresh.
   */
  endpointsRev: number;
}
