# 一键发布指南

> [English](release.en.md) | 中文版

`npm run release` 把发版的全流程串成一条命令：**打包 exe → 提交改动 → 打 tag → push → 创建 GitHub Release 并上传安装包**。版本号取自 `package.json` 的 `version` 字段。

## 1. 准备

### 1.1 GitHub Token

脚本只从环境变量 `GH_TOKEN` 读取凭证，**不会写入仓库任何文件**。需要 Fine-grained PAT，权限至少包含：

- `Contents: read and write`（用于 push tag 和创建 Release）
- 仓库 `ycconancn/nexus` 的访问权限

在 PowerShell 中设置（仅当前会话生效）：

```powershell
$env:GH_TOKEN = "github_pat_xxxx"
```

若要持久化，用 `setx GH_TOKEN "github_pat_xxxx"`（新开的终端生效）。

> 安全提醒：Token 等同于账号密码，不要提交到仓库、不要贴到聊天或日志里。若曾泄露，请到 GitHub Settings 撤销并重建。

### 1.2 改版本号

手动把 `package.json` 的 `version` 改成目标版本（如 `0.2.0`），脚本据此生成 tag `v0.2.0` 和产物文件名。若该 tag 已存在，脚本会拒绝发布并提示。

### 1.3 确认工作区

脚本默认会把所有未提交改动（`git add -A`）一起提交，提交信息为 `chore(release): vX.Y.Z`。如果只想发布已提交的内容，加 `--no-commit`（此时工作区必须干净）。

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
2. 打包：清空 `NODE_OPTIONS`，生成图标，构建前后端，electron-builder 输出到临时目录 `.release-build`。
3. 回拷两个 exe 到 `release/`，删除临时目录。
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

## 5. 失败处理

- **tag 已存在**：改 `package.json` 版本号，或 `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`。
- **Nexus.exe 正在运行**：退出应用后重试（exe 被占用会导致打包失败）。
- **GH_TOKEN 缺失或权限不足**：检查环境变量与 PAT 的 `Contents` 权限。
  - 报 `403 Resource not accessible by personal access token` 说明 token 对仓库没有 `Contents` 权限：细粒度 token 需在 `Settings → Repository permissions → Contents` 设为 `Read and write`（仅 `Read` 也不行，创建 Release 需要写）。
  - 脚本会在打包前先校验 token（`GET /repos/:owner/:repo`），权限不足会立即退出，不会白等一次完整打包。
- **push 成功但 Release 上传失败**：tag 已推到远端，可到 GitHub 页面手动补建 Release，或修复后重跑（需先删远端 tag）。
- **打包产物为空**：检查 `node scripts/build.mjs` 是否成功，以及 `electron-builder.yml` 的 target 配置。

打包临时目录 `.release-build/` 已加入 `.gitignore`，不会进仓库；`release/` 整个目录也被忽略，exe 只通过 GitHub Release 分发。
