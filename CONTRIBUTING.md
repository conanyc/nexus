# 贡献指南

> [English](CONTRIBUTING.en.md) | 中文版

感谢你考虑参与 Nexus。本文说明如何搭建开发环境、运行测试，以及提交 Pull Request 的规范。

## 项目简介

Nexus 是一款桌面工具，为运行在 Windows 本机和 Docker 容器中的 AI CLI（Claude Code、Codex CLI、Kimi CLI）提供统一的接入与计量。CLI 安装在各节点上，真实 API Key 与用量数据集中存储于本地网关。服务端仅依赖 Node.js 内置模块，前端使用 React + Vite，桌面端为 Electron。

## 开发环境

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22.18 | 服务端直接运行 TypeScript，依赖 Node 内置的类型剥离能力 |
| npm | ≥ 10 | 随 Node 22 一并安装 |
| Docker Desktop / Engine | 可选 | 仅容器节点纳管与端到端冒烟测试需要 |
| Windows | 可选 | 桌面版打包（`.exe`）仅支持 Windows |

```bash
git clone https://github.com/ycconancn/nexus.git
cd nexus
npm install
npm run dev        # 开发模式（前端热更新 + 服务端）
```

启动后访问 `http://127.0.0.1:8789`。生产模式用 `npm start`（需先 `npm run build`）。

## 代码结构

```
server/src/    管理面 REST API、内嵌网关、节点发现、CLI 安装与计量（零运行时依赖）
web/src/       前端界面（React + TypeScript + Tailwind）
scripts/       构建、打包、发布、测试与截图脚本
desktop/       Electron 主进程
docs/          设计与运维文档（中英双语）
```

## 测试

| 命令 | 用途 | 前置条件 |
| --- | --- | --- |
| `npm test` | URL 拼装等纯函数回归，143 条断言 | 无，不联网 |
| `npm run smoke` | 17 项端到端校验 | 服务已启动、真实 Docker 环境 |
| `npm run build` | 构建前端与服务端产物 | 无 |

**提交 PR 前至少保证 `npm test` 和 `npm run build` 通过**——这两项是 CI 的强制门禁。CI 不运行 `smoke`，因为它依赖本机的容器环境。

## 代码规范

- 语言：TypeScript（前端与服务端）、JavaScript（脚本与 Electron 主进程），统一 ESM。
- 注释：一律用英文；技术标识符（方法名、配置键、环境变量、CLI 名、模型名、URL、路径）原样保留。
- 术语：Nexus（产品名）、node（节点）、provider（提供商）、gateway（网关）、upstream（上游）、container（容器）、virtual key（虚拟 Key）。
- 服务端保持零运行时依赖，新增功能优先使用 Node.js 内置模块。
- 配置键、端口、端点等变更需同步更新中英文档与 README。

## 提交 Pull Request

1. Fork 本仓库，从你的 Fork 克隆到本地。
2. 基于 `main` 创建功能分支，例如 `git checkout -b fix/qianfan-url`。
3. 完成改动并运行 `npm test` 与 `npm run build`。
4. 提交时使用英文、语义化的信息，推荐 Conventional Commits 格式：
   - `fix(gateway): correct Qianfan /v2 path joining`
   - `docs: add bilingual contributing guide`
   - `feat(usage): export CSV with per-node breakdown`
5. 推送分支到你的 Fork，向本仓库 `main` 发起 Pull Request。
6. 在 PR 描述中说明改动目的、关联 Issue 和测试结果。CI 必须通过，且需获得至少一位维护者批准才能合并。

## 安全

- 不要提交真实 API Key、虚拟 Key、个人路径或私有容器名。
- 文档截图中如需展示容器名，使用 `dev-*-builder-0N` 一类的通用名称。
- Key 只存于网关，落库使用 AES-256-GCM 加密。

## 行为准则

保持讨论聚焦于技术本身。对贡献者给予善意假设，给出具体、可执行的反馈。
