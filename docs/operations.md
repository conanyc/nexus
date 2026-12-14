# 运维手册 —— Nexus
> [English](operations.en.md) | 中文版

面向接手的工程师：部署、开机自启、监控告警、备份恢复、故障排查、回滚。

---

## 1. 部署形态

当前版本是**单机本地部署**：一个 Node 进程同时托管管理面（GUI + REST + SSE）与网关代理，数据落本地 SQLite。

| 组成 | 进程 / 端口 | 说明 |
| --- | --- | --- |
| 管理面 | Node 进程，`127.0.0.1:8789` | 静态站点 + REST + SSE，仅本机可访问 |
| 网关 | 同一进程，`0.0.0.0:8899` | 容器内的 CLI 通过 `host.docker.internal:8899` 访问 |
| 数据库 | `%APPDATA%/ai-node-manager/anm.db` | SQLite（WAL 模式），约 1KB / 1000 次请求 |
| 配置 | `%APPDATA%/ai-node-manager/settings.json` | 纳管关键词、端口、publicHost |
| 密钥盐 | `%APPDATA%/ai-node-manager/secret.key` | 与数据库配套，**不可丢失/跨机迁移** |

macOS：`~/Library/Application Support/ai-node-manager`；Linux：`~/.local/share/ai-node-manager`。
可用 `ANM_DATA_DIR` 环境变量覆盖数据目录（多实例 / 测试隔离）。

### 1.1 Windows 开机自启（计划任务）

```powershell
$action  = New-ScheduledTaskAction -Execute "node.exe" `
  -Argument '--disable-warning=ExperimentalWarning "C:\path\to\ai-node-manager\server\src\main.ts"'
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "Nexus" -Action $action -Trigger $trigger -RunLevel Limited
```

建议先 `npm run build` 生成 `web/dist`，否则管理面会返回 404（API 仍可用）。

### 1.2 Linux systemd

```ini
# /etc/systemd/system/ai-node-manager.service
[Unit]
Description=Nexus
After=docker.service network-online.target
Requires=docker.service

[Service]
Type=simple
User=%i
WorkingDirectory=/opt/ai-node-manager
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning server/src/main.ts
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

> Linux 原生宿主上，`host.docker.internal` 默认不可解析。两种处理：
> 1. 在「设置」把 `publicHost` 改成宿主机局域网 IP（容器可直连）；
> 2. 启动容器时加 `--add-host=host.docker.internal:host-gateway`。

---

## 2. 监控与告警

### 2.1 采集口径

| 指标 | 来源 | 建议阈值 |
| --- | --- | --- |
| 管理面存活 | `GET /api/health` | 连续 3 次失败 → 告警 |
| Docker 节点在线 | `GET /api/overview` → `node.status` | `offline` 持续 2 分钟 → 告警 |
| 网关存活 | `GET http://127.0.0.1:8899/health` | 非 200 → 告警 |
| 网关错误率 | `GET /api/usage/summary?range=1h` → `errors / requests` | > 5% → 告警 |
| 今日成本 | 同上 → `cost` | 超过预算 80% → 提醒 |
| 容器就绪率 | `/api/overview` → `readyCount / managedCount` | 低于 80% → 提醒（多为未配置） |
| 上游 5xx | 网关日志 `logActivity('error','gateway',...)` | 出现即关注（Key 失效 / 欠费 / 限流） |

### 2.2 最小巡检脚本（外部定时任务可用）

```bash
# 每 5 分钟
curl -fsS http://127.0.0.1:8789/api/health || echo "manager down"
curl -fsS http://127.0.0.1:8899/health | grep -q '"running":true' || echo "gateway down"
curl -fsS "http://127.0.0.1:8789/api/usage/summary?range=1h"   # errors / cost 进时序库
```

日志：进程 stdout（启动横幅、异常）+ SQLite `activity` 表（结构化事件流，可直接 SQL 查询或走 `/api/activity`）。

```sql
-- 最近 50 条错误
SELECT ts, kind, message FROM activity WHERE level = 'error' ORDER BY id DESC LIMIT 50;
-- 近 7 天按容器的成本
SELECT container_name, SUM(estimated_cost) c FROM usage_records
WHERE ts > datetime('now','-7 day') GROUP BY container_name ORDER BY c DESC;
```

---

## 3. 备份与恢复

```bash
# 停止进程后冷备（WAL 模式下必须先停，否则需用 sqlite3 .backup）
cp anm.db anm.db.bak
cp settings.json settings.json.bak
cp secret.key secret.key.bak        # 与 anm.db 必须成对备份
```

恢复：同名文件放回数据目录后启动进程。**secret.key 丢失 = 所有真实 Key 无法解密**，需重新填写（容器侧虚拟 Key 不受影响）。

迁移到新机器：因为主密钥绑定 hostname + 用户名，`anm.db` + `secret.key` 拷到新机器后**无法解密**。迁移时请在新机器上重新录入 API Key。

数据保留：启动时自动清理 90 天前的 `usage_records` 与 `activity`；也可在「设置」页手动清理。

---

## 4. 故障排查

| 现象 | 排查 | 处理 |
| --- | --- | --- |
| 打开 8789 空白 / 连不上 | 进程是否在跑；`npm run build` 是否执行过 | 重新 `npm start`；未构建时先 `npm run build` |
| 概览显示「Docker Engine 不可用」 | Docker Desktop 是否启动；`DOCKER_HOST` 是否被改过 | 启动 Docker Desktop；或设 `DOCKER_HOST=unix:///var/run/docker.sock` 等正确值 |
| 容器列表为空但 Docker 有容器 | 关键词不匹配 | 「容器与节点」页手动纳管，或「设置」里加关键词 |
| 一键安装报「缺少 Node.js/npm」 | 探测行里 `npm —` | 换带 Node 的镜像；或在设置里改自定义安装命令（如 `apk add nodejs npm && npm i -g ...`） |
| 安装失败、日志显示网络错误 | 容器能否访问 registry；安装步骤里「选择安装源」那行会列出官方源与镜像的状态码/耗时 | 一键安装已自动按探测结果换源（官方 → 镜像 → 临时改 npm 源的镜像 → 官方原生脚本），并在每次重试前清理上次中断的残留。仍失败时按报错里给出的手工命令执行，或改为离线安装（覆盖 installOverrides） |
| 上次安装到一半超时，重试报 "ENOTEMPTY" / "EEXIST" | 全局前缀里留了半成品与 `.staging` | 现在的重试会自动清理；也可手工 `npm cache verify` 后删掉全局前缀下该包目录再装 |
| 容器内 `claude` 仍连官方端点 | 环境变量只在**新会话**生效 | `docker exec` 重新进入容器；确认 `~/.bashrc` 有 `# >>> ai-node-manager >>>` 区块 |
| 「容器内自检连通性」不可达 | `publicHost` 是否正确；防火墙 | Docker Desktop 用 `host.docker.internal`；Linux 改宿主机 IP 或加 host-gateway |
| 网关返回 401 `invalid_api_key` | 虚拟 Key 与容器是否匹配 | 在「网关」页复制该容器的虚拟 Key 重新配置 |
| 网关返回 502 `upstream_key_missing` | 提供商未填真实 Key | 填 Key 或启用模拟模式 |
| 网关返回 503，提示「没有配置 Responses API 端点」 | Codex 的请求被路由到了只兼容 chat/completions 的厂商 | 这是预期行为：Codex 走 Responses API，只有 OpenAI、Kimi Code 这类厂商支持。到「提供商」页启用一个带 Responses 端点的提供商，或换模型 |
| 上游 401 `token_plan_person_api_key_not_allowed` | 这是 Token Plan 个人版 Key，被填进了按量付费的「百度千帆」 | 点「测试连接」后结果里有一个**一键改填**按钮，直接搬到「百度千帆 Token Plan」（`/v2/tokenplan/personal`），原卡片自动退回模拟。也可以扫描：Token Plan 的 Key 以 `bce-v3/ALTAKSP-` 开头，按量付费是 `bce-v3/ALTAK-` |
| 上游 403 `token_plan_person_model_not_supported` | Key 是对的，但模型不在该套餐放行名单里 | 用 `qianfan-code-latest`（千帆控制台「订阅管理」里切模型，约 1 分钟生效），或换成本方案列出的模型（实测白名单：`qianfan-code-latest`、`ernie-5.5-flash-preview`、`deepseek-v4-pro`、`glm-5.2`、`glm-5.1`）。探针遇到这个码会自动换 `qianfan-code-latest` 重探一次，不会误报成 Key 问题 |
| 上游 401 `invalid_iam_token` | Key 本身不被接受 | 重新复制（注意别带换行/空格）、确认 Key 未被删除、确认与账号对应 |
| 上游 401/403 | Key 失效、Key 作用域不对，或端点填错 | 「提供商」页点「测试连接」，会逐端点列出结果并直接说明该用哪个方案。401/403 基本都是拿错了 Key（套餐 Key ≠ 按量付费 Key） |
| 上游 404 `page not found` / `404 page not found` | 路径拼错：厂商的 OpenAI 兼容路径不一定带 `/v1` | 千帆的套餐地址（`/v2/coding`、`/v2/tokenplan/personal`）**不带 v1**，Anthropic 路径**带 v1**。内置预设已按官方文档配好，`npm test` 有 14 条 URL 拼装断言可核对 |
| 上游 404 `/v1/responses` | 该厂商没有 Responses API | 同上，换支持 Responses 的厂商，或用 `/openai/v1` 端点 |
| 用量页无数据 | 请求没经过网关 / 时间范围不对 | 用概览页「生成演示流量」验证链路；或确认 CLI 用的是注入的 base URL |
| `npm install` 卡住不动 | 网络到 registry 慢 | 一键安装会先探测再选源，并给每条 npm 命令加 `--fetch-timeout=60000 --fetch-retries=1`；手工执行时用 `npm i --registry=https://registry.npmmirror.com` |
| dsh-TUI 卡片显示「已接网关」，但会话里仍走原来的模型 | `~/.dsh-tui/model.json` 是否被 `/model` 改过；`$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` 里 `llm-pi-ai.providers.nexus` 是否还在 | 重新点「重新配置」，或在 dsh-tui 里 `/model` 选中 `nexus`；patch 与 model.json 都会热重载，不必重启 |
| dsh-TUI 接入时报「使用了单行写法」 | 用户的 patch 层把 `config` / `providers` 写成了 `{ ... }` 单行形式 | 先在 dsh-tui 的 `/provider` 里增删一次让它展开成多行，再回 Nexus 点「接入网关」；Nexus 不会改写这种结构以免破坏文件 |
| dsh-TUI 装不上，报 `No matching version found for @deepseek-ai/dsh@*` | 该包只发布了预发布版本，`*` 语义匹配不到 | 一键安装已带显式标签；手工安装时写 `npm i -g @deepseek-ai/dsh@0.2.1-rc.5 @deepseek-harness-tui/dsh-tui@latest` |
| dsh-TUI 一启动就报 `ADAPTER_UNAVAILABLE: This adapter validates DSH …` | 装上了 TUI 不认的 DSH 运行时：适配器校验清单比它自己的 peer 范围窄，`@latest` 已越过清单末端 | 按报错里列出的版本重装运行时：`npm i -g @deepseek-ai/dsh@0.2.1-rc.5`，再 `dsh-tui --version` 复核；不要把 DSH 手动升到 `@latest` |
| dsh-TUI 装完 `doctor` 报 `dsh: 未找到`、卡片显示未安装 | npm 全局目录不在 PATH 里（Windows 常见于自定义 Node 前缀），且 `dsh-tui` 是从 PATH 找引擎的 | 重新点「接入网关」，Nexus 会把 `npm prefix -g` 写进**用户 PATH**（不只是当前进程）；已开着的终端需要重开 |
| 终端里敲 `dsh-tui` 提示「无法将…识别为 cmdlet」 | 同上：程序装在 `%APPDATA%\npm`，但该目录不在 PATH 中 | 重开终端即可（Nexus 已写入用户 PATH）；或手工把 `%APPDATA%\npm` 加入 PATH |
| 「系统属性 → 环境变量」里 PATH 有一条像 `…\Roaming\npmc:\Users\…` 的怪条目 | 两条路径之间的分号丢失，被粘成一条，等于两条都失效 | 手工断开为两条；Nexus 接入时会检测此类条目并在详情里提示，但不会自动改写用户 PATH（改错代价太大） |
| dsh-TUI 跑任务报 `TASK_FAILED: DSH exited unsuccessfully (1)` | 多为 profile 未自举，或引擎版本被 `update` 越界（见上一条） | 执行 `dsh-tui doctor` 看四项是否全绿；`profile: 未安装` 就再跑一次接入流程 |
| 点「卸载」后 `dsh-tui` 命令还能用 / PATH 里还有 npm 目录 | 该目录同时装着 Claude/Codex，Nexus 有意保留，避免误伤其它 CLI | 属预期行为；若确认没有其它 CLI 依赖，可在「系统属性 → 环境变量」里手工删除该条目。dsh-TUI 自身的包、shim、profile 安装产物已删除 |
| 点「卸载」后会话历史没了 | 卸载不会删 `~/.dsh-tui/`；若历史丢失，是客户端自己的清理行为 | 该目录按设计保留，Nexus 只删 `model.json` 里自己写的字段 |
| Docker CLI 卡住但页面正常 | Docker Desktop 容器生命周期接口阻塞（读接口正常） | 重启 Docker Desktop；本应用走 Engine API，不受 CLI 阻塞影响 |
| 端口占用 | 8789 / 8899 被占 | 改 `settings.json` 的 `apiPort` / `gatewayPort` 后重启 |
| 检查更新报 `ENOENT ... package.json`（如 `D:\softwares\package.json`） | 旧版本在打包态用相对路径读 manifest，解析到安装目录上一级；纯 Node 又读不到 asar 内文件 | 升级到含此修复的版本；主进程已改为通过 `ANM_VERSION` 传入版本号，读取失败也不再抛异常 |
| 检查更新提示「无法连接 GitHub」或超时 | 服务端访问 `api.github.com` 受阻（企业网络 / 代理未通）；检查按 8 秒超时 | 为应用进程配置可用的网络出口后重试；检查为只读、不需要 GitHub Token |
| 检查更新显示最新版本低于当前版本 | Release 尚未发布：发版先打 tag，Release 与 exe 上传在最后一步 | 属预期；以 GitHub Release 页面为准，本地领先表示工作区版本尚未发布 |

---

## 5. 变更与回滚

- **模型 / Key 变更**：在「提供商」页操作即可热更新，无需重启；回滚 = 改回旧 Key。
- **纳管规则变更**：设置页修改关键词后立即重新同步；回滚 = 恢复旧关键词。
- **代码版本回滚**：本项目无数据库 schema 迁移依赖，回滚只需切回旧版本目录并重启；`anm.db` 向前兼容（新表用 `CREATE TABLE IF NOT EXISTS`）。
- **配置注入回滚**：容器详情页「移除配置」删除标记区块；Codex 会自动恢复 `config.toml.bak.anm` 备份。
- **网关重启**：`POST /api/gateway/restart`（「网关」页按钮），不影响运行中的容器。

---

## 6. 安全与合规注意事项

1. 网关绑定 `0.0.0.0` 是为容器可达，请勿在主机防火墙额外放通到公网；如必须跨机访问，改用内网 + 反向代理 + IP 白名单。
2. 真实 API Key 只存加密密文，任何接口都不会回显明文；截图 / 日志中也不会出现。
3. 虚拟 Key 是容器身份标识，泄露等同于该容器的用量被他人代刷，建议在容器销毁时一并取消纳管。
4. 用量成本为**估算值**（按自定义定价表），结算以各上游账单为准。
5. 本工具会在容器内写入用户级配置文件（`~/.bashrc`、`~/.profile`、`~/.codex/config.toml`），均带可识别标记，符合「可审计、可回滚」要求。
