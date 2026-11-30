/**
 * 领域模型（对应设计文档第 6 章 数据模型）
 * 全部使用 readonly + 纯数据，便于前后端共享契约。
 */

export type NodeType = 'local' | 'remote';
export type NodeStatus = 'online' | 'offline';

export interface AnmNode {
  id: string;
  name: string;
  type: NodeType;
  /** Docker Host 地址（本地为 npipe / unix socket） */
  host: string;
  status: NodeStatus;
  dockerVersion?: string;
  lastSeenAt: string;
}

export type ContainerStatus = 'running' | 'exited' | 'dead' | 'created' | 'paused';

/**
 * 节点种类。本机 Windows 与 Docker 容器共用 containers 表与 CLI 生命周期接口，
 * 靠 nodeKind 分流执行后端（docker exec / PowerShell）。
 */
export type NodeKind = 'docker' | 'windows-local';

/** CLI 状态机：unknown → not_installed | installed → configured → ready */
export type CliStatus = 'unknown' | 'not_installed' | 'installed' | 'configured' | 'ready';

export interface AnmContainer {
  id: string;
  name: string;
  image: string;
  nodeId: string;
  /** docker = 容器；windows-local = 运行本软件的 Windows 宿主机 */
  nodeKind?: NodeKind;
  status: ContainerStatus;
  managed: boolean;
  cliTool: string | null;
  cliStatus: CliStatus;
  virtualKey: string | null;
  gatewayConfigured: boolean;
  createdAt: string;
  lastProbeAt: string | null;
  /** 命中的纳管规则（关键词 / 手动） */
  matchedBy: string | null;
  /**
   * 容器级模型覆盖：按 CLI 区分的真实模型名，例如
   * { claude: 'qianfan-code-latest', kimi: 'ernie-5.5-flash-preview' }。
   * 值空表示沿用该 CLI 所选提供商的默认模型（provider.defaultModel）。
   */
  modelOverrides: Partial<Record<'claude' | 'codex' | 'kimi', string>>;
}

export type Protocol = 'anthropic' | 'openai' | 'codex';

/**
 * 上游端点能力。入站的 codex 请求需要上游具备 responses 能力，
 * 两者名字不同，网关靠 endpointProtocolOf() 换算。
 */
export type EndpointProtocol = 'anthropic' | 'openai' | 'responses';

/** 一个可接入端点：同一厂商可以并列多条，共用同一把 Key */
export interface ProviderEndpoint {
  protocol: EndpointProtocol;
  baseUrl: string;
  label: string;
  note?: string;
  /**
   * 路径拼接方式。
   *   v1（默认）——按 OpenAI/Anthropic 惯例在 baseUrl 后接 /v1/...，若 baseUrl 已带
   *               版本段（/v2、/v1beta）则自动去掉 path 里的版本段。
   *   bare      ——baseUrl 本身已是完整前缀，path 里的 /v1 要去掉。
   *                千帆的套餐地址就是这样：/v2/coding/chat/completions（无 v1）。
   */
  pathStyle?: 'v1' | 'bare';
  /**
   * 鉴权头写法。
   *   auto（默认）——anthropic 协议发 x-api-key，其余发 Authorization: Bearer。
   *   both        ——两个都发。国产厂商的 anthropic 端点两种写法都收，
   *                  Claude Code 用 ANTHROPIC_AUTH_TOKEN 走 Bearer，双发能同时兼容。
   */
  authStyle?: 'auto' | 'both';
}

export interface AICLITool {
  id: 'claude' | 'codex' | 'kimi';
  name: string;
  bin: string;
  /** 额外探测路径（安装器把二进制放进非 PATH 目录时用，支持 $HOME 展开） */
  binPaths?: string[];
  protocol: Protocol;
  /**
   * 安装方式：
   *   npm / pip —— 走包管理器，需要对应运行时
   *   script    —— 官方单文件安装脚本，自带二进制，不需要任何运行时
   */
  install: { manager: 'npm' | 'pip' | 'script'; pkg: string; command: string };
  /**
   * npm 官方源不通时的备用镜像（国内加速）。
   * 只在 manager=npm 且主命令没写 --registry 时自动追加，不改用户的全局 npm 配置。
   */
  mirrorRegistry?: string;
  /** 主安装路线整体失败后的兜底命令（如官方原生安装脚本，自带二进制不依赖 Node） */
  fallbackCommand?: string;
  configType: 'env' | 'file';
  configPath?: string;
  /**
   * 需要合并写入的 JSON 设置文件（Claude Code 的 ~/.claude/settings.json）。
   * 和 configType 无关：Claude 走 env 注入，但 settings.json 还得补首启引导等开关。
   */
  settingsPath?: string;
  /** 安装后需要并入 PATH 的目录（支持 $HOME 展开） */
  pathEntry?: string;
  /** 需要的运行时；none 表示零运行时依赖（单二进制分发） */
  requiresRuntime: 'node' | 'python' | 'none';
  /** 运行时最低版本，形如 "22.19"；低于它就要自动补装/升级 */
  minRuntime?: string;
  /** 安装后的自检命令，退出码 0 视为可执行 */
  verifyCommand?: string;
  docsUrl: string;
}

export interface ModelAlias {
  id?: number;
  providerId: string;
  alias: string;
  realModel: string;
  /** 每百万 Token 价格，单位见 currency */
  inputPrice: number;
  outputPrice: number;
  /** 定价货币：USD 直接记账，CNY 按设置里的汇率折算 */
  currency: 'USD' | 'CNY';
}

export interface ModelProvider {
  id: string;
  name: string;
  /** 主协议，决定默认鉴权头；实际能否接某类请求看 endpoints */
  kind: 'anthropic' | 'openai';
  /** 主端点地址（= endpoints[0].baseUrl），保留给按地址反查 */
  baseUrl: string;
  /** 该 Key 能驱动哪些上游端点（协议 + 地址），至少一条 */
  endpoints: ProviderEndpoint[];
  /** Key 适用范围：general = 按量付费，plan = 套餐/会员专属 */
  keyScope: 'general' | 'plan';
  /** 内置预设标识（deepseek / qianfan / …），自定义提供商为空 */
  presetKey: string | null;
  /** 该提供商的默认真实模型名；容器接入时默认钉它，为空则回退到第一个别名 */
  defaultModel: string | null;
  /** 是否存在真实 Key（明文永不返回给前端） */
  hasKey: boolean;
  /** 模拟上游：无需真实 Key，用于联调与演示 */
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
  /** 纳管关键词（容器名或镜像名包含即自动纳管） */
  keywords: string[];
  apiPort: number;
  gatewayPort: number;
  gatewayBind: string;
  /** 容器内访问网关使用的主机名（Docker Desktop: host.docker.internal） */
  publicHost: string;
  /** 自动探测新纳管容器 */
  autoProbe: boolean;
  /** 每个 CLI 的安装命令覆盖（留空则用目录默认） */
  installOverrides: Record<string, string>;
  /** 1 美元兑多少人民币：美元定价的模型按此折算成人民币记账（默认 7.1） */
  usdCnyRate: number;
  /** 界面主题：浅色 / 深色 / 跟随系统 */
  theme: 'light' | 'dark' | 'system';
  /** 界面语言 */
  language: 'zh' | 'en';
  /** 开机自启（Electron 桌面端生效，服务端仅持久化） */
  launchAtStartup: boolean;
  /** 启动时最小化到托盘 */
  startMinimized: boolean;
  /** 已经自动补过的内置供应商，避免用户删掉后又长回来 */
  seededPresets: string[];
  /**
   * 内置端点的刷新版本。预设里的端点地址/拼接方式改过之后（比如千帆套餐地址
   * 被确认不带 v1），老库里的 endpoints JSON 会停在旧值，靠这个版本号刷新一次。
   */
  endpointsRev: number;
}
