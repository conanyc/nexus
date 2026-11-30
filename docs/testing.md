# 测试策略与验收清单 —— Nexus
> [English](testing.en.md) | 中文版

## 1. 策略概览

| 层级 | 覆盖内容 | 手段 | 状态 |
| --- | --- | --- | --- |
| 静态检查 | 前端 TypeScript 严格模式类型检查 | `npx tsc --noEmit` | ✅ 0 error |
| 构建门禁 | 生产构建可用、产物体积受控 | `npm run build` | ✅ ~238KB JS / 31KB CSS（gzip 72KB / 6KB） |
| 端到端冒烟 | 鉴权、三协议适配、SSE、计量、落库、导出、设置 | `npm run smoke`（16 项） | ✅ 16/16 |
| 真实环境验证 | 真实 Docker 容器发现 / 探测 / 配置注入 / 容器→网关连通 | 对 6 个真实工具链容器执行 | ✅ 已验证（详见 §4） |
| UI 视觉回归 | 6 个页面渲染、控制台错误 | 无头 Chrome + CDP 截图 | ✅ 无控制台错误 |
| 手工验收 | 交互路径、破坏性操作确认、空状态引导 | 人工走查清单 | 见 §5 |

## 2. 自动化：`npm run smoke`

前置：`npm start` 已运行、Docker 可用、至少一个已纳管容器。

```
✓ 管理面健康检查 /api/health
✓ 节点发现：Docker Engine 在线                    Docker 28.4.0 · 8 个容器
✓ 纳管容器存在且已分配虚拟 Key                     dev-app-... → nm_xxxxxxxx
✓ 网关健康检查 /health                            端口 8899
✓ 鉴权：缺少虚拟 Key 返回 401                     missing_api_key
✓ 鉴权：伪造虚拟 Key 返回 401                     invalid_api_key
✓ Anthropic 协议（非流式）                        input 3 / output 44
✓ Anthropic 协议（SSE 流式）                      6 个事件，含 message_delta
✓ OpenAI 兼容协议（/openai/v1）                   usage {prompt_tokens...}
✓ Codex Responses API（/codex/v1）                object=response
✓ 计量落库：用量记录增加                          1h 37 次 · $0.0137
✓ 用量趋势补齐时间桶                              day · 8 个桶
✓ CSV 导出                                        41 行 · text/csv
✓ 提供商列表与模型别名                            5 个提供商 · 无明文 Key 泄漏
✓ 设置读写                                        7 个关键词 · 网关 :8899
✓ 容器内探测（真实 docker exec）                   npm=true
```

失败时进程退出码 1，可用于 CI 或本地预提交检查。

## 3. 质量门禁

发布前必须同时满足：

1. `npx tsc --noEmit` 无错误（前端）。
2. `npm run build` 成功，`web/dist` 产物存在。
3. `npm run smoke` 全部通过。
4. 六个页面均无浏览器控制台 error / warning。
5. 破坏性操作（卸载 CLI、删除提供商、清理历史数据）必须弹确认对话框。
6. 任何接口响应中不得出现明文 API Key（smoke 中已断言）。

## 4. 真实环境验证记录

验证环境：Windows 11 + Docker Desktop 4.46 / Engine 28.4.0，本机 8 个容器（多种架构的工具链镜像）。

| 验证点 | 方法 | 结果 |
| --- | --- | --- |
| 自动纳管 | 启动后读取 `/api/containers` | 6 个容器命中关键词自动纳管，`matrixhub-apiserver` 正确排除 |
| 真实探测 | `GET /api/containers/:id/cli`（内部走 Engine API exec） | 正确识别 `/usr/local/bin/claude` 已安装、node/npm/python3 存在、pip 缺失 |
| 配置注入 | 对未安装 CLI 的容器执行 configure | `~/.bashrc` + `~/.profile` 各写入带标记区块；内容含 `ANTHROPIC_BASE_URL` 与 `nm_<id8>`；重复执行不产生重复区块 |
| 配置回滚 | DELETE config 后重新探测 | `configRaw` 恢复为 null，容器回到原始状态 |
| 容器 → 网关连通 | `POST /api/containers/:id/gateway-check` | 容器内 `curl http://host.docker.internal:8899/health` 返回 200 |
| 网关全链路 | 12 次真实 HTTP 请求（含 SSE） | 虚拟 Key 解析 → 别名替换（fast→claude-haiku-4-5）→ 模拟上游响应 → usage 抽取 → 成本计算 → SQLite 落库 → 看板呈现 |
| 静默隔离 | 提供商接口返回体 | 无 `apiKey` / `api_key_enc` 字段 |

## 5. 手工验收清单

### 5.1 概览

- [x] 四个 KPI 与容器 / 用量 / 网关状态一致
- [x] 无用量时显示空状态，且提供「生成演示流量」明确动作
- [x] 趋势图 7 天坐标轴连续（缺失时间段补零）
- [x] 活动流实时追加（SSE）

### 5.2 容器与节点

- [x] 搜索（名称 / 镜像 / ID）、筛选（全部 / 已纳管 / 运行中 / 待处理）
- [x] 纳管 / 取消纳管即时生效并刷新
- [x] 未运行容器禁用「探测」，并给出 title 说明
- [x] 空列表给出「重新同步」动作

### 5.3 容器详情

- [x] 三种 CLI 各自显示安装态、网关接入态、可执行路径、运行时可用性
- [x] 缺少运行时给出可执行建议（指向设置页自定义安装命令）
- [x] 一键安装后右侧显示 5 阶段分步进度与失败原因、安装日志可展开
- [x] 虚拟 Key、三类端点、curl 自测片段可一键复制
- [x] 卸载走确认对话框，说明影响范围与可恢复性

### 5.4 提供商与模型

- [x] Key 只写不读（输入框为空、保存后显示「已加密存储」）
- [x] 测试连接给出可达性结论与耗时
- [x] 别名可增删，价格可编辑，保存后提示「容器侧无需改动」
- [x] 删除提供商需确认，并说明虚拟 Key 不受影响

### 5.5 网关

- [x] 状态、端口、运行时长、容器可达地址
- [x] 三端点表格 + 复制；虚拟 Key 列表按容器隔离
- [x] 实时请求日志逐条显示协议 / 模型 / Token / 延迟 / 成本 / 状态
- [x] 重启网关按钮不影响容器

### 5.6 用量与成本

- [x] 24h / 7d / 30d 切换；小时 / 天聚合自动选择
- [x] 按容器 / 模型 / CLI 三种归因维度切换
- [x] 分页正确、边界按钮禁用
- [x] CSV 导出可被 Excel 正确识别（UTF-8 BOM）

### 5.7 设置

- [x] 关键词增删、端口与绑定地址、publicHost、自动探测
- [x] 安装命令覆盖按 CLI 分别设置并持久化
- [x] 数据目录展示、清理历史数据需确认
- [x] 「能力边界」如实列出未实现项

### 5.8 UI 基线（ui-skills / baseline-ui）

- [x] 无渐变、无发光、单一强调色（sky）+ 语义状态色
- [x] 交互反馈 ≤ 200ms，仅过渡 `colors`
- [x] 数据列 `tabular-nums`，标题 `text-balance`，正文 `text-pretty`
- [x] 图标按钮均有 `aria-label`；模态框使用原生 `<dialog>`（焦点陷阱 + Esc）
- [x] 空状态均带一个明确的下一步动作
- [x] 无 `h-screen`（使用 `min-h-dvh` / `h-dvh`）

## 6. 未覆盖与已知缺口

| 项 | 原因 | 后续 |
| --- | --- | --- |
| 真实上游转发（Anthropic / OpenAI 等） | 需要真实 API Key 与计费，未在本次交付内实测 | 填 Key 后点「测试连接」+ 一次真实请求即可确认；转发逻辑与模拟分支共用同一计量/落库路径 |
| CLI 真实安装（`npm i -g @anthropic-ai/claude-code`） | 会向用户既有容器写入 50MB+ 依赖，未经许可不执行 | 在可弃容器上执行一次即可；失败路径与错误提示已实现 |
| Codex 的 WebSocket 通道 | 设计文档标注为可选路径，当前走 Responses API + SSE | Phase 3 评估 WS 隧道 |
| 远程节点 / 多节点视图 | 属 Phase 3 | 见 README 路线图 |
| 长时间压测 / 并发流式 | 单机场景，未做压力量化 | 需要时用 autocannon 对 `/anthropic` 打 50 并发验证 |
