# 桌面版（Windows EXE）打包与分发
> [English](desktop.en.md) | 中文版

把 Nexus 装成一个双击即用的 Windows 桌面程序：有自己的窗口、图标、托盘，不再依赖浏览器与命令行。

---

## 1. 产物

`npm run dist` 产出两个 exe（`release/` 目录）：

| 产物 | 体积 | 适用场景 |
| --- | --- | --- |
| `Nexus-Setup-<版本>.exe` | ≈ 116 MB | NSIS 安装包。可选安装目录、建桌面/开始菜单快捷方式、可在「应用和功能」中卸载 |
| `Nexus-Portable-<版本>.exe` | ≈ 106 MB | 便携单文件。双击即用，解压到 `%TEMP%` 运行，适合放 U 盘或给同事试用，不写注册表 |

另有 `release/win-unpacked/` 免安装目录版，用于调试（启动最快，改了资源直接替换即可）。

体积主要来自 Chromium 运行时（Electron 自带 Node 24，服务端无需另装 Node）。

## 2. 一条命令

```bash
cd ai-node-manager
npm install                # 首次：装前端依赖 + electron/electron-builder/esbuild
npm run dist               # 生成图标 → 构建前后端产物 → 打 exe
```

产物在 `release/`。只想快速看效果：

```bash
npm run desktop            # 构建后在开发态直接起窗口（不打包）
npm run desktop:pack       # 只生成 release/win-unpacked（不生成安装包，最快）
```

> 网络受限时，Electron 二进制与 NSIS 工具链会走镜像下载。命令里可显式指定：
> `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run dist`
> （`electron-builder.yml` 里已内置 Electron 镜像，通常无需额外设置。）

## 3. 进程模型

```
Nexus.exe（Electron 主进程）
├─ 窗口 / 托盘 / 菜单 / 窗口状态记忆
└─ 子进程：resources/server/server.mjs
     以 ELECTRON_RUN_AS_NODE=1 启动（纯 Node 模式，Electron 自带 Node 24）
     ├─ 管理面 127.0.0.1:8789   （REST + SSE + 托管 resources/web 静态站点）
     └─ 网关   0.0.0.0:8899     （容器可达，虚拟 Key 鉴权）
```

为什么服务端跑在子进程而不是主进程内：

1. 服务端持有 SQLite 句柄与 Docker 事件流，单独进程崩溃不会带走界面；
2. 服务端 stdout/stderr 单独落盘，排障时能直接看到 `docker exec` 的真实输出；
3. 关窗口 → 主进程退出 → 子进程收到 SIGTERM 一并结束，不留僵尸进程（已实测：端口立即释放）。

### 文件与数据位置

| 内容 | 路径 |
| --- | --- |
| 程序本体 | 安装目录（默认 `%LOCALAPPDATA%\Programs\Nexus`） |
| 前端与服务端产物 | 安装目录下 `resources\web`、`resources\server` |
| 数据库 / 设置 / 密钥 | `%APPDATA%\ai-node-manager\`（**与命令行版共用**，切换方式不丢数据） |
| 桌面版日志 | `%APPDATA%\ai-node-manager\logs\desktop.log`（超 4 MB 自动轮转为 `desktop.old.log`） |
| 窗口大小/位置 | `%APPDATA%\Nexus\window-state.json` |

菜单「文件 → 打开数据目录 / 打开日志」可直接跳转；托盘右键也有同样入口。

## 4. 与命令行版的关系

同一套服务端与前端，桌面版只是多了一个原生窗口外壳：

- 数据、密钥、设置、用量记录完全共用，两种启动方式可以交替使用（同一时间只能跑一个实例，桌面版有单实例锁，重复双击会聚焦已有窗口）。
- 数据库里存的是**主机绑定加密**的真实 Key，无论从哪端启动都能解密。
- 如果桌面版已占用 8789，`npm start` 会因端口冲突报错；反之亦然。端口可在「设置」页改，改完重启程序生效。

## 5. 首次运行会遇到什么（如实说明）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 蓝色 SmartScreen 提示「Windows 已保护你的电脑」 | 安装包未做代码签名（见 §8） | 点「更多信息」→「仍要运行」。企业内分发建议做签名或加白 |
| Windows 防火墙弹窗询问是否允许网络访问 | 网关监听 `0.0.0.0:8899`，需要容器访问 | 允许「专用网络」。若只用本机 Docker Desktop 且走 `host.docker.internal`，也可勾选取消其中一个网络类型 |
| 界面能开，但节点显示「离线」 | Docker Desktop 未启动 / 未登录 / 管道不可用 | 启动 Docker Desktop，等鲸鱼图标常驻后点「刷新」 |
| 启动后弹窗「服务未就绪（45 秒）」 | 8789 被占用（多为另一实例或命令行版仍在跑） | 关掉占用进程，或改 `settings.json` 的 `apiPort` |
| 双击后窗口一闪就没了 | 极少见：系统环境里存在 `ELECTRON_RUN_AS_NODE=1` 全局变量，Electron 会以 Node 模式启动 | 在系统环境变量里删除该项后重启电脑 |

## 6. 排障

1. **先看日志**：`%APPDATA%\ai-node-manager\logs\desktop.log`。每行前缀 `·` 是服务端 stdout，`!` 是 stderr。
2. **白屏**：窗口内按 `F12` 打开开发者工具看控制台；常见原因是杀毒软件隔离了 `resources\web\assets` 下的 js。
3. **网关不通**：容器内执行 `wget -qO- http://host.docker.internal:8899/health`；确认「网关」页显示「运行中」，端口与设置页一致。
4. **想彻底重来**：退出程序 → 删除 `%APPDATA%\ai-node-manager`（会丢提供商 Key 与用量记录）→ 重新启动。建议先备份该目录。

## 7. 卸载

- 安装版：「设置 → 应用 → 已安装的应用 → Nexus → 卸载」，或控制面板卸载。
- 卸载**不会**删除 `%APPDATA%\ai-node-manager`（`deleteAppDataOnUninstall: false`），重装后数据仍在。需要清干净就手动删该目录。
- 便携版：直接删 exe；`%TEMP%` 下的解压目录会自动清理。

## 8. 代码签名（可选，消除 SmartScreen）

拿到代码签名证书（OV/EV）后，在 `electron-builder.yml` 的 `win` 段加入：

```yaml
win:
  signingHashAlgorithms: [sha256]
  certificateFile: build/cert.pfx        # 或改用 cloud signing
  certificatePassword: ${env.CSC_KEY_PASSWORD}
```

然后 `set CSC_KEY_PASSWORD=你的密码 && npm run dist`。没证书就用便携版内部分发，或让 IT 把 exe 哈希加白。

## 9. 定制

| 想改什么 | 改哪里 |
| --- | --- |
| 产品名 / 窗口标题 | `package.json` 的 `productName`，`electron-builder.yml` 的 `productName`、`nsis.shortcutName` |
| 图标 | 替换 `scripts/make-icon.mjs` 的绘制逻辑（或直接把 256×256 的 `build/icon.ico` 覆盖），再 `npm run dist` |
| 版本号 | `package.json` 的 `version`（exe 文件名与「关于」对话框都读它） |
| 默认端口 | `server/src/core/config.ts` 的 `DEFAULT_SETTINGS`（仅影响全新数据目录） |
| 安装包外观 | `electron-builder.yml` 的 `nsis` 段（`oneClick` / `perMachine` / 安装目录可选等） |

## 10. 打包配置要点（`electron-builder.yml`）

- `files: desktop/**` —— asar 里只放主进程代码与图标（约 24 KB），构建工具不进包。
- `extraResources` —— `server/dist/server.mjs`（单文件，89 KB）与 `web/dist` 放进 `resources/`，因此**服务端不需要 asar 支持**，也不会被 asar 的只读特性绊到。
- `compression: maximum` —— NSIS 用最大压缩，安装包从 ~250 MB 压到 ~116 MB。
- `requestedExecutionLevel: asInvoker` —— 桌面管理工具不需要管理员权限，避免 UAC 每次弹窗。
- `electronDownload.mirror` —— 国内网络直接从镜像取 Electron 二进制。

## 11. 已验证项（本机实测）

| 项目 | 结果 |
| --- | --- |
| `npm run dist` 全流程 | 通过，产出 Setup 116.0 MB / Portable 105.5 MB |
| 打包后启动 | 窗口正常渲染完整看板，控制台 0 error / 0 warning |
| 服务端子进程 | 打包态 `Nexus.exe` + `ELECTRON_RUN_AS_NODE=1` 成功拉起，Docker 管道连通、发现 8 个容器 |
| 数据复用 | 与命令行版共用 `%APPDATA%\ai-node-manager`，历史用量与纳管状态直接可见 |
| 冒烟校验（对运行中的桌面版执行 `npm run smoke`） | 16/16 通过 |
| 关窗口退出 | 进程退出码 0，服务端收到 SIGTERM，8789/8899 端口立即释放，无残留进程 |
| 便携版 | 自解压后同样可用，窗口与 API 全通 |

> 未验证项：代码签名（无证书）、Windows 10 21H2 以下旧系统、非 x64 架构（arm64 需在 `win.target.arch` 增加并在 arm 机器上打）。
