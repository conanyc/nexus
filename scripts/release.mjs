#!/usr/bin/env node
/**
 * Nexus 一键发布：打包 exe → 提交 → 打 tag → push → GitHub Release 上传
 *
 * 用法（Windows PowerShell）：
 *   npm run release
 *   npm run release -- --dry-run
 *
 * Git Bash：
 *   npm run release -- --dry-run
 *
 * 选项：
 *   --dry-run       只预览每一步，不改任何状态、不联网发布
 *   --skip-publish  打包 + tag + push，但不创建 GitHub Release
 *   --no-commit     不自动提交工作区改动（要求工作区已干净）
 *   --notes "..."   自定义 Release 说明（也可用 RELEASE_NOTES 环境变量）
 *
 * 凭证：优先读环境变量 GH_TOKEN；未设置时回落到 Git 凭据管理器
 * （`git credential fill`，即 GCM 中已登录的 github.com 账号）。
 * 凭证只在内存中使用，永不写入仓库任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const SKIP_PUBLISH = args.includes('--skip-publish');
const NO_COMMIT = args.includes('--no-commit');
const TMP_OUT = path.join(ROOT, '.release-build');

const notesIdx = args.indexOf('--notes');
if (notesIdx >= 0 && (!args[notesIdx + 1] || args[notesIdx + 1].startsWith('--'))) {
  console.error('[release] 错误：--notes 后需要一段说明文本。');
  process.exit(1);
}
const RELEASE_NOTES = (notesIdx >= 0 ? args[notesIdx + 1] : process.env.RELEASE_NOTES) || '';

function fail(msg) {
  console.error(`\n[release] 错误：${msg}`);
  process.exit(1);
}

function step(msg) {
  console.log(`\n[release] ${msg}`);
}

/** 从 Git 凭据管理器读取 github.com 的凭证（GCM / cache 等 helper） */
function ghTokenFromGit() {
  const r = spawnSync('git', ['credential', 'fill'], {
    cwd: ROOT,
    encoding: 'utf8',
    input: 'protocol=https\nhost=github.com\n\n',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  if (r.status !== 0) return '';
  const m = (r.stdout || '').match(/^password=(.*)$/m);
  return m ? m[1].trim() : '';
}

let tokenCache;

/** 凭证：优先 GH_TOKEN，其次 Git 凭据管理器；只解析一次并缓存 */
function getToken() {
  if (tokenCache === undefined) tokenCache = process.env.GH_TOKEN || ghTokenFromGit();
  return tokenCache;
}

/** 凭证来源描述（用于日志，不含明文） */
function tokenSource() {
  if (process.env.GH_TOKEN) return '环境变量 GH_TOKEN';
  return 'Git 凭据管理器（git credential fill）';
}

/** GitHub API 请求头 */
function ghHeaders() {
  return {
    Authorization: `Bearer ${getToken()}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'nexus-release-script',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/** 只读 git 命令 */
function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.trim();
}

/** 会改变状态的 git 命令；dry-run 只打印 */
function gitMut(args) {
  const line = `git ${args.join(' ')}`;
  step(line);
  if (DRY) return;
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) fail(`命令失败：${line}\n${r.stderr || r.stdout}`);
}

/** 外部命令；dry-run 只打印。清空 NODE_OPTIONS 规避本机 shim 注入 */
function run(cmd, cmdArgs, extraEnv = {}) {
  const line = [cmd, ...cmdArgs].join(' ');
  step(line);
  if (DRY) return;
  const r = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv, NODE_OPTIONS: '' },
  });
  if (r.status !== 0) fail(`命令失败：${line}`);
}

async function main() {
  // ---------- 预检 ----------
  step('预检：版本、远端、tag、凭证、工作区');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const tag = `v${version}`;
  if (!/^\d+\.\d+\.\d+/.test(version)) fail(`package.json 版本号不合法：${version}`);

  const remote = git(['remote', 'get-url', 'origin']);
  const m = remote && remote.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/);
  if (!m) fail(`origin 不是 GitHub 地址：${remote}`);
  const [owner, repo] = [m[1], m[2]];

  const branch = git(['branch', '--show-current']);
  if (!branch) fail('无法获取当前分支名');

  if (git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`])) {
    fail(`tag ${tag} 已存在。请先手动改 package.json 版本号，或删除旧 tag：git tag -d ${tag}`);
  }

  const dirty = git(['status', '--porcelain']);
  if (dirty && NO_COMMIT) fail('工作区有未提交改动，但指定了 --no-commit。请先自行提交。');
  if (DRY) {
    console.log(`  版本 ${version} / tag ${tag} / 分支 ${branch} / 远端 ${owner}/${repo}`);
    console.log(`  未提交改动 ${dirty ? dirty.split('\n').length : 0} 项`);
    console.log(`  凭证来源 ${tokenSource()}（dry-run 不解析）`);
  }

  // Windows 上若应用正在运行，回拷 exe 会被占用；提前拦截并给出人话提示
  if (!DRY && process.platform === 'win32') {
    const tl = spawnSync('tasklist', [], { encoding: 'utf8' });
    if (tl.status === 0 && /Nexus\.exe/i.test(tl.stdout || '')) {
      fail('检测到 Nexus.exe 正在运行，exe 会被占用导致打包失败。请先退出应用再重试。');
    }
  }

  if (!DRY && !SKIP_PUBLISH && !getToken()) {
    fail(
      '缺少可用凭证：GH_TOKEN 未设置，且无法从 Git 凭据管理器读取 github.com 凭证。\n' +
        '请先 `git credential fill` 登录，或设置 GH_TOKEN。详见 docs/release.md。'
    );
  }

  // 凭证预检：token 权限不足时立刻失败，避免白等一次完整打包
  if (!DRY && !SKIP_PUBLISH) {
    step(`校验凭证权限（${tokenSource()}）`);
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: ghHeaders() });
    if (!res.ok) {
      const detail = await res.text();
      fail(
        `当前凭证无法访问 ${owner}/${repo}（HTTP ${res.status}）：${detail.slice(0, 300)}\n` +
          '请确认凭证未过期，且对该仓库有 Contents 读写权限（细粒度 token：Settings → Repository permissions → Contents → Read and write）。'
      );
    }
    const info = await res.json();
    if (info.permissions && info.permissions.push !== true) {
      fail('当前凭证对该仓库没有写权限，无法创建 Release。请为 token 添加 Contents: Read and write 权限后重试。');
    }
  }

  // ---------- 打包 ----------
  step(`打包 exe（临时目录 ${path.relative(ROOT, TMP_OUT)}，避免文件锁）`);
  if (!DRY) {
    fs.rmSync(TMP_OUT, { recursive: true, force: true });
    fs.mkdirSync(TMP_OUT, { recursive: true });
    // 打包时清掉 WorkBuddy 注入的 NODE_OPTIONS，并统一走 Electron 镜像
    process.env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
    process.env.ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';
  }
  run('node', ['scripts/make-icon.mjs']);
  run('node', ['scripts/build.mjs']);
  // --publish never：npm run release 会让 electron-builder 触发隐式发布，
  // 这里由脚本自己创建 Release，必须关掉，否则打包结束后会先去调 GitHub API 而失败
  run('node', [
    'node_modules/electron-builder/cli.js',
    '--config',
    'electron-builder.yml',
    '--publish',
    'never',
    `-c.directories.output=${TMP_OUT}`,
  ]);

  const exeNames = DRY
    ? [`Nexus-Setup-${version}.exe`, `Nexus-Portable-${version}.exe`]
    : fs.readdirSync(TMP_OUT).filter((f) => f.endsWith('.exe'));
  if (!DRY && exeNames.length === 0) fail('打包产物中没有 exe，请检查 electron-builder 输出。');

  if (!DRY) {
    step('回拷 exe 到 release/，然后删除临时打包目录');
    fs.mkdirSync(path.join(ROOT, 'release'), { recursive: true });
    for (const name of exeNames) {
      fs.copyFileSync(path.join(TMP_OUT, name), path.join(ROOT, 'release', name));
      console.log(`  release/${name}`);
    }
    // 在任何 git 操作前清掉临时目录，避免被 git add -A 收进去
    fs.rmSync(TMP_OUT, { recursive: true, force: true });
  }

  // ---------- 提交 / 打 tag / 推送 ----------
  if (dirty && !NO_COMMIT) {
    gitMut(['add', '-A']);
    gitMut(['commit', '-m', `chore(release): ${tag}`]);
  }
  gitMut(['tag', '-a', tag, '-m', `Release ${tag}`]);
  gitMut(['push', 'origin', branch]);
  gitMut(['push', 'origin', tag]);

  // ---------- GitHub Release ----------
  if (SKIP_PUBLISH) {
    step('跳过 GitHub Release（--skip-publish）');
  } else {
    const body = RELEASE_NOTES || [
      `## Nexus ${tag}`,
      '',
      'Windows 桌面版，包含 NSIS 安装包与免安装便携版。',
      '',
      '### 下载',
      ...exeNames.map((n) => `- \`${n}\`${n.includes('Setup') ? ' —— 安装包（可选目录、快捷方式、可卸载）' : ' —— 便携单文件（双击即用）'}`),
      '',
      '### 说明',
      '应用数据位于 `%APPDATA%\\ai-node-manager`，与旧版本共用，升级不会丢失数据。',
    ].join('\n');

    step(`创建 GitHub Release ${tag} 并上传 ${exeNames.length} 个 exe`);
    if (!DRY) {
      const headers = ghHeaders();
      const createRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: tag, name: `Nexus ${tag}`, body, draft: false, prerelease: false }),
      });
      if (!createRes.ok) {
        const detail = await createRes.text();
        fail(`创建 Release 失败（HTTP ${createRes.status}）：${detail.slice(0, 300)}`);
      }
      const release = await createRes.json();
      console.log(`  Release: ${release.html_url}`);

      const uploadBase = release.upload_url.split('{')[0];
      for (const name of exeNames) {
        const file = fs.readFileSync(path.join(ROOT, 'release', name));
        const upRes = await fetch(`${uploadBase}?name=${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        if (!upRes.ok) {
          const detail = await upRes.text();
          fail(`上传 ${name} 失败（HTTP ${upRes.status}）：${detail.slice(0, 300)}`);
        }
        console.log(`  已上传 ${name} (${(file.length / 1048576).toFixed(1)} MB)`);
      }
    }
  }

  step(DRY ? '预览结束（未改动任何状态）' : `发布完成：${tag}`);
}

main().catch((e) => fail(e.stack || e.message || String(e)));