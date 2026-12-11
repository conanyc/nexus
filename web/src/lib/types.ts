/** Domain types agreed with the backend (a subset mirroring server/src/domain/types.ts) */

export type CliStatus = 'unknown' | 'not_installed' | 'installed' | 'configured' | 'ready';

export interface AnmNode {
  id: string;
  name: string;
  type: 'local' | 'remote';
  host: string;
  status: 'online' | 'offline';
  dockerVersion?: string;
  lastSeenAt: string;
}

export interface AnmContainer {
  id: string;
  name: string;
  image: string;
  nodeId: string;
  /** docker = container; windows-local = the Windows host running this software */
  nodeKind?: 'docker' | 'windows-local';
  status: 'running' | 'exited' | 'dead' | 'created' | 'paused';
  managed: boolean;
  cliTool: string | null;
  cliStatus: CliStatus;
  virtualKey: string | null;
  gatewayConfigured: boolean;
  matchedBy: string | null;
  lastProbeAt: string | null;
  /** Container-level model overrides: real model names per CLI; empty means use the provider's default model */
  modelOverrides?: Partial<Record<'claude' | 'codex' | 'kimi' | 'dsh-tui' | 'workbuddy', string>>;
  createdAt: string;
}

export type Currency = 'USD' | 'CNY';

export interface ModelAlias {
  id?: number;
  providerId: string;
  alias: string;
  realModel: string;
  inputPrice: number;
  outputPrice: number;
  currency: Currency;
}

/** Upstream endpoint capability (mapping to the inbound codex protocol: codex ↔ responses) */
export type EndpointProtocol = 'anthropic' | 'openai' | 'responses';

export interface ProviderEndpoint {
  protocol: EndpointProtocol;
  baseUrl: string;
  label: string;
  note?: string;
  /** Path joining: v1 = append /v1/...; bare = baseUrl is already a complete prefix (Qianfan plan addresses) */
  pathStyle?: 'v1' | 'bare';
  /** Auth header: auto = choose one by protocol; both = send x-api-key and Bearer together */
  authStyle?: 'auto' | 'both';
}

export interface ModelProvider {
  id: string;
  name: string;
  kind: 'anthropic' | 'openai';
  baseUrl: string;
  /** All endpoints this Key can drive, at least one */
  endpoints: ProviderEndpoint[];
  keyScope: 'general' | 'plan';
  /** Built-in preset identifier, null for custom providers */
  presetKey: string | null;
  /** This provider's default real model name; used when a container does not specify one */
  defaultModel?: string | null;
  hasKey: boolean;
  simulated: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  aliases: ModelAlias[];
}

export interface ActivityEvent {
  id: number;
  ts: string;
  level: 'info' | 'success' | 'warn' | 'error';
  kind: string;
  message: string;
  container_id?: string | null;
}

export interface GatewayRequestLog {
  id: string;
  ts: string;
  containerName: string;
  cliTool: string;
  protocol: string;
  model: string;
  provider: string;
  status: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  /** false = no usable pricing for this model, cost is indicative only */
  priced: boolean;
  simulated: boolean;
  streamed: boolean;
}

export interface GatewayInfo {
  running: boolean;
  host: string;
  port: number;
  publicHost: string;
  startedAt: string | null;
  requestCount: number;
  endpoints: { protocol: string; path: string; cli: string; note: string }[];
  requests?: GatewayRequestLog[];
}

export interface UsageSummary {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  avgLatency: number;
  containers: number;
  errors: number;
}

export interface UsagePoint {
  bucket: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cost: number;
}

export interface UsageBreakdownRow {
  key: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cost: number;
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

export interface Settings {
  keywords: string[];
  apiPort: number;
  gatewayPort: number;
  gatewayBind: string;
  publicHost: string;
  autoProbe: boolean;
  installOverrides: Record<string, string>;
  usdCnyRate: number;
  theme: 'light' | 'dark' | 'system';
  language: 'zh' | 'en';
  launchAtStartup: boolean;
  startMinimized: boolean;
  dataDir?: string;
}

export interface PresetModel {
  id: string;
  label: string;
  context: string;
  input?: number;
  output?: number;
  note?: string;
}

export interface ProviderPreset {
  key: string;
  /** Owning vendor; the UI groups multiple plans into one card based on this */
  vendor: string;
  name: string;
  kind: 'anthropic' | 'openai';
  baseUrl: string;
  endpoints: ProviderEndpoint[];
  keyScope: 'general' | 'plan';
  keyScopeNote?: string;
  docsUrl: string;
  currency: Currency;
  keyPlaceholder: string;
  hint?: string;
  /** Key shape detection: a match means this Key belongs to a different plan */
  keyCrossHints?: KeyCrossHint[];
  models: PresetModel[];
}

export interface KeyCrossHint {
  /** Regex string */
  pattern: string;
  suggestPreset: string;
  message: string;
}

export interface ProbeEntry {
  tool: string;
  result: {
    installed: boolean;
    binPath: string | null;
    runtimes: Record<string, string | null>;
    configRaw: string | null;
    configMatchesGateway: boolean;
  };
}

/** Project-level WorkBuddy model file (one per project WorkBuddy has opened) */
export interface WorkbuddyProjectProbe {
  /** Project root */
  root: string;
  /** Data directory inside the project: .workbuddy or .codebuddy */
  dirName: string;
  /** Absolute path of the project's models.json */
  file: string;
  models: number;
  managed: number;
  /** File content with real Keys masked */
  configRaw: string | null;
}

export interface ProbeResponse {
  tools: ProbeEntry[];
  primary: string | null;
  status: CliStatus;
  workbuddyProjects?: WorkbuddyProjectProbe[];
}

export interface JobStep {
  label: string;
  status: 'pending' | 'running' | 'success' | 'error' | 'skipped';
  detail?: string;
}

export interface Job {
  id: string;
  kind: string;
  title: string;
  containerId: string;
  tool: string;
  status: 'running' | 'success' | 'error';
  steps: JobStep[];
  output: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface Overview {
  node: AnmNode;
  platform: string;
  containers: AnmContainer[];
  providers: ModelProvider[];
  gateway: GatewayInfo;
  jobs: Job[];
  usage: {
    h24: UsageSummary;
    d7: UsageSummary;
    series: { bucket: string; points: UsagePoint[] };
    byContainer: UsageBreakdownRow[];
    byModel: UsageBreakdownRow[];
  };
  activity: ActivityEvent[];
  managedCount: number;
  readyCount: number;
}
