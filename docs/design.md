# Nexus —— 容器化嵌入式开发环境的 AI 编程工具控制平面
> [English](design.en.md) | 中文版

> 技术设计文档 v1.0
> 目标：为容器化的嵌入式开发环境（ARM / RISC-V / MIPS 等工具链容器）构建一个 AI 编程工具的控制平面，在运行期动态接管和管理容器内的 AI CLI，通过统一网关集中管理模型接入、凭证与用量。

---

## 1. 设计目标与核心原则

### 1.1 要解决的问题

嵌入式开发者通常在多个工具链容器（ARM、RISC-V、MIPS 等）中工作，每个容器内可能安装不同的 AI 编程 CLI（Claude Code、Codex CLI、Kimi CLI 等）。当前痛点：

1. **凭证分散**：每个容器都要单独配置 API Key，更换 Key 或切换模型需要逐个容器重复操作。
2. **用量不可见**：无法知道哪个容器、哪个 CLI、哪个模型消耗了多少 Token、花了多少钱。
3. **生命周期混乱**：CLI 的安装、配置、启停散落在各容器内，缺乏统一管理入口。
4. **模型切换成本高**：切换底层模型需要进入每个容器改配置。

### 1.2 核心原则（不可妥协）

- **永不侵入镜像**：不要求用户修改 Dockerfile、不重建镜像。所有能力都在「容器运行起来之后」通过 Exec 和代理注入实现。
- **管理面与代理面分离**：管理面（GUI）负责编排，代理面（网关）负责协议适配与计量，两者可独立部署、独立升级。
- **一处配置、处处生效**：更换 API Key 或切换模型，只在网关侧修改一次，所有节点即时生效。

---

## 2. 总体架构

系统分为两个可独立部署的组件：

- **Nexus（管理面，桌面 GUI）**：负责发现节点、管理 CLI 生命周期、配置下发、用量可视化。
- **AI Gateway Proxy（代理面，本地网关）**：常驻透明代理服务，统一注入真实凭证、路由上游模型、采集 Token 用量。

```
┌──────────────────────────────────────────────────────────┐
│                        Nexus (GUI)                       │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌────────────┐ │
│  │ 节点发现  │ │ CLI 管理  │ │ 配置中心  │ │ 用量看板    │ │
│  └────┬─────┘ └────┬─────┘ └────┬─────┘ └─────┬──────┘ │
│       │             │            │              │        │
│  ┌────▼─────────────▼────────────▼──────────────▼──────┐ │
│  │              应用服务层 (Application Services)       │ │
│  └────────────────────────┬─────────────────────────────┘ │
└───────────────────────────┼──────────────────────────────┘
                            │ Docker Engine API / Agent WS
┌───────────────────────────▼──────────────────────────────┐
│              Node Layer (本地 Docker / 远程 Agent)        │
│   ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌─────────┐   │
│   │ 容器 A   │  │ 容器 B   │  │ 容器 C   │  │ 远程主机 │   │
│   │(ARM工具链)│  │(RISC-V)  │  │(MIPS)   │  │(可选)   │   │
│   │ AI CLI ─┼──┼─ AI CLI ─┼──┼─ AI CLI ─┼──┼─ AI CLI │   │
│   └────┬────┘  └────┬────┘  └────┬────┘  └────┬────┘   │
│        └────────────┴─────┬──────┴────────────┘         │
│                           │ (HTTP / WebSocket)           │
│                    ┌──────▼──────┐                       │
│                    │ AI Gateway  │                       │
│                    │   Proxy     │                       │
│                    └──────┬──────┘                       │
└───────────────────────────┼──────────────────────────────┘
                            │
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
         Anthropic       OpenAI        Kimi/GLM/…
```

---

## 3. 代理面：AI Gateway Proxy（核心枢纽）

这是「一处配置、处处生效」的关键。网关持有所有上游真实 API Key（加密存储），容器内 CLI 只配置虚拟 Key 和网关地址。

### 3.1 透明协议适配

不同 CLI 使用不同协议入口，网关需暴露多个协议端点：

| CLI 工具 | 配置入口 | 协议 | 网关端点 |
|---------|---------|------|---------|
| Claude Code | `ANTHROPIC_BASE_URL` 环境变量 | Anthropic Messages API | `/anthropic` |
| Codex CLI | `~/.codex/config.toml` 的 `[model_providers.*]` | Responses API（部分走 WebSocket） | `/codex/chatgpt` |
| Kimi / GLM 等兼容工具 | `OPENAI_BASE_URL` | OpenAI 兼容 | `/openai/v1` |

网关将请求统一转换到上游提供商。参考实现：
- **toktap**：同时代理 Anthropic 和 OpenAI 协议，透明隧道 Codex CLI 的 WebSocket 连接。
- **LiteLLM**：可作为内嵌网关引擎，原生提供 100+ 模型的 OpenAI 兼容接口和 Spend Tracking。

### 3.2 凭证集中注入与虚拟 Key

- 网关持有所有上游真实 API Key（加密存储，见 7.4）。
- 每个容器配置时获得一个**虚拟 Key**（格式 `nm_<container_id 前 8 位>`）。
- CLI 只配置虚拟 Key + 网关地址。
- 网关根据虚拟 Key 识别请求来源，替换为真实 Key 后转发。
- **更换真实 Key 时，容器侧零改动。**

### 3.3 Token 计量与成本核算

网关在转发请求时，从响应流中提取 `usage` 字段（含流式 SSE），记录：

| 字段 | 说明 |
|------|------|
| `container_id` | 容器标识 |
| `virtual_key` | 虚拟 Key |
| `model` | 实际模型 |
| `input_tokens` | 输入 Token |
| `output_tokens` | 输出 Token |
| `timestamp` | 时间戳 |
| `latency_ms` | 耗时 |
| `estimated_cost` | 估算成本（按内置定价表计算） |

---

## 4. 管理面：Nexus（图形化桌面应用）

### 4.1 分层架构

| 层级 | 职责 | 关键模块 |
|------|------|---------|
| 表现层 | 图形界面 | 节点列表、容器卡片、CLI 管理面板、网关配置页、用量 Dashboard |
| 应用服务层 | 编排用例 | DiscoveryService、CLIService、ConfigDispatchService、UsageQueryService |
| 领域层 | 核心模型与规则 | Node、Container、AICLITool、ModelProvider、UsageRecord |
| 基础设施层 | 外部适配 | Docker Engine Adapter、Remote Agent Adapter、Gateway Control Adapter、加密存储 |

### 4.2 模块一：节点发现（Node Discovery）

- **本地 Docker Desktop**：通过 Docker Engine API 的 `GET /events` 流实时监听容器生命周期事件（`start`、`die`、`destroy`），自动将运行中的容器纳入管理列表。在 Docker Desktop 的 NAT 环境下，基于 Docker 事件流是最可靠的方式，无需 mDNS 或局域网广播。
- **标记识别**（避免把所有容器都纳入管理）：
  - 策略 (a)：容器名/镜像名包含预设关键词（如 `embedded`、`toolchain`）。
  - 策略 (b)：容器内手动「注册」一次，后续自动记忆。
- **远程节点（未来预留）**：每个远程主机部署一个 Node Agent（Go/Rust 单二进制），主动向管理面建立 WebSocket 长连接，转发 Docker API 调用和 Exec 请求。绕过 Docker Desktop 的 WSL2 网络边界，天然支持 NAT/防火墙后的主机。

### 4.3 模块二：CLI 检查与生命周期管理（CLI Lifecycle）

对每个被发现的容器，自动执行「CLI 探测」：

1. **存在性检测**：
   ```
   docker exec <container> sh -c "command -v claude || command -v codex || command -v kimi"
   ```
2. **一键安装**（若缺失）：
   - Claude Code：`npm install -g @anthropic-ai/claude-code`（需容器内有 Node.js）
   - Codex CLI：`npm install -g @openai/codex`
   - Kimi CLI：按官方安装方式
   - 安装前自动检测包管理器（npm/pip/brew），若 Node.js 缺失，提供「安装 Node.js 运行时」的级联选项。
3. **配置注入**（安装完成后，通过 `docker exec` 写入代理配置）：
   - 环境变量型 CLI（Claude Code）：在 `~/.bashrc` 或 `~/.profile` 追加：
     ```
     export ANTHROPIC_BASE_URL=http://host.docker.internal:<port>/anthropic
     export ANTHROPIC_API_KEY=<虚拟Key>
     ```
   - 配置文件型 CLI（Codex CLI）：写入 `~/.codex/config.toml`，设置 `base_url` 指向网关 Codex 端点。
4. **启停/卸载/重配**：全部通过 Exec 在运行中的容器内完成，不重启容器、不重建镜像。

### 4.4 模块三：模型与网关配置中心

- 在 GUI 中维护提供商列表（Anthropic、OpenAI、Kimi、GLM、DeepSeek 等），每个提供商配置真实 API Key、可用模型别名、定价。
- 配置变更热更新到网关，无需重启（借鉴 model-gate 的配置热加载模式）。
- 支持模型别名：容器内 CLI 只看到 `fast`、`strong` 等别名，切换底层真实模型对 CLI 透明。

### 4.5 模块四：用量与成本看板

- 数据来源：网关请求日志（每个请求记录容器 ID、虚拟 Key、模型、输入/输出 Token、耗时、估算成本）。
- 展示维度：按容器、按 CLI 工具、按模型、按时间段的 Token 消耗与成本趋势；支持导出。
- 可视化内嵌到 GUI 中，降低部署复杂度（不依赖 Grafana）。

---

## 5. 关键流程

### 流程 A：新容器启动后的自动纳管

```
Docker /events 流 → 检测到容器 start
    → 容器名匹配管理规则？
        → 是 → 执行 CLI 探测
            → 已安装 → 检查配置是否指向网关
                → 是 → 标记为「就绪」
                → 否 → 注入网关配置
            → 未安装 → GUI 标记「可安装」，等待一键操作
```

### 流程 B：更换大模型 API Key

```
GUI 修改提供商 Key → 写入加密存储 → 热更新到网关内存
    → 所有容器无需任何操作，下一次请求自动使用新 Key
```

### 流程 C：远程节点接入（未来扩展）

```
远程主机运行 Node Agent → Agent 向 Manager 注册（WebSocket）
    → Manager 将远程节点视为一个「Docker Host」
    → 后续所有 Exec / 事件监听通过 Agent 隧道转发
    → 代理面仍运行在 Manager 侧（或可下沉到远程主机）
```

---

## 6. 数据模型

### 6.1 Node（节点）

```typescript
interface Node {
  id: string;              // 节点唯一标识
  name: string;            // 显示名称
  type: 'local' | 'remote'; // 本地 Docker 或远程 Agent
  host: string;            // Docker Host 地址（本地为 unix socket / npipe）
  status: 'online' | 'offline';
  lastSeenAt: string;      // 最后心跳时间
}
```

### 6.2 Container（容器）

```typescript
interface Container {
  id: string;              // Docker 容器 ID
  name: string;            // 容器名
  image: string;           // 镜像名
  nodeId: string;          // 所属节点
  status: 'running' | 'exited' | 'dead';
  managed: boolean;        // 是否纳入管理
  cliStatus: 'unknown' | 'not_installed' | 'installed' | 'configured' | 'ready';
}
```

### 6.3 AICLITool（AI CLI 工具）

```typescript
interface AICLITool {
  id: string;
  name: 'claude' | 'codex' | 'kimi';
  protocol: 'anthropic' | 'openai' | 'codex';
  installCommand: string;   // 安装命令模板
  configType: 'env' | 'file'; // 配置注入方式
  configPath?: string;      // 配置文件路径（configType=file 时）
}
```

### 6.4 ModelProvider（模型提供商）

```typescript
interface ModelProvider {
  id: string;
  name: string;             // Anthropic / OpenAI / Kimi / GLM / DeepSeek
  baseUrl: string;          // 上游真实地址
  apiKeyEncrypted: string;  // 加密存储的真实 Key
  models: ModelAlias[];     // 模型别名列表
}

interface ModelAlias {
  alias: string;            // fast / strong（容器内可见）
  realModel: string;        // 真实模型名
  pricing: { input: number; output: number }; // 每百万 Token 价格
}
```

### 6.5 UsageRecord（用量记录）

```typescript
interface UsageRecord {
  id: string;
  containerId: string;
  virtualKey: string;
  cliTool: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  estimatedCost: number;
  timestamp: string;
}
```

---

## 7. 技术选型

| 组件 | 推荐方案 | 理由 |
|------|---------|------|
| 桌面 GUI | Tauri (Rust + React/Vue) 或 Electron | Tauri 打包小、内存占用低，适合常驻工具；Rust 后端便于直接调用 Docker API 和处理高并发代理 |
| Docker 交互 | Docker Engine API（Go/Rust 客户端） | 不依赖 docker CLI，跨平台稳定；`/events` 流式发现，exec 执行命令 |
| 代理网关 | 自研轻量代理（Go）或嵌入 LiteLLM | 自研可完全控制虚拟 Key、计量和路由逻辑；LiteLLM 适合快速获得多提供商兼容性 |
| 用量存储 | SQLite（本地单机） | 零运维，足够嵌入式开发者单机使用；未来多用户可迁移 PostgreSQL |
| 远程 Agent | Go 单二进制 | 交叉编译方便，部署到任意 Linux 远程主机无依赖 |
| 加密存储 | 操作系统 Keychain（Windows Credential Manager / macOS Keychain） | 真实 API Key 不落明文磁盘 |

---

## 8. 目录结构建议

```
ai-node-manager/
├── apps/
│   ├── manager/                 # 管理面（Tauri GUI）
│   │   ├── src/                 # React/Vue 前端
│   │   │   ├── components/      # 节点列表、容器卡片、CLI 面板、配置页、看板
│   │   │   ├── pages/           # 页面路由
│   │   │   └── api/             # 调用后端服务的封装
│   │   └── src-tauri/           # Rust 后端
│   │       ├── src/
│   │       │   ├── discovery/   # 节点发现
│   │       │   ├── cli/         # CLI 生命周期管理
│   │       │   ├── config/      # 配置中心
│   │       │   ├── usage/       # 用量查询
│   │       │   └── docker/      # Docker Engine Adapter
│   │       └── Cargo.toml
│   └── gateway/                 # 代理面（Go 网关）
│       ├── cmd/gateway/         # 入口
│       ├── internal/
│       │   ├── proxy/           # 协议适配（anthropic/openai/codex）
│       │   ├── auth/            # 虚拟 Key 识别与凭证注入
│       │   ├── metering/        # Token 计量与成本核算
│       │   └── config/          # 配置热加载
│       └── go.mod
├── agent/                       # 远程 Node Agent（Go 单二进制）
│   ├── cmd/agent/
│   └── internal/tunnel/         # WebSocket 隧道
├── packages/
│   └── shared/                  # 共享类型定义（数据模型）
└── docs/
    └── design.md                # 本文档
```

---

## 9. 实施路线

### Phase 1（最小可用）
- Tauri GUI + Docker Engine API 自动发现本地容器
- Exec 检查/安装 Claude Code
- 内嵌轻量网关（仅 Anthropic 协议）
- SQLite 用量记录

### Phase 2
- 扩展 CLI 类型（Codex、Kimi）
- 多协议端点
- 模型别名热切换
- 成本看板

### Phase 3
- 远程 Node Agent
- WebSocket 隧道
- 多节点统一视图

---

## 10. 与现有工具的取舍

市面现有工具各有侧重，但没有一个同时覆盖「Docker 容器动态发现 + 运行期 CLI 注入 + 统一代理 + 图形化管理」的完整闭环：

| 工具 | 解决的问题 | 缺失 |
|------|-----------|------|
| VibePod | 在隔离容器中运行 AI Agent | 不管理已有的嵌入式容器 |
| model-gate / toktap | 代理和计量 | 无节点生命周期管理 |
| CC Switch 类 | 本机配置切换 | 不涉及容器 |

因此「自研控制面 + 复用/集成代理面组件」是最务实的路径：控制面（GUI + 节点管理 + CLI 生命周期）是差异化核心，代理面（协议适配 + 计量）可站在现有开源实现肩膀上。