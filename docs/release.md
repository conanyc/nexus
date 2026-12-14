# 一键发布指南

> [English](release.en.md) | 中文版

`npm run release` 把发版的全流程串成一条命令：**打包 exe → 提交改动 → 打 tag → push → 创建 GitHub Release 并上传安装包**。版本号取自 `package.json` 的 `version` 字段。

## 1. 准备

### 1.1 GitHub 凭证

脚本按以下顺序取凭证，**不会写入仓库任何文件**：

1. 环境变量 `GH_TOKEN`（若已设置，优先使用）
2. 未设置时回落到 **Git 凭据管理器**（`git credential fill`，即 GCM 中已登录的 `github.com` 账号）

**推荐直接用第 2 种**：只要本机 Git 已登录过 GitHub（`git push` 不再要密码），就无需任何额外配置。可先验证：

```bash
printf "protocol=https\nhost=github.com\n\n" | git credential fill
```

会输出 `username=` 与 `password=`（明文，注意别外泄）。

若要用 Fine-grained PAT，权限至少包含：

- `Contents: read and write`（用于 push tag 和创建 Release）
- 仓库 `ycconancn/nexus` 的访问权限

在 PowerShell 中设置（仅当前会话生效）：

```powershell
$env:GH_TOKEN = "github_pat_xxxx"
```

若要持久化，用 `setx GH_TOKEN "github_pat_xxxx"`（新开的终端生效）。**注意：一旦设置了 `GH_TOKEN`，它会覆盖凭据管理器里的凭证**，权限不足时请先 `Remove-Item Env:GH_TOKEN` 清掉。

> 安全提醒：Token 等同于账号密码，不要提交到仓库、不要贴到聊天或日志里。若曾泄露，请到 GitHub Settings 撤销并重建。

### 1.2 改版本号

手动把 `package.json` 的 `version` 改成目标版本（如 `0.2.0`），脚本据此生成 tag `v0.2.0` 和产物文件名。若该 tag 已存在，脚本会拒绝发布并提示。

### 1.3 确认工作区

脚本默认会把所有未提交改动（`git add -A`）一起提交，提交信息为 `chore(release): vX.Y.Z`。如果只想发布已提交的内容，加 `--no-commit`（此时工作区必须干净）。

## 1.5 只在本机打包（不发版）

只想产出安装包、不提交也不发布时用 `npm run dist`；只要解包目录用 `npm run desktop:pack`。两者都调用 `scripts/pack.mjs`，与发版脚本采用同一套隔离策略：每次输出到 `.release-build/run-<时间戳>`，完成后把 exe 回拷到 `release/`，并顺带清理 `release/` 下历史遗留的 `win-unpacked*` 等中间目录。

不要绕开它直接执行 `electron-builder`：`electron-builder.yml` 把 `directories.output` 固定为 `release`，直跑会与历史产物混放，且极易撞上被锁的 `win-unpacked.tmp` 而报 `EBUSY`。

## 2. 先预览

强烈建议先跑一次 dry-run。它逐行打印将要执行的命令，**不打包、不提交、不联网**：

```powershell
npm run release -- --dry-run
```

## 3. 正式发布

```powershell
npm run release
```

执行流程：

1. 预检：版本号格式、GitHub 远端、tag 是否冲突、凭证、工作区状态、Nexus.exe 是否在运行（在运行时会提示先退出，避免 exe 被占用）。
2. 打包：清空 `NODE_OPTIONS`，生成图标，构建前后端，electron-builder 输出到 `.release-build/run-<时间戳>`。每次构建用全新子目录并尝试清理历史残留，因此上次失败遗留的 `win-unpacked.tmp`（曾导致 `EBUSY: default_app.asar`）不会再阻塞本次打包。
3. 回拷两个 exe 到 `release/`，删除本次临时目录；删除失败仅警告，因为该目录已被 gitignore 忽略，不影响 tag/push/Release。
4. `git add -A` → `git commit`（若有改动）→ `git tag -a vX.Y.Z` → `git push origin main` → `git push origin vX.Y.Z`。
5. 调用 GitHub REST API 创建 Release，上传 `Nexus-Setup-X.Y.Z.exe` 与 `Nexus-Portable-X.Y.Z.exe`。
6. 输出 Release 页面链接。

## 4. 可选参数

| 参数 | 作用 |
| --- | --- |
| `--dry-run` | 只预览每一步，不改状态、不联网 |
| `--skip-publish` | 打包 + tag + push，但不创建 GitHub Release |
| `--no-commit` | 不自动提交工作区改动（要求工作区已干净） |
| `--notes "文本"` | 自定义 Release 说明 |

也可以用环境变量 `RELEASE_NOTES` 提供说明文本。默认说明会列出两个下载文件和数据目录位置。

示例：只打 tag 并推送，不发 Release：

```powershell
npm run release -- --skip-publish
```

示例：tag 与 exe 已就绪，只补发 Release（失败恢复）：

```powershell
npm run release -- --publish-only
```

## 5. 失败处理

- **tag 已存在**：改 `package.json` 版本号，或 `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`。
- **Nexus.exe 正在运行**：退出应用后重试（exe 被占用会导致打包失败）。
- **凭证缺失或权限不足**：脚本会先打印「校验凭证权限（来源）」，按提示检查。
  - 来源是 `环境变量 GH_TOKEN`：检查该变量是否设了过期/权限不足的旧 token（`Remove-Item Env:GH_TOKEN` 可清掉，回落到凭据管理器）。
  - 来源是 `Git 凭据管理器`：用 `git credential fill` 确认能取到 `github.com` 凭证，必要时重新 `git push` 一次完成登录。
  - 报 `403 Resource not accessible by personal access token` 说明凭证对仓库没有 `Contents` 权限：细粒度 token 需在 `Settings → Repository permissions → Contents` 设为 `Read and write`（仅 `Read` 也不行，创建 Release 需要写）。
  - 脚本会在打包前先校验凭证（`GET /repos/:owner/:repo`），权限不足会立即退出，不会白等一次完整打包。
- **push 成功但 Release 上传失败**：tag 与 exe 都已就位，无需删 tag 重打。用 `npm run release -- --publish-only` 补发：它跳过打包/commit/tag/push，只创建 Release 并上传 `release/` 里已有的 exe；若 Release 已部分创建会复用，已上传的资产会跳过。网络类失败会打印具体 `cause` 并自动重试 3 次。
- **打包产物为空**：检查 `node scripts/build.mjs` 是否成功，以及 `electron-builder.yml` 的 target 配置。
- **`EBUSY: ...win-unpacked.tmp\resources\default_app.asar`**：复用固定输出目录时，上次失败残留的文件被锁。`npm run release` 与 `npm run dist` 都已改用时间戳子目录，重跑即可；该报错通常意味着绕过了脚本直接跑 `electron-builder`。若仍出现，关闭 Nexus 与资源管理器中打开该目录的窗口后再试。

打包临时目录 `.release-build/` 已加入 `.gitignore`，不会进仓库；`release/` 整个目录也被忽略，exe 只通过 GitHub Release 分发。
