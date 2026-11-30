# Nexus

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?logo=nodedotjs&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white">
</p>

<p align="center">简体中文 | <a href="README.en.md">English</a></p>

给 Windows 本机和 Docker 容器里的 AI CLI（Claude Code、Codex CLI、Kimi CLI）做统一接入与计量的桌面工具。CLI 装在各个节点里，真实 API Key 和用量统计集中在一个本地网关上。

![概览](docs/screenshots/01-overview.png)

整个流程不碰镜像：不改 Dockerfile、不重建镜像、不重启容器。所有操作都发生在容器跑起来之后，通过 Docker Engine API 的 `exec` 和配置注入完成。

## 解决什么问题

| 现状 | Nexus 的做法 |
| --- | --- |
| 每个容器单独配 API Key，换 Key 要逐个改 | 网关持有真实 Key，节点只配虚拟 Key `nm_xxxxxxxx`；换 Key 改一处 |
| 不知道哪个容器、哪个 CLI、哪个模型花了多少钱 | 网关逐请求计量 Token 与成本，按节点 / CLI / 模型归因，人民币记账 |
| CLI 的安装、配置、启停散落在各容器 | 统一入口：探测 → 一键安装 → 配置注入 → 校验 |
| 换底层模型要进每个容器改配置 | 模型别名（`fast` / `strong`）在网关侧映射成真实模型，CLI 无感知 |

## 功能

- 一键安装三个 CLI，缺 Node、缺 pip 会就地补齐，不用先手工准备环境
- 虚拟 Key 体系：真实 Key 只存网关（AES-256-GCM 加密落库），换 Key 或离职回收只动一处
- 用量看板：24 小时 / 7 天趋势、按节点与模型分布、CSV 导出，成本统一人民币计价
- 模型选择：每家厂商配默认模型，单个节点可按 CLI 覆盖成同厂商的其它模型
- 自动纳管：容器名或镜像命中关键词（`builder`、`crosscompile` 等）自动纳入管理
- 模拟上游：不填真实 Key 也能跑通鉴权、计量和看板，离线联调不花钱

## 快速开始

环境要求：Node.js ≥ 22.18（服务端只用内置模块，无原生依赖），Docker Desktop 或 Docker Engine 可访问。

```bash
cd nexus
npm install        # 只装前端依赖
npm run build      # 构建前端到 web/dist
npm start          # 启动管理面 + 网关，打开 http://127.0.0.1:8789
```

测试：

```bash
npm test           # URL 拼装回归，143 条断言，不联网
npm run smoke      # 17 项端到端校验，无需真实 API Key，需先启动服务
```

### 桌面版

```bash
npm run dist       # 产出 release/Nexus-Setup-<版本>.exe（安装版）
                   #     release/Nexus-Portable-<版本>.exe（便携单文件）
```

双击即用，自带窗口和托盘，不需要预装 Node。桌面版与源码版共用 `%APPDATA%\ai-node-manager` 下的数据库、密钥和设置。进程模型与排障见 [docs/desktop.md](docs/desktop.md)。

![桌面版](docs/screenshots/08-desktop.png)

## 上手流程

1. **选节点**。「节点」页分两类：Windows 本机（运行本软件的宿主机）和 Docker 容器（命中关键词自动纳管，也可手动注册）。
2. **接入 CLI**。进节点详情，缺的 CLI 点「一键安装」，然后点「接入网关」。Claude Code 的配置写 `~/.claude/settings.json`，并单独写入 `CLAUDE_CODE_AUTO_MODE_SERVER=0` 关闭经网关中转时不可用的 auto mode 服务端检查；Codex / Kimi 写各自的 `config.toml`，原文件自动备份。
3. **选模型**。「提供商」页每张卡片配默认模型；某节点要用同厂商的其它模型时，在节点详情页对应 CLI 的模型下拉里单独选。优先级：节点单独选择 > 提供商默认 > 第一个别名。改完对该 CLI 重接一次网关即生效。
4. **使用**。容器里直接运行 `claude` / `codex` / `kimi`，Windows 本机新开一个 PowerShell 窗口。请求自动经过网关。
5. **换真实上游**。在「提供商」页填入真实 API Key，网关会把请求优先交给有真实 Key 的厂商；重接一次网关会把模型名自动钉成该上游认得的名字。

## 架构

```
┌──────────────────────────────────────────────────────────────┐
│                  Nexus（管理面 :8789）                        │
│   概览 / 节点 / 提供商 / 网关 / 用量 / 设置                    │
│   REST + SSE ──► 应用服务（Discovery / CLI / Config / Usage）  │
└───────────────┬──────────────────────────────┬───────────────┘
                │ Docker Engine API            │ 控制（热更新）
                │ (npipe / unix / tcp)         ▼
┌───────────────▼──────────────┐      ┌────────────────────────┐
│  Node Layer                   │      │ AI Gateway（:8899）     │
│  · Windows 本机（PowerShell） │      │ /anthropic             │
│  · Docker 容器 A / B / C      ├─────►│ /openai/v1             │
│    AI CLI（docker exec）      │ HTTP │ /codex/v1              │
└──────────────────────────────┘      │ 虚拟Key→真实Key 注入     │
                                      │ SSE 透传 + Token 计量    │
                                      └───────────┬────────────┘
                                                  ▼
                                    Anthropic / OpenAI / Kimi / GLM / DeepSeek
```

管理面只监听 `127.0.0.1`；网关监听 `0.0.0.0`（容器需要可达），鉴权靠虚拟 Key。

## 内置供应商

地址、端点和模型清单都内置了，新增供应商时点一下就行。同一把 Key 能同时驱动 OpenAI 兼容和 Anthropic 兼容两条路的厂商只填一行；计费方案不同则 Key 不同的（套餐 / 会员）拆成独立一行。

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

几条容易踩的坑：

- 标「套餐专属」的必须用套餐 Key，按量付费的 Key 打过去是 401/403。输入框会按 Key 前缀当场识别填错了哪一类，「测试连接」会把上游错误码翻译成「该填到哪个方案」，并给一键改填按钮。
- 千帆是唯一一家三条产品线、三把 Key、三种地址形状的厂商，OpenAI 兼容路径不带 `/v1`，Anthropic 兼容路径带，别串。
- 国产厂商的 Anthropic 端点两种鉴权写法都收（`x-api-key` 和 `Authorization: Bearer`），网关两个都发。
- 美元定价（Anthropic / OpenAI）按设置里的汇率折成人民币；没有公开刊例价的模型成本记 0，看板标「未定价」。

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

设置页还提供数据备份 / 恢复（含数据库、设置和密钥的加密包）、活动日志查看与导出。

## 安全与边界

- 管理面无鉴权但只绑 `127.0.0.1`；网关必须对容器可达，靠虚拟 Key 鉴权。不要把 8899 暴露到公网。
- 网关日志记录容器名、模型、Token 和成本，不记录请求正文与 Key 明文。
- 目前只纳管三个终端 CLI：Claude Code、Codex CLI、Kimi Code CLI。ZCode 是桌面 IDE、DeepSeek Harness 是本地 Web UI，都不在范围内。
- 计量优先读上游 `usage` 字段，缺失时按字符数估算；成本是参考值，以账单为准。
- 未实现（路线图）：远程节点（Node Agent + WebSocket 隧道）、OS Keychain 原生集成、多用户 RBAC、跨协议翻译层。

## 文档

每篇均提供中英双语（标题行可切换语言）：

- [docs/implementation.md](docs/implementation.md)（[English](docs/implementation.en.md)）—— 网关路由、上游选择、CLI 安装细节、技术选型取舍
- [docs/design.md](docs/design.md)（[English](docs/design.en.md)）—— 原始技术设计
- [docs/operations.md](docs/operations.md)（[English](docs/operations.en.md)）—— 部署、监控、备份、回滚
- [docs/testing.md](docs/testing.md)（[English](docs/testing.en.md)）—— 测试策略与质量门禁
- [docs/desktop.md](docs/desktop.md)（[English](docs/desktop.en.md)）—— 桌面版打包与排障
- [docs/release.md](docs/release.md)（[English](docs/release.en.md)）—— 一键打 tag、打包并发布到 GitHub Release

## License

[MIT](LICENSE)
