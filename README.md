# Nexus

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?logo=nodedotjs&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white">
</p>

<p align="center">简体中文 | <a href="README.en.md">English</a></p>

Nexus 是一款桌面工具，为运行在 Windows 本机和 Docker 容器中的 AI CLI（Claude Code、Codex CLI、Kimi CLI）提供统一的接入与计量。Windows 本机还可以纳管 WorkBuddy 的自定义模型配置，把逐条平铺的厂商 Key 一并收归网关。CLI 安装在各节点上，真实 API Key 与用量数据集中存储于本地网关。

![概览](docs/screenshots/01-overview.png)

整个流程不修改镜像：无需改动 Dockerfile、重新构建镜像或重启容器。所有操作均在容器运行状态下完成，通过 Docker Engine API 的 `exec` 接口与配置注入实现。

## 要解决的问题

| 现有问题 | Nexus 方案 |
| --- | --- |
| 每个容器单独配置 API Key，轮换时需逐个修改 | 网关集中持有真实 Key，节点仅配置虚拟 Key `nm_xxxxxxxx`；轮换只需修改网关一处 |
| 无法按容器、CLI 和模型统计成本 | 网关逐请求计量 Token 与成本，按节点 / CLI / 模型归因，以人民币计价 |
| CLI 的安装、配置与生命周期管理分散在各容器中 | 统一入口：探测 → 安装 → 配置注入 → 校验 |
| 更换底层模型需逐个容器修改配置 | 模型别名（`fast` / `strong`）由网关映射为真实模型，CLI 无需感知 |

## 功能

- 一键安装三个 CLI；缺少 Node 或 pip 时自动补齐，无需预先准备运行环境
- 虚拟 Key 体系：真实 Key 仅存于网关（AES-256-GCM 加密落库），轮换与回收只需修改一处
- 用量看板：24 小时 / 7 天趋势、按节点与模型分布、CSV 导出，成本统一人民币计价
- 模型选择：为每个提供商配置默认模型，可按节点与 CLI 覆盖为同提供商的其他模型
- 自动纳管：容器名或镜像匹配关键词（`builder`、`crosscompile` 等）时自动纳入管理
- 模拟上游：无需真实 Key 即可验证鉴权、计量与看板，支持离线联调且不产生费用
- WorkBuddy 自定义模型纳管：逐条改写用户级 `~/.workbuddy/models.json` 与各项目级 models.json，把每条模型的厂商 Key 导入网关，本机只保留虚拟 Key
- dsh-TUI 接入：在 `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` 注册 provider 路由指向 `/dsh/v1`，密钥写凭据库、默认模型写 `~/.dsh-tui/model.json`，改动可逆

## 快速开始

环境要求：Node.js ≥ 22.18（服务端仅使用内置模块，无原生依赖），并可访问 Docker Desktop 或 Docker Engine。

```bash
cd nexus
npm install        # 仅安装前端依赖
npm run build      # 构建前端产物到 web/dist
npm start          # 启动管理面与网关，访问 http://127.0.0.1:8789
```

测试：

```bash
npm test           # URL 拼装回归测试，143 条断言，无需联网
npm run smoke      # 17 项端到端校验，无需真实 API Key，需先启动服务
```

### 桌面版

```bash
npm run dist       # 产出 release/Nexus-Setup-<版本>.exe（安装版）
                   #     release/Nexus-Portable-<版本>.exe（便携单文件）
```

双击即可运行，自带窗口与系统托盘，无需预装 Node。桌面版与源码版共用 `%APPDATA%\ai-node-manager` 目录下的数据库、密钥与设置。进程模型与故障排查见 [docs/desktop.md](docs/desktop.md)。

![桌面版](docs/screenshots/08-desktop.png)

## 操作流程

1. **选择节点**。「节点」页列出两类节点：Windows 本机（运行本软件的宿主机）与 Docker 容器（匹配关键词自动纳管，也可手动注册）。
2. **接入 CLI**。在节点详情页中，对缺失的 CLI 点击「一键安装」，随后点击「接入网关」；WorkBuddy 由自身安装包提供，只需在 WorkBuddy 里先添加自定义模型，再点「接入网关」。Claude Code 的配置写入 `~/.claude/settings.json`，并单独写入 `CLAUDE_CODE_AUTO_MODE_SERVER=0` 以关闭经网关中转时不可用的 auto mode 服务端检查；Codex 与 Kimi 的配置写入各自的 `config.toml`，原文件会自动备份。
3. **选择模型**。在「提供商」页为每张卡片配置默认模型；若某个节点需要使用同提供商的其他模型，可在节点详情页对应 CLI 的模型下拉框中单独指定。优先级：节点单独选择 > 提供商默认 > 首个别名。修改后需对该 CLI 重新接入网关才能生效。
4. **使用**。在容器中直接运行 `claude` / `codex` / `kimi`，在 Windows 本机则新开一个 PowerShell 窗口。请求自动经网关转发。
5. **切换真实上游**。在「提供商」页填入真实 API Key，网关将优先把请求路由至配置了真实 Key 的提供商；重新接入网关后，模型名会自动映射为该上游可识别的名称。

## 架构

```mermaid
flowchart TB
    subgraph ADMIN["Nexus 管理面 · :8789"]
        UI["概览 / 节点 / 提供商 / 网关 / 用量 / 设置"]
        SVC["应用服务：Discovery / CLI / Config / Usage"]
        UI -->|"REST + SSE"| SVC
    end

    subgraph NODE["节点层"]
        HOST["Windows 本机（PowerShell）"]
        CTR["Docker 容器 A / B / C<br/>AI CLI（docker exec）"]
    end

    subgraph GATEWAY["AI 网关 · :8899"]
        EP["/anthropic · /openai/v1 · /codex/v1 · /dsh/v1 · /workbuddy/v1"]
        INJ["虚拟 Key → 真实 Key 注入"]
        MET["SSE 透传 + Token 计量"]
        EP --> INJ --> MET
    end

    UP["上游模型服务<br/>Anthropic / OpenAI / Kimi / GLM / DeepSeek"]

    SVC -->|"Docker Engine API (npipe / unix / tcp)"| HOST
    SVC -->|"Docker Engine API"| CTR
    SVC -.->|"控制 / 热更新"| EP
    HOST -->|"HTTP"| EP
    CTR -->|"HTTP"| EP
    MET --> UP

    classDef admin fill:#e8f0fe,stroke:#4285f4,color:#111
    classDef node fill:#e6f4ea,stroke:#34a853,color:#111
    classDef gw fill:#fef7e0,stroke:#f9ab00,color:#111
    classDef up fill:#fce8e6,stroke:#ea4335,color:#111
    class UI,SVC admin
    class HOST,CTR node
    class EP,INJ,MET gw
    class UP up
```

管理面仅监听 `127.0.0.1`；网关监听 `0.0.0.0` 以便容器访问，通过虚拟 Key 进行鉴权。

## 内置供应商

地址、端点与模型清单均已内置，新增提供商时直接选择即可。若同一把 Key 可同时用于 OpenAI 兼容与 Anthropic 兼容两条路径，则合并为一行；计费方案不同、Key 不通用者（套餐 / 会员）拆分为独立行。

| 厂商 | 端点 | Key | 内置模型 |
| --- | --- | --- | --- |
| Anthropic | Anthropic Messages | 通用 | `claude-haiku-4-5`、`claude-sonnet-4-5` |
| OpenAI | OpenAI + Responses | 通用 | `gpt-5-mini`、`gpt-5` |
| DeepSeek | OpenAI + Anthropic | 通用 | `deepseek-flash`、`deepseek-v4-pro` |
| 百度千帆 | OpenAI + Anthropic | 通用 | ERNIE 5.5 / 5.1、ERNIE 4.5 Turbo、DeepSeek V4、Qwen3、Kimi K2.6、GLM 5.1 |
| 百度千帆 Token Plan | OpenAI + Anthropic | 套餐专属 | 同千帆，另有 `qianfan-code-latest` |
| 百度千帆 Coding Plan | OpenAI + Anthropic | 套餐专属 | `qianfan-code-latest`、`deepseek-v4-pro`、`glm-5.1` |
| Kimi Code（会员） | OpenAI + Responses + Anthropic | 会员专属 | `k3.1-pro`、`k3`、`kimi-for-coding` 等 |
| Kimi 开放平台 | OpenAI | 通用 | `kimi-k3.1-pro`、`kimi-k2.6` |
| GLM 开放平台 | OpenAI | 通用 | `glm-5.1`、`glm-4.6`、`glm-4.5-air` |
| GLM Coding Plan | Anthropic | 套餐专属 | 同 GLM，端点为 `/api/anthropic` |
| 腾讯云 TokenHub | OpenAI + Responses + Anthropic | 通用 | Hy4.1 flash（hy4-flash）、Hy4、DeepSeek V4.1、GLM 5.4、Kimi K3.1、MiniMax M4 等 |
| 腾讯云 TokenHub Token Plan | OpenAI + Responses + Anthropic | 套餐专属 | 同套餐可用模型，另有 `tc-code-latest` 自动路由 |

### 配置注意事项

- 标为「套餐专属」的提供商必须使用该套餐的 Key；使用按量付费 Key 会返回 401/403。输入框会根据 Key 前缀即时识别类型错误，「测试连接」会将上游错误码转换为具体的套餐选择提示，并提供一键修正按钮。
- 千帆是唯一包含三条产品线、三套 Key 和三种端点格式的提供商：OpenAI 兼容路径不含 `/v1`，Anthropic 兼容路径包含 `/v1`，两者不可混用。
- 腾讯云 TokenHub 按量付费与 Token Plan 的 Key 不通用：按量付费 Key 走 `/v1`，`sk-tp-` 开头的套餐 Key 走 `/plan/v3` 或 `/plan/anthropic`。广州与新加坡站点的 Key 也不互通；内置价格按广州刊例价。
- 国内提供商的 Anthropic 端点同时接受两种鉴权方式（`x-api-key` 与 `Authorization: Bearer`），网关会同时发送两者。
- 美元定价（Anthropic / OpenAI）按设置中的汇率折算为人民币；未提供公开价格的模型成本记为 0，看板标注为「未定价」。

## WorkBuddy 自定义模型纳管

WorkBuddy 的模型列表是「一个模型一条 `url` + `apiKey`」，与三个 CLI 的单 base + Key 不同，因此纳管方式也不同：

1. 节点详情页的 WorkBuddy 卡片只在本机节点出现（WorkBuddy 没有容器内形态），探测对象是用户级 `~/.workbuddy/models.json`，以及 WorkBuddy 已打开过的工程里的项目级 models.json。
2. 点「接入网关」后，逐条读取模型条目：按 `url` 识别协议与厂商地址，把真实 Key 导入「提供商」页（AES-256-GCM 加密，已有 Key 的卡片复用不覆盖），并补齐同名模型别名。
3. 条目改写为 `http://127.0.0.1:8899/workbuddy/v1` + 虚拟 Key `nm_localwin`，`name`、能力标记与上下文长度等字段原样保留；原文件备份为 `models.json.bak.anm`，移除配置时原样还原。
4. 只有 OpenAI Chat Completions / Responses 端点会被纳管；`…/v1/messages` 这类 Anthropic 直连条目暂不纳管，保留原配置并在结果里列出原因。
5. 项目级配置：WorkBuddy 打开某个工程时会再读该工程的 models.json，同名模型覆盖用户级。Nexus 从 `~/.workbuddy/workbuddy.db` 的 `workspaces` 表读出本机打开过的工程列表（只读，不改动），逐个探测 `.workbuddy/models.json` 与 `.codebuddy/models.json`（不同发行版用不同目录名，存在哪个就纳管哪个），卡片里会逐个项目列出「已纳管/总数」与脱敏后的原文。
6. 项目级原文件备份在 Nexus 数据目录（`backups/workbuddy/`），不会在工程里留下 `.bak.anm`；移除配置时用户级与项目级一并逐字节还原。
7. 用量按 `workbuddy` 单独归因，不与 Kimi 等 OpenAI 兼容客户端混在一起；WorkBuddy 会监听这些文件并自动重载，无需重启。

## 配置

`%APPDATA%/ai-node-manager/settings.json`，改动后重启生效：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `keywords` | embedded / builder / crosscompile 等 | 自动纳管关键词 |
| `apiPort` | 8789 | 管理面端口 |
| `gatewayPort` | 8899 | 网关端口 |
| `gatewayBind` | 0.0.0.0 | 网关绑定地址 |
| `publicHost` | host.docker.internal | 容器内访问网关的主机名 |
| `autoProbe` | true | 新纳管容器自动探测 CLI |
| `installOverrides` | {} | 覆盖 CLI 安装命令（离线镜像 / 私有 registry） |
| `usdCnyRate` | 7.1 | 美元定价折算人民币的汇率 |
| `theme` / `language` | system / zh | 界面主题与语言（中英切换覆盖导航与页面标题） |
| `launchAtStartup` / `startMinimized` | false | 开机自启、启动时最小化到托盘（桌面端） |

设置页还提供数据备份与恢复（包含数据库、设置和密钥的加密包），以及活动日志的查看与导出。

## 安全与边界

- 管理面不启用鉴权，但仅绑定 `127.0.0.1`；网关必须对容器可达，通过虚拟 Key 鉴权。请勿将端口 8899 暴露至公网。
- 网关日志记录容器名、模型、Token 与成本，不记录请求正文或 Key 明文。
- 目前纳管四类终端 CLI（Claude Code、Codex CLI、Kimi Code CLI、dsh-TUI）与 Windows 本机 WorkBuddy 的自定义模型配置。ZCode 为桌面 IDE、DeepSeek Harness 为本地 Web UI，均不在支持范围内；dsh-TUI 是后者的终端前端，因此直接支持。
- WorkBuddy 的 `models.json` 原文件里是明文真实 Key；接入网关后本机只保留虚拟 Key，原文件备份为 `models.json.bak.anm`（同样是明文），确认迁移完成后可自行删除该备份。
- 计量优先读取上游 `usage` 字段，缺失时按字符数估算；成本为参考值，以账单为准。
- 尚未实现（路线图）：远程节点（Node Agent + WebSocket 隧道）、操作系统 Keychain 原生集成、多用户 RBAC、跨协议翻译层。

## 文档

每篇文档均提供中英文版本（可通过标题行的链接切换语言）：

- [docs/implementation.md](docs/implementation.md)（[English](docs/implementation.en.md)）：网关路由、上游选择、CLI 安装细节与技术选型取舍
- [docs/design.md](docs/design.md)（[English](docs/design.en.md)）：原始技术设计
- [docs/operations.md](docs/operations.md)（[English](docs/operations.en.md)）：部署、监控、备份与回滚
- [docs/testing.md](docs/testing.md)（[English](docs/testing.en.md)）：测试策略与质量门禁
- [docs/desktop.md](docs/desktop.md)（[English](docs/desktop.en.md)）：桌面版打包与故障排查
- [docs/release.md](docs/release.md)（[English](docs/release.en.md)）：一键打 tag、打包并发布至 GitHub Release

## License

[MIT](LICENSE)
