# 实现说明
> [English](implementation.en.md) | 中文版

面向维护者与二次开发者。README 只保留使用视角，机制细节与设计取舍都放在这里。

## 1. 虚拟 Key 与来源识别

每个纳管容器分配 `nm_<容器 ID 前 8 位>` 形式的虚拟 Key，Windows 本机节点固定用 `nm_localwin`。网关从请求的 `x-api-key` 或 `Authorization: Bearer` 取值反查节点，据此把每一次调用归因到具体的节点与 CLI。

## 2. 网关路由与协议适配

端点前缀决定协议与上游路径重写规则：

- `/anthropic/v1/messages` → `${endpoint}/v1/messages`
- `/openai/v1/chat/completions`、`/codex/v1/responses` 同理
- `/workbuddy/v1/chat/completions`、`/workbuddy/v1/responses` 供 WorkBuddy 自定义模型使用，分别映射到 openai 与 codex 协议（详见 9.1）
- `/dsh/v1/chat/completions`、`/dsh/v1/responses` 供 dsh-TUI 的 provider 路由使用，分别映射到 openai 与 codex 协议（详见 9.3）

端点地址已含版本段（`/v1`、`/v2`、`/v1beta`）时按实际匹配到的长度去重，不会拼出 `/v2/v1/...` 这类重复段。根路径 `/v1/*` 也可用，按路径推断协议。`npm test` 里有 143 条 URL 拼装断言盯着这条逻辑，改路径规则会立刻红。

## 3. 协议分路，不做协议转换

网关只做「同协议转发 + 换 Key」，不把 OpenAI 请求翻译成 Anthropic 格式，反之亦然。所以只开 OpenAI 端点的上游接不了 Claude Code，只开 Anthropic 端点的上游也接不了 OpenAI 兼容工具。

这是有意为之。两套协议的 `system` 位置、`max_tokens` 必填性、流式事件序列（`message_start → content_block_delta → message_delta` 对比 `data: [DONE]`）都不同，硬翻译必然静默丢字段。

## 4. 上游能力按端点判定

每个提供商记录一组端点（`anthropic` / `openai` / `responses`），而不是一个 baseUrl 加一个 kind。Codex 走 Responses API，而多数国产厂商只兼容 chat/completions，所以请求进来先判断这家厂商有没有 responses 端点，没有就返回 503 并说明缺哪个端点，不会把请求发给只支持 chat 的厂商，让用户去吃一个看不出原因的上游 404。

## 5. 计量

流式与非流式统一抽取 `usage`：

- Anthropic：`message_start.message.usage.input_tokens` + `message_delta.usage.output_tokens`
- OpenAI：chunk/body 的 `usage`
- Responses API：`response.usage`

缺失时按字符数估算（中英分别计权）。分时计价的模型（DeepSeek、ERNIE）按高峰价入账，成本宁可高估；官方没公开刊例价的模型价格留空、成本记 0，看板标「未定价」。成本统一以人民币记账：人民币定价直接用，美元定价按「设置 → 计价」的汇率折算，升级时历史美元流水一次性换算。

## 6. 加密存储

真实 Key 用 AES-256-GCM 加密落库，主密钥由 `scrypt(hostname + 用户名 + 本机随机盐)` 派生，盐单独存 `secret.key`（0600）。拷贝数据库到其他机器无法解密。接口已隔离，可替换为 OS Keychain。

## 7. 模拟上游

没配真实 Key 时，网关在本地生成符合协议的响应（含 SSE 事件和 usage），所以不填 Key 也能把鉴权 → 计量 → 看板走一遍，方便离线验证。

## 8. 上游选择顺序与降权改投

选上游的顺序：模型别名命中 → 按真实模型名反查 → 按预设模型清单认领归属 → 按协议能力挑（有真实 Key 优先）。

关键规则是模拟卡不抢真实流量：内置预设播种出的 `fast` / `strong` / `kimi-for-coding` 等名字都挂在模拟卡上，一旦库里出现有真实 Key 且具备该协议能力的卡，请求会改投过去（活动日志记一条「已改投」）。第三顺位（预设模型清单认领）解决的是另一类问题：CLI 配的模型名只写在某张预设卡的模型清单里又没登记成别名时，网关原先会掉到「挑第一张有 Key 的卡」，把请求发给根本不认识这个模型的厂商。现在按 `preset.models` 反查归属，路由可预期。

运行时还会自检上游。填了 Key 不等于能用——上游可能回 401/403（Key 填错方案、模型不放行），也可能直接连不上。遇到这两类错误，网关把该卡临时降权 5 分钟，后续请求自动改投另一张有 Key、支持该协议且未被降权的卡，同时把模型名换成新卡认得的（例如 `claude-haiku-4-5` → `qianfan-code-latest`）；收到任意 <500 的响应立即解除降权。

## 9. 三个 CLI 的安装与配置（2026-11 实测）

三个 CLI 的安装方式各不相同：

- **Claude Code**：`npm install -g @anthropic-ai/claude-code`，需要 Node ≥ 18。一键安装会自动：检测/补齐 Node → 探测安装源 → 按当前架构裁剪平台包（`--os=linux --cpu=x64 --libc=glibc`；不裁剪会把 darwin/win32 二进制全下一遍，600MB+、5 分钟以上，裁剪后约 235MB、十几秒）→ 合并写入 `~/.claude/settings.json`（`hasCompletedOnboarding` 与 `env` 一起写，跳过首启引导）。网关地址/Key 只写 settings.json、不写 `~/.bashrc`；另写一个独立块 `export CLAUDE_CODE_AUTO_MODE_SERVER=0`，关闭经网关中转时不可用的 auto mode 服务端安全检查（同一开关也写进 settings.json 的 env 作非交互兜底），历史遗留网关块自动清除。最后 `claude --version` 校验。npm 整条路失败时退回官方原生脚本 `curl -fsSL https://claude.ai/install.sh | bash`（Windows 本机用 `irm https://claude.ai/install.ps1 | iex`）。
- **Codex CLI**：`npm install -g @openai/codex`，需要 Node ≥ 22，配置写 `~/.codex/config.toml`（`wire_api = "responses"` → 网关 `/codex/v1`）。
- **Kimi Code CLI**：官方已归档 PyPI 上的 `kimi-cli`（summary 明写 no longer maintained，且要求 Python ≥ 3.12，基础镜像的 3.10 装不上）。现役版本是单二进制分发：`curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`，装到 `~/.kimi-code/bin`，不需要容器内有 Node 或 Python。它不读 `OPENAI_BASE_URL` 之类的环境变量，只能写 `~/.kimi-code/config.toml`（`type = "openai"` + `base_url` + `api_key`），所以配置写进该文件。

Claude Code 接入时只写 `~/.claude/settings.json`，会清掉用户原有的其它厂商鉴权键（如 `ANTHROPIC_AUTH_TOKEN`）。Codex / Kimi 在容器里写各自的 `config.toml` 并在 shell 标记区块注入变量；在 Windows 本机只写 `%USERPROFILE%\.codex\config.toml` / `%USERPROFILE%\.kimi-code\config.toml`。原文件自动备份，移除配置时原样还原。

### 9.1 WorkBuddy 自定义模型（仅 Windows 本机）

WorkBuddy 的模型配置不是「一条 base + 一个 Key」，而是 `~/.workbuddy/models.json` 里每个模型各自带 `url` 与 `apiKey`；桌面端与 `codebuddy` CLI 共用这份文件，并监听变更自动重载。因此纳管方式与三个 CLI 不同：

- 探测对象是该文件（存在即可纳管）；工具目录里标记 `scope: local`，容器探测与容器配置路径直接拒绝该工具，避免写出注定无效的配置。
- 每条入口按 `url` 尾部识别协议：`/chat/completions` → OpenAI、`/responses` → Responses、`/messages` → Anthropic。前两者导入为提供商（按 base 与已有卡片匹配，匹配不上则新建，Key 加密落库；已有 Key 的卡片保留网关侧 Key），并补 `id → id` 别名；Anthropic 直连条目不在本版纳管范围内，原样保留并回报原因。
- 条目改写为 `http://127.0.0.1:8899/workbuddy/v1` + 虚拟 Key，其余字段（`name`、`vendor`、`supportsToolCall`、`maxInputTokens`、`reasoning` 等）原样保留；文件形态（裸数组或 `{models, availableModels}`）与顶层未知字段一并保留。原文件备份 `models.json.bak.anm`，移除配置即还原。
- 网关新增 `/workbuddy` 前缀，使 WorkBuddy 的调用在用量里单独归因为 `workbuddy`，不与 `/openai` 上的 Kimi 混淆。
- `models.json` 没有注释语法，所有权标记改用虚拟 Key `nm_localwin`：探测据此判断「已接网关」，写盘前据此避免把我们自己的配置备份成「原文件」。
- 配置里含明文真实 Key，探测返回给管理面的原文会把非虚拟 Key 掩码为 `sk-…abcd`，真实 Key 只在服务端使用。
- 项目级配置一并纳管。客户端打开工程时还会读该工程的 models.json，并在 `SmartMerge` 下用同 `id` 模型覆盖用户级，因此只改用户级会漏掉真实 Key。工程清单取自 WorkBuddy 自己的 `~/.workbuddy/workbuddy.db`（表 `workspaces(path, last_opened_at)`）：该表是唯一可靠的机器级列表，`~/.workbuddy/projects/<slug>` 的目录名有损，无法反推真实路径。数据库以只读句柄打开；WAL 被客户端占用时退化为把 `db`/`-wal`/`-shm` 复制到临时目录再读，全程不写该库。
- 每个工程探测 `.workbuddy/models.json` 与 `.codebuddy/models.json` 两处：客户端由产品配置（`dataLayout.configDir.projectDirName`）决定目录名，WorkBuddy 为 `.workbuddy`，原生 CodeBuddy 发行版为 `.codebuddy`，以实际存在者为准，两者都在则都纳管。
- 项目级文件由 Node 直接读写（绝对路径，不经过命令行通道），备份落在 Nexus 数据目录 `backups/workbuddy/<sha1>.json` 并按路径自描述，因此不会在用户仓库里留下 `.bak.anm`；移除配置时用户级与项目级一并逐字节还原。重复写入不覆盖已有备份，识别出备份本身是我们写出的内容时会清掉。
- 探测结果新增 `workbuddyProjects`（工程根、目录名、文件路径、条目数、已纳管数、脱敏原文），卡片按工程逐条展示；只有项目级文件、没有用户级文件时，卡片仍视为「已发现」，可直接接入。
- Windows 本机通道补了两处：配置读取改为 base64 读取文件字节（避免中文被 OEM 代码页破坏）；命令前置 `$ProgressPreference='SilentlyContinue'` 与 UTF-8 输出编码（避免进度记录 CLIXML 混入配置内容）。

### 9.2 npm 安装源探测与失败重试（2026-12）

国内网络装 Claude Code（Codex 同为 npm 分发，问题一样）的失败不是「连不上 registry.npmjs.org」，而是「元数据能拿、tarball 极慢」：npm 单请求默认超时 5 分钟、重试 2 次，一条死连接就能把 900s 的任务超时吃满；任务被杀后 `node_modules/.staging` 与写了一半的包目录留在全局前缀里，下一次换镜像重试反而撞 `ENOTEMPTY`/`EEXIST`，于是两次都失败。用户实测有效的手工做法是临时 `npm config set registry <镜像>` 再装完改回来。`npm-source.ts` 把这套做法固化下来，容器与本机共用：

- 用**真实包元数据**探测，不用 registry 根路径：`/` 由 CDN 边缘节点回答，通了不代表能装。探测 URL 形如 `https://registry.npmjs.org/@anthropic-ai%2fclaude-code`（scope 的 `/` 必须编码），记录状态码与耗时；curl 优先，wget / Invoke-WebRequest 兜底，同时用 `--speed-limit/--speed-time` 掐掉「有连接但没流量」的挂死请求。
- 排序规则：官方源不可达 → 先镜像；官方源耗时超过 `max(1.5s, 镜像×2)` → 先镜像；其余仍先官方源（镜像同步有延迟，网络好的时候没必要绕路）。实测同一台机器官方源 5.0–8.0s、镜像 0.7–1.7s，正好落在「先镜像」一侧。
- 每条 npm 命令补 `--fetch-retries=1 --fetch-timeout=60000`：坏网络下 1 分钟内失败换源，而不是耗到任务超时。
- 路线顺序：官方源 → 镜像（`--registry`）→ 镜像（临时 userconfig）→ 官方原生脚本（容器 `install.sh`，本机 `install.ps1`）。第三条是把用户 `~/.npmrc` 里除 `registry` 之外的配置（代理、私有源鉴权）原样复制到临时文件、追加镜像 `registry` 后用 `--userconfig` 指定，装完即删；等价于手工改配置再改回来，但绝不落盘到用户全局配置。
- 重试前先清理上次中断的残留：删全局前缀下本包的目录、同 scope 的平台子包与 `.staging`，只动本次要装的包。
- 全部路线失败时，错误信息里直接给出用户实测有效的手工命令（含改回官方源那一行）。

### 9.3 dsh-TUI provider 路由纳管（2026-12）

dsh-TUI（DeepSeek Harness 的终端前端）的模型接入既不是环境变量，也不是单一的「base + Key」配置文件，而是分散在三个自有文件里：

| 产物 | 位置 | 写入内容 |
| --- | --- | --- |
| provider 路由 | `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml`（`DSH_HOME` 默认 `~/.dsh`） | `llm-pi-ai.providers.nexus`：`baseURL` 指向网关 `/dsh/v1`，`apiKeyEnv: NEXUS_API_KEY`，`api: openai-completions`，`models` 列出钉选模型 |
| 密钥 | `$DSH_HOME/.credentials.yaml`（0600，由客户端写入，Nexus 沿用同一位置） | `NEXUS_API_KEY: <虚拟 Key>` |
| 当前选择 | `~/.dsh-tui/model.json` | `{provider: "nexus", model: "<模型>"}`，优先级高于 profile 里的默认值 |

- patch 层是用户自己的 YAML：可能含 `!!js` 表达式、MCP `insert` 行、其它 provider，而且每次 `/provider` 增删都会被客户端整文件重写。因此这里**不解析、不重新序列化**：定位顶层 `- id: llm-pi-ai` 行，在 `providers:` 下按行拼接 `nexus` 条目；重复接入只替换该条目，不会产生重复键；移除时按缩进剪掉条目，剪完 `providers` 为空就删掉这一层，整行只剩骨架就删整行，用户原始内容逐字节还原。遇到单行写法（`config: { ... }`）直接报错并提示先在 `/provider` 里展开一次，不做有损改写。
- 网关新增 `/dsh` 前缀：`/dsh/v1/chat/completions` → openai，`/dsh/v1/responses` → codex，只写到 `/dsh` 或 `/dsh/v1` 时默认 chat。dsh-TUI 的调用因此在用量里单独归因为 `dsh-tui`，不与 `/openai` 上的 Kimi 混淆。
- 三个文件各自保留 `<文件>.bak.anm`：只有「当前内容不含我们的标记（`nexus-gateway` 注释、`NEXUS_API_KEY`、`"provider": "nexus"`）」且没有既有备份时才备份，所以重复接入不会把网关配置误存成「用户原文件」；移除时若文件里还有用户自己加的条目就按内容剪除，只有文件本来就因我们而生（剪完为空）才回滚备份或删除。
- 客户端会热重载 patch 与 model.json，接入后无需重启进程；在会话里用 `/model` 选中 `nexus` 效果等同。
- 安装（本机实测整条链路后的最终形态）：`npm install -g @deepseek-ai/dsh@0.2.1-rc.5 @deepseek-harness-tui/dsh-tui@latest pnpm`（钉版号即 `catalog.ts` 的 `DSH_RUNTIME_PIN`），要求 Node `^22.19 || >=24`；三个包一起装、一起卸。三个包各有原因：
  - TUI 侧必须带显式 `@latest`：Harness 只发布预发布版本，裸包名被解析成 `*`，而 semver 的 `*` 不匹配预发布版本，直接报 `ETARGET`（实测踩到过）。元数据探测地址同理要剥掉标签，否则 `…%2fdsh-tui@latest` 在官方源与镜像都回 404，探测会把镜像误判为不可达。
  - 运行时侧**刻意钉版**、不跟 `@latest`：dsh-tui 0.20.2 的 `dsh` 适配器在 `cli/adapters/dsh/index.mjs` 里硬编码了一份校验清单（只到 `0.2.1-rc.5`），比它自己 `peerDependencies` 声明的范围（已含 `0.2.2-rc.5`）更窄。
  - `pnpm` 是 profile 自举的前提：全局包装的只是启动器，可运行的 TUI 在 `$DSH_HOME/profiles/dsh-tui`，由首次 `dsh-tui update` 通过 `dsh plugin` 装出来，而 `dsh plugin` 会把安装转发给 pnpm，缺了它直接拒绝启动。
- 本机安装后还有一步「补齐运行时」（`finalizeDshInstall`），这一步解决三个实测问题：
  - **PATH 不可见**：`dsh-tui` 从 `env.PATH` 定位引擎（`cli/adapters/dsh/locate.mjs`），而 Windows 上 npm 全局前缀常常不在 PATH 里，`dsh.cmd` 落在 TUI 永远不看的地方。步骤内把 `npm prefix -g` 前置到 PATH，并在探测脚本里同样按该前缀直接查 shim。
  - **用户自己的终端仍找不到命令**：只在安装步骤里前置 PATH 只作用于那一个子进程，用户在 PowerShell 里敲 `dsh-tui` 依旧报 `CommandNotFoundException`（实测）。所以收尾步骤把 `npm prefix -g`、其 `bin`、`%APPDATA%\npm` 追加进**用户级持久 PATH**（只追加、去重、不重写既有条目）。同时扫描「丢失分号被粘成一条」的异常条目（形如 `…\Roaming\npmc:\Users\…`）并在详情里提示，但**不自动改写**——自动重写用户的 PATH 一旦算错，代价远大于收益。
  - **profile 未自举**：跑一次 `update` 把 profile 落到磁盘。
  - **update 会把引擎顶出校验清单**：`update` 会把引擎对齐到 peer 允许的最新版（`0.2.2-rc.5`），于是「自举成功」反而让下次运行报 `ADAPTER_UNAVAILABLE`（端到端复现）。所以自举时设 `DSH_TUI_UPDATE_ENGINE=0` 禁止引擎对齐，自举前若发现引擎已被顶出清单就装回钉版。
  - PowerShell 里一律调 `npm.cmd` 而非裸 `npm`：后者会先命中 `npm.ps1`，在受限 `ExecutionPolicy` 下静默失败而退出码仍为 0。
- 容器与本机同一套文件语义，区别只在命令通道（`/bin/sh` 与 PowerShell），两侧都用 base64 传内容以免中文被代码页破坏。
- 「移除网关配置」与「卸载」是两件事：前者只把三个文件里我们写的内容剪掉（用户自己加的行保留）；后者额外删除真实安装。dsh-TUI 的完整卸载删：两个 npm 全局包、`dsh-tui`/`dst`/`dsh` 各后缀的 shim、profile 目录里的自举产物（`node_modules`、`package.json`、pnpm 锁文件、`.plugin-manager`），以及 Nexus 加入用户 PATH 的目录项。
- 卸载时刻意**不删**：`~/.dsh-tui/` 整个目录（会话历史、用量、设置都在这里，只删我们写进 `model.json` 的字段）、profile 里的 `cordis.patch.yml`/`cordis.yml`（用户的配置）、`pnpm`（可能与其它工具共用）。PATH 清理同理：`%APPDATA%\npm` 常被 Claude/Codex 共用，脚本会先看目录里是否还有它们的 shim，有则保留该 PATH 项，只删确实只剩 dsh 产物的目录；`dshPathRemovals()` 是这个判断的纯函数版本，有独立断言。PowerShell 数组字面量必须写成 `@(...)`，直接插 `JSON.stringify` 的 `[...]` 会被解析成索引表达式（隔离测试抓到过）。

## 10. 依赖自动补齐

点「一键安装」时，探测到运行时缺失或版本不足会就地补装：

- Node 版本不够 → 下载官方 tarball（`nodejs.org/dist`，失败自动退 `npmmirror`）解压到 `/usr/local/node-<ver>`，软链 `node/npm/npx` 进 `/usr/local/bin`，npm 全局前缀设为 `/usr/local`；Alpine/musl 改走 `apk add nodejs npm`。
- 缺 `pip` → 先 `python3 -m ensurepip`，再退包管理器；Python 版本低于要求时用 `uv` 拉一个独立解释器，不动系统 Python。
- 每一步作为独立步骤出现在「任务进度」里，失败时给出具体原因（断网、架构不支持、无包管理器等）。
- 注入的环境变量按工具分块（`# >>> ai-node-manager:<tool> >>>`），配一个工具不会冲掉另一个工具的变量。
- 配置前先做上游自检：把有真实 Key 且支持该协议的卡并行探一遍（空请求，不计费），优先选真能用的；某张卡的 Key 被上游拒绝时会自动跳过并在结果里写明原因。

## 11. 技术选型说明（与设计文档的差异）

设计文档推荐 Tauri（Rust + React）承载 GUI、Go 承载网关。实际交付采用 Node.js 22 + React/Vite/Tailwind 的一体化实现：

| 设计建议 | 本实现 | 原因 |
| --- | --- | --- |
| Tauri 桌面壳（Rust） | Electron 45 桌面壳，主进程托管窗口，服务端作为子进程以纯 Node 模式运行 | Electron 自带 Chromium + Node，一套运行时同时解决窗口和服务端运行环境，打包后双击即用；代价是安装包约 120 MB。前端是纯静态产物、服务端是单文件 mjs，迁 Tauri 时前者直接复用、后者作为 sidecar 保留，主进程逻辑约 200 行可平移 |
| Go 网关（独立进程） | 同进程内嵌网关（Node `http`/`https`） | 单进程部署本就更适合这个规模；省掉跨进程配置同步，热更新天然生效。网关模块与业务解耦（`server/src/gateway/*`），需要时可平移到 Go 或独立 Node 进程 |
| SQLite（better-sqlite3） | `node:sqlite`（Node 内置） | 零原生依赖、免编译 |
| OS Keychain 存 Key | AES-256-GCM + 机器绑定密钥 | 纯 Node 无法调用 Credential Manager；用等价强度方案替代，`core/crypto.ts` 接口已隔离 |
| Docker Engine API | 同（不依赖 docker CLI） | 已验证 Windows 命名管道直连 |

真实取舍的边界见 `docs/testing.md` §6。

## 12. 检查更新（GitHub Release）

「设置 → 关于 → 检查更新」调用本地 API `GET /api/system/update-check`，由服务端请求 `https://api.github.com/repos/conanyc/nexus/releases/latest`，与 `package.json` 的当前版本比较后返回结构化结果。

- 每次发版（`scripts/release.mjs`）用 `v<version>` 作 tag 创建 Release 并上传两个 exe，所以检查逻辑按 tag 取版本号（剥掉 `v`），按数值逐段比较 `major.minor.patch`，不使用 semver 依赖。
- 只认 `latest` 端点：草稿与预发布不参与，避免把未正式发布的包推给用户；tag 无法解析时不进入结果。
- 请求为只读、无需 Token：公开 Release 不需要凭证，因此客户端与服务端的检查过程都不接触 GitHub 凭据。带 `User-Agent` 与 API 版本头，8 秒超时。
- 网络失败、限流（HTTP 403）、仓库尚无 Release（404）都作为 `error` 字段随 `200` 返回，由 UI 就地展示；不向前端抛出原始异常，避免代理信息泄漏。
- 结果在"关于"面板展开显示：版本徽章、发布时间、Release 说明与资产下载链接。`target="_blank"` 外链由桌面壳的 `setWindowOpenHandler` 转到系统浏览器，不会替换管理界面。
- 版本号读取必须兼容两种布局：源码态 `server/src/api/system.ts` 可用 `../../../package.json`；打包态 `server.mjs` 位于 `<安装目录>/resources/server/`，该相对路径会解析到安装目录的上一级（实测报 `D:\softwares\package.json`），且服务端以 `ELECTRON_RUN_AS_NODE` 纯 Node 运行、读不到 asar 内的 manifest。因此 Electron 主进程把 `app.getVersion()` 经 `ANM_VERSION` 环境变量传给服务端，`appVersion()` 优先用它，再依次尝试几个候选路径，最后回退 `0.0.0`，**任何情况下都不抛异常**——否则 `/version` 与 `/update-check` 会一起 500。

## 13. 千帆价格自动同步

`node scripts/sync-qianfan-prices.mjs` 预览差异，加 `--apply` 写入；已配置每周一 09:00 自动抓取官网「模型服务计费」页更新。口径为活动价优先 + 高峰档、单位换算成元/百万 Token，只更新预设里已有的模型（不新增、不猜价），同时写入 `presets.ts`（新播种生效）与本机数据库别名（老用户生效）。官网改版导致解析失败时会报告错误、不写入。源码预设更新后需重新打包桌面版才生效；`--apply` 前建议先关闭运行中的应用，避免数据库占用。
