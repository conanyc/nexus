# Nexus —— AI Coding Tool Control Plane for Containerized Embedded Development Environments
> [中文版](design.md) | English

> Technical Design Document v1.0
> Goal: Build a control plane for AI coding tools for containerized embedded development environments (ARM / RISC-V / MIPS and other toolchain containers), dynamically taking over and managing AI CLIs inside containers at runtime, and centrally managing model access, credentials, and usage through a unified gateway.

---

## 1. Design Goals and Core Principles

### 1.1 Problems to Solve

Embedded developers typically work across multiple toolchain containers (ARM, RISC-V, MIPS, etc.), each of which may have a different AI coding CLI installed (Claude Code, Codex CLI, Kimi CLI, etc.). Current pain points:

1. **Scattered credentials**: Every container requires its own API Key configuration; changing a Key or switching models means repeating the operation container by container.
2. **Invisible usage**: No way to know which container, which CLI, and which model consumed how many Tokens or how much money.
3. **Chaotic lifecycle**: CLI installation, configuration, and start/stop are scattered across containers, with no unified management entry point.
4. **High cost of model switching**: Switching the underlying model requires entering every container to change configuration.

### 1.2 Core Principles (Non-negotiable)

- **Never invade the image**: Do not require users to modify Dockerfiles or rebuild images. All capabilities are implemented "after the container is running" via Exec and proxy injection.
- **Separate the management plane from the proxy plane**: The management plane (GUI) handles orchestration; the proxy plane (gateway) handles protocol adaptation and metering. The two can be deployed and upgraded independently.
- **Configure once, effective everywhere**: Changing an API Key or switching models requires a single modification on the gateway side and takes effect immediately on all nodes.

---

## 2. Overall Architecture

The system consists of two independently deployable components:

- **Nexus (management plane, desktop GUI)**: Responsible for node discovery, CLI lifecycle management, configuration dispatch, and usage visualization.
- **AI Gateway Proxy (proxy plane, local gateway)**: A resident transparent proxy service that uniformly injects real credentials, routes to upstream models, and collects Token usage.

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

## 3. Proxy Plane: AI Gateway Proxy (Core Hub)

This is the key to "configure once, effective everywhere." The gateway holds all real upstream API Keys (encrypted at rest); CLIs inside containers are configured only with a virtual Key and the gateway address.

### 3.1 Transparent Protocol Adaptation

Different CLIs use different protocol entry points, so the gateway must expose multiple protocol endpoints:

| CLI Tool | Configuration Entry | Protocol | Gateway Endpoint |
|---------|---------|------|---------|
| Claude Code | `ANTHROPIC_BASE_URL` environment variable | Anthropic Messages API | `/anthropic` |
| Codex CLI | `[model_providers.*]` in `~/.codex/config.toml` | Responses API (partially over WebSocket) | `/codex/chatgpt` |
| Kimi / GLM and other compatible tools | `OPENAI_BASE_URL` | OpenAI-compatible | `/openai/v1` |

The gateway uniformly translates requests to upstream providers. Reference implementations:
- **toktap**: Proxies both Anthropic and OpenAI protocols, transparently tunneling Codex CLI WebSocket connections.
- **LiteLLM**: Can serve as an embedded gateway engine, natively providing OpenAI-compatible interfaces and Spend Tracking for 100+ models.

### 3.2 Centralized Credential Injection and Virtual Keys

- The gateway holds all real upstream API Keys (encrypted at rest, see 7.4).
- Each container receives a **virtual Key** when configured (format `nm_<first 8 characters of container_id>`).
- The CLI is configured only with the virtual Key + gateway address.
- The gateway identifies the request source from the virtual Key, replaces it with the real Key, and forwards the request.
- **Zero changes required on the container side when rotating the real Key.**

### 3.3 Token Metering and Cost Accounting

When forwarding requests, the gateway extracts the `usage` field from the response stream (including streaming SSE) and records:

| Field | Description |
|------|------|
| `container_id` | Container identifier |
| `virtual_key` | Virtual Key |
| `model` | Actual model |
| `input_tokens` | Input Tokens |
| `output_tokens` | Output Tokens |
| `timestamp` | Timestamp |
| `latency_ms` | Latency |
| `estimated_cost` | Estimated cost (calculated from the built-in pricing table) |

---

## 4. Management Plane: Nexus (Graphical Desktop Application)

### 4.1 Layered Architecture

| Layer | Responsibility | Key Modules |
|------|------|---------|
| Presentation | Graphical UI | Node list, container cards, CLI management panel, gateway configuration page, usage Dashboard |
| Application Services | Orchestration use cases | DiscoveryService, CLIService, ConfigDispatchService, UsageQueryService |
| Domain | Core models and rules | Node, Container, AICLITool, ModelProvider, UsageRecord |
| Infrastructure | External adapters | Docker Engine Adapter, Remote Agent Adapter, Gateway Control Adapter, encrypted storage |

### 4.2 Module 1: Node Discovery

- **Local Docker Desktop**: Listens to container lifecycle events (`start`, `die`, `destroy`) in real time via the Docker Engine API `GET /events` stream, automatically adding running containers to the management list. Under Docker Desktop NAT, the Docker event stream is the most reliable approach, with no need for mDNS or LAN broadcast.
- **Tag-based identification** (to avoid bringing all containers under management):
  - Strategy (a): Container/image name contains preset keywords (e.g. `embedded`, `toolchain`).
  - Strategy (b): Manually "register" once inside the container; remembered automatically thereafter.
- **Remote nodes (reserved for the future)**: Deploy a Node Agent (Go/Rust single binary) on each remote host, which proactively establishes a long-lived WebSocket connection to the management plane and forwards Docker API calls and Exec requests. This bypasses Docker Desktop WSL2 network boundaries and naturally supports hosts behind NAT/firewalls.

### 4.3 Module 2: CLI Inspection and Lifecycle Management (CLI Lifecycle)

For each discovered container, automatically perform "CLI probing":

1. **Existence detection**:
   ```
   docker exec <container> sh -c "command -v claude || command -v codex || command -v kimi"
   ```
2. **One-click installation** (if missing):
   - Claude Code: `npm install -g @anthropic-ai/claude-code` (requires Node.js in the container)
   - Codex CLI: `npm install -g @openai/codex`
   - Kimi CLI: Follow the official installation method
   - Automatically detect the package manager (npm/pip/brew) before installation; if Node.js is missing, offer a cascading "Install Node.js runtime" option.
3. **Configuration injection** (after installation, write the proxy configuration via `docker exec`):
   - Environment-variable CLIs (Claude Code): Append to `~/.bashrc` or `~/.profile`:
     ```
     export ANTHROPIC_BASE_URL=http://host.docker.internal:<port>/anthropic
     export ANTHROPIC_API_KEY=<virtual-key>
     ```
   - Configuration-file CLIs (Codex CLI): Write to `~/.codex/config.toml`, setting `base_url` to point to the gateway Codex endpoint.
4. **Start/stop, uninstall, reconfigure**: All performed via Exec inside the running container — no container restarts, no image rebuilds.

### 4.4 Module 3: Model and Gateway Configuration Center

- Maintain a provider list in the GUI (Anthropic, OpenAI, Kimi, GLM, DeepSeek, etc.), configuring each provider with a real API Key, available model aliases, and pricing.
- Configuration changes are hot-reloaded to the gateway with no restart required (drawing on the model-gate configuration hot-loading pattern).
- Support model aliases: CLIs inside containers only see aliases such as `fast` and `strong`; switching the underlying real model is transparent to the CLI.

### 4.5 Module 4: Usage and Cost Dashboard

- Data source: Gateway request logs (each request records container ID, virtual Key, model, input/output Tokens, latency, and estimated cost).
- Display dimensions: Token consumption and cost trends by container, by CLI tool, by model, and by time period; export supported.
- Visualization is embedded in the GUI to reduce deployment complexity (no dependency on Grafana).

---

## 5. Key Flows

### Flow A: Automatic Onboarding After a New Container Starts

```
Docker /events stream → container start detected
    → does the container name match a management rule?
        → yes → run CLI probe
            → installed → check whether config points to the gateway
                → yes → mark as "ready"
                → no → inject gateway config
            → not installed → GUI marks it "installable", awaiting one-click action
```

### Flow B: Rotating the Model API Key

```
GUI edits provider key → written to encrypted store → hot-reloaded into gateway memory
    → no action needed in any container; the next request automatically uses the new key
```

### Flow C: Remote Node Onboarding (Future Extension)

```
remote host runs Node Agent → agent registers with Manager (WebSocket)
    → Manager treats the remote node as a "Docker Host"
    → all subsequent Exec / event listening is tunneled through the agent
    → the proxy plane still runs on the Manager side (or may be moved to the remote host)
```

---

## 6. Data Model

### 6.1 Node

```typescript
interface Node {
  id: string;              // unique node identifier
  name: string;            // display name
  type: 'local' | 'remote'; // local Docker or remote agent
  host: string;            // Docker Host address (unix socket / npipe for local)
  status: 'online' | 'offline';
  lastSeenAt: string;      // last heartbeat time
}
```

### 6.2 Container

```typescript
interface Container {
  id: string;              // Docker container ID
  name: string;            // container name
  image: string;           // image name
  nodeId: string;          // owning node
  status: 'running' | 'exited' | 'dead';
  managed: boolean;        // whether it is under management
  cliStatus: 'unknown' | 'not_installed' | 'installed' | 'configured' | 'ready';
}
```

### 6.3 AICLITool (AI CLI Tool)

```typescript
interface AICLITool {
  id: string;
  name: 'claude' | 'codex' | 'kimi';
  protocol: 'anthropic' | 'openai' | 'codex';
  installCommand: string;   // install command template
  configType: 'env' | 'file'; // config injection method
  configPath?: string;      // config file path (when configType=file)
}
```

### 6.4 ModelProvider (Model Provider)

```typescript
interface ModelProvider {
  id: string;
  name: string;             // Anthropic / OpenAI / Kimi / GLM / DeepSeek
  baseUrl: string;          // real upstream address
  apiKeyEncrypted: string;  // encrypted real key
  models: ModelAlias[];     // model alias list
}

interface ModelAlias {
  alias: string;            // fast / strong (visible inside the container)
  realModel: string;        // real model name
  pricing: { input: number; output: number }; // price per million tokens
}
```

### 6.5 UsageRecord (Usage Record)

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

## 7. Technology Selection

| Component | Recommended Approach | Rationale |
|------|---------|------|
| Desktop GUI | Tauri (Rust + React/Vue) or Electron | Tauri has a small package size and low memory footprint, suitable for a resident tool; the Rust backend makes it easy to call the Docker API directly and handle high-concurrency proxying |
| Docker Interaction | Docker Engine API (Go/Rust client) | No dependency on the docker CLI, stable across platforms; `/events` streaming discovery, exec for command execution |
| Proxy Gateway | Custom lightweight proxy (Go) or embedded LiteLLM | A custom implementation gives full control over virtual Keys, metering, and routing logic; LiteLLM is good for quickly gaining multi-provider compatibility |
| Usage Storage | SQLite (local, single machine) | Zero maintenance, sufficient for a single embedded developer; can migrate to PostgreSQL for future multi-user scenarios |
| Remote Agent | Go single binary | Easy cross-compilation, no dependencies when deployed to any Linux remote host |
| Encrypted Storage | OS Keychain (Windows Credential Manager / macOS Keychain) | Real API Keys are never written to disk in plaintext |

---

## 8. Suggested Directory Structure

```
ai-node-manager/
├── apps/
│   ├── manager/                 # control plane (Tauri GUI)
│   │   ├── src/                 # React/Vue frontend
│   │   │   ├── components/      # node list, container cards, CLI panel, config, dashboard
│   │   │   ├── pages/           # page routing
│   │   │   └── api/             # wrappers for calling backend services
│   │   └── src-tauri/           # Rust backend
│   │       ├── src/
│   │       │   ├── discovery/   # node discovery
│   │       │   ├── cli/         # CLI lifecycle management
│   │       │   ├── config/      # configuration center
│   │       │   ├── usage/       # usage queries
│   │       │   └── docker/      # Docker Engine adapter
│   │       └── Cargo.toml
│   └── gateway/                 # proxy plane (Go gateway)
│       ├── cmd/gateway/         # entry point
│       ├── internal/
│       │   ├── proxy/           # protocol adaptation (anthropic/openai/codex)
│       │   ├── auth/            # virtual key recognition and credential injection
│       │   ├── metering/        # token metering and cost accounting
│       │   └── config/          # config hot-reload
│       └── go.mod
├── agent/                       # remote Node Agent (Go single binary)
│   ├── cmd/agent/
│   └── internal/tunnel/         # WebSocket tunnel
├── packages/
│   └── shared/                  # shared type definitions (data models)
└── docs/
    └── design.md                # this document
```

---

## 9. Implementation Roadmap

### Phase 1 (Minimum Viable)
- Tauri GUI + Docker Engine API automatic discovery of local containers
- Exec-based inspection/installation of Claude Code
- Embedded lightweight gateway (Anthropic protocol only)
- SQLite usage records

### Phase 2
- Support more CLI types (Codex, Kimi)
- Multiple protocol endpoints
- Hot-switching of model aliases
- Cost dashboard

### Phase 3
- Remote Node Agent
- WebSocket tunnel
- Unified multi-node view

---

## 10. Trade-offs Relative to Existing Tools

Existing tools on the market each have their own focus, but none covers the complete loop of "dynamic Docker container discovery + runtime CLI injection + unified proxy + graphical management":

| Tool | Problem Solved | Missing |
|------|-----------|------|
| VibePod | Runs AI Agents in isolated containers | Does not manage existing embedded containers |
| model-gate / toktap | Proxying and metering | No node lifecycle management |
| CC Switch-style tools | Local machine configuration switching | Do not involve containers |

Therefore, "build the control plane in-house + reuse/integrate proxy-plane components" is the most pragmatic path: the control plane (GUI + node management + CLI lifecycle) is the differentiating core, while the proxy plane (protocol adaptation + metering) can stand on the shoulders of existing open-source implementations.