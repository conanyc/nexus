/** 与后端约定的领域类型（镜像 server/src/domain/types.ts 的子集） */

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
  /** docker = 容器；windows-local = 运行本软件的 Windows 宿主机 */
  nodeKind?: 'docker' | 'windows-local';
  status: 'running' | 'exited' | 'dead' | 'created' | 'paused';
  managed: boolean;
  cliTool: string | null;
  cliStatus: CliStatus;
  virtualKey: string | null;
  gatewayConfigured: boolean;
  matchedBy: string | null;
  lastProbeAt: string | null;
  /** 容器级模型覆盖：按 CLI 区分的真实模型名，空表示用提供商默认模型 */
  modelOverrides?: Partial<Record<'claude' | 'codex' | 'kimi', string>>;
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

/** 上游端点能力（与入站协议 codex 的换算：codex ↔ responses） */
export type EndpointProtocol = 'anthropic' | 'openai' | 'responses';

export interface ProviderEndpoint {
  protocol: EndpointProtocol;
  baseUrl: string;
  label: string;
  note?: string;
  /** 路径拼接：v1 = 接 /v1/...；bare = baseUrl 已是完整前缀（千帆套餐地址） */
  pathStyle?: 'v1' | 'bare';
  /** 鉴权头：auto = 按协议选一种；both = x-api-key 与 Bearer 双发 */
  authStyle?: 'auto' | 'both';
}

export interface ModelProvider {
  id: string;
  name: string;
  kind: 'anthropic' | 'openai';
  baseUrl: string;
  /** 该 Key 能驱动的所有端点，至少一条 */
  endpoints: ProviderEndpoint[];
  keyScope: 'general' | 'plan';
  /** 内置预设标识，自定义提供商为 null */
  presetKey: string | null;
  /** 该提供商的默认真实模型名；容器未单独指定时用这个 */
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
  /** false = 该模型没有可用定价，成本仅供参考 */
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
  /** 归属厂商，界面按此把多个方案归到同一张卡片 */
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
  /** Key 形态识别：命中的话说明这把 Key 属于别的方案 */
  keyCrossHints?: KeyCrossHint[];
  models: PresetModel[];
}

export interface KeyCrossHint {
  /** 正则字符串 */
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

export interface ProbeResponse {
  tools: ProbeEntry[];
  primary: string | null;
  status: CliStatus;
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
