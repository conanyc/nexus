#!/usr/bin/env node
/**
 * Nexus one-click release: build exe → commit → tag → push → upload to GitHub Release
 *
 * Usage (Windows PowerShell):
 *   npm run release
 *   npm run release -- --dry-run
 *
 * Git Bash:
 *   npm run release -- --dry-run
 *
 * Options:
 *   --dry-run       Preview every step without changing state or publishing
 *   --skip-publish  Build + tag + push, but skip creating the GitHub Release
 *   --no-commit     Do not auto-commit working-tree changes (requires a clean tree)
 *   --publish-only  Skip build/commit/tag/push; publish the exe files already in release/
 *   --notes "..."   Custom Release notes (or use the RELEASE_NOTES env var)
 *
 * Credentials: prefers the GH_TOKEN env var; falls back to the Git credential
 * manager (`git credential fill`, i.e. the github.com account already signed in
 * via GCM) when unset. Credentials are used in memory only and never written
 * to any file in the repo.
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
const PUBLISH_ONLY = args.includes('--publish-only');
// Each run gets a fresh child directory. Reusing a fixed output dir lets a stale/locked
// `win-unpacked.tmp` from a previous failed build break electron-builder with EBUSY.
const TMP_ROOT = path.join(ROOT, '.release-build');
const TMP_OUT = path.join(TMP_ROOT, `run-${Date.now()}`);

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

/**
 * Remove a build temp directory with retries (Windows Defender / electron-builder hold short-lived
 * handles on freshly written files). Cleanup is always best-effort: the directory is gitignored and
 * each run uses a fresh child dir, so a locked leftover cannot block the current build.
 */
function removeTempDir(dir, { attempts = 4, pauseMs = 800 } = {}) {
  const sleep = (ms) => {
    // Atomics.wait keeps the event loop free of timers and works in plain Node on Windows
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  let lastError = '';
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
      lastError = '目录仍存在';
    } catch (e) {
      lastError = e.code ?? e.message ?? String(e);
    }
    if (i < attempts - 1) sleep(pauseMs);
  }
  const rel = path.relative(ROOT, dir);
  console.warn(`[release] 警告：临时目录 ${rel} 清理失败（${lastError}）。`);
  console.warn('  该目录已在 .gitignore 中，不影响发版；下次构建会再次尝试清理。');
  return false;
}

/** Read github.com credentials from the Git credential manager (GCM / cache or another helper) */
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

/** Credentials: prefer GH_TOKEN, then the Git credential manager; resolve once and cache */
function getToken() {
  if (tokenCache === undefined) tokenCache = process.env.GH_TOKEN || ghTokenFromGit();
  return tokenCache;
}

/** Credential source description (for logs, never contains the secret) */
function tokenSource() {
  if (process.env.GH_TOKEN) return '环境变量 GH_TOKEN';
  return 'Git 凭据管理器（git credential fill）';
}

/** GitHub API request headers */
function ghHeaders() {
  return {
    Authorization: `Bearer ${getToken()}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'nexus-release-script',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/**
 * fetch with a timeout and a useful error message.
 *
 * A bare `TypeError: fetch failed` hides the cause (ECONNRESET, proxy refusal, TLS, ...), which made the
 * Release step impossible to diagnose. Surface `e.cause` and the target URL so the next failure says
 * exactly what broke. Injected NODE_OPTIONS / TLS overrides from desktop wrappers are cleared here as
 * they are for child processes.
 */
async function apiFetch(url, init = {}, { timeoutMs = 30000, attempts = 3 } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      last = e;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      }
    }
  }
  const cause = last?.cause;
  const detail = [cause?.code, cause?.message, last?.name].filter(Boolean).join(' / ');
  throw new Error(`请求 ${url} 失败（重试 ${attempts} 次）：${detail || last?.message || last}`);
}

/** Read-only git command */
function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.trim();
}

/** State-changing git command; dry-run only prints */
function gitMut(args) {
  const line = `git ${args.join(' ')}`;
  step(line);
  if (DRY) return;
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) fail(`命令失败：${line}\n${r.stderr || r.stdout}`);
}

/** External command; dry-run only prints. Clear NODE_OPTIONS to avoid local shim injection */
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
  // ---------- Preflight ----------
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

  // A publish-only retry is expected to run after the tag was already pushed
  if (!PUBLISH_ONLY && git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`])) {
    fail(`tag ${tag} 已存在。请先手动改 package.json 版本号，或删除旧 tag：git tag -d ${tag}`);
  }
  if (PUBLISH_ONLY) {
    const missing = [`Nexus-Setup-${version}.exe`, `Nexus-Portable-${version}.exe`]
      .filter((n) => !fs.existsSync(path.join(ROOT, 'release', n)));
    if (missing.length) fail(`--publish-only 需要已打包的 exe，缺少：${missing.join('、')}`);
  }

  const dirty = git(['status', '--porcelain']);
  if (dirty && NO_COMMIT) fail('工作区有未提交改动，但指定了 --no-commit。请先自行提交。');
  if (DRY) {
    console.log(`  版本 ${version} / tag ${tag} / 分支 ${branch} / 远端 ${owner}/${repo}`);
    console.log(`  未提交改动 ${dirty ? dirty.split('\n').length : 0} 项`);
    console.log(`  凭证来源 ${tokenSource()}（dry-run 不解析）`);
  }

  // On Windows, a running app locks the exe during copy-back; fail early with a clear message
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

  // Credential preflight: fail fast on insufficient permissions instead of waiting through a full build
  if (!DRY && !SKIP_PUBLISH) {
    step(`校验凭证权限（${tokenSource()}）`);
    const res = await apiFetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: ghHeaders() });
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

  // ---------- Build ----------
  if (PUBLISH_ONLY) step(`仅发布：使用 release/ 中已有的 ${version} 安装包，跳过打包与 git 操作`);
  else step(`打包 exe（临时目录 ${path.relative(ROOT, TMP_OUT)}，避免文件锁）`);
  if (!DRY && !PUBLISH_ONLY) {
    // Fresh directory per run: no stale win-unpacked.tmp can collide. Best-effort sweep of old runs,
    // but never fatal here — a locked leftover from an earlier crash must not block a new build.
    if (fs.existsSync(TMP_ROOT)) {
      // Legacy builds used .release-build directly; sweep those artifacts too (win-unpacked.tmp in
      // particular is what caused the EBUSY failure). Never fatal: a locked leftover cannot block us now.
      for (const old of fs.readdirSync(TMP_ROOT)) {
        if (/^run-\d+$/.test(old) || ['win-unpacked', 'win-unpacked.tmp', 'builder-effective-config.yaml'].includes(old)) {
          removeTempDir(path.join(TMP_ROOT, old));
        }
      }
    }
    fs.mkdirSync(TMP_OUT, { recursive: true });
    // Clear NODE_OPTIONS injected by WorkBuddy during the build, and use the Electron mirrors uniformly
    process.env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
    process.env.ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';
  }
  if (!PUBLISH_ONLY) {
    run('node', ['scripts/make-icon.mjs']);
    run('node', ['scripts/build.mjs']);
    // --publish never: npm run release would make electron-builder trigger an implicit publish.
    // This script creates the Release itself, so it must be disabled or the build would call the GitHub API and fail
    run('node', [
      'node_modules/electron-builder/cli.js',
      '--config',
      'electron-builder.yml',
      '--publish',
      'never',
      `-c.directories.output=${TMP_OUT}`,
    ]);
  }

  const exeNames = DRY || PUBLISH_ONLY
    ? [`Nexus-Setup-${version}.exe`, `Nexus-Portable-${version}.exe`]
    : fs.readdirSync(TMP_OUT).filter((f) => f.endsWith('.exe'));
  if (!DRY && exeNames.length === 0) fail('打包产物中没有 exe，请检查 electron-builder 输出。');

  if (!DRY && !PUBLISH_ONLY) {
    step('回拷 exe 到 release/，然后删除临时打包目录');
    fs.mkdirSync(path.join(ROOT, 'release'), { recursive: true });
    for (const name of exeNames) {
      fs.copyFileSync(path.join(TMP_OUT, name), path.join(ROOT, 'release', name));
      console.log(`  release/${name}`);
    }
    // Best-effort cleanup: the dir is gitignored, so stale handles must not abort tag/push
    removeTempDir(TMP_OUT);
  }

  // ---------- Commit / tag / push ----------
  if (!PUBLISH_ONLY) {
    if (dirty && !NO_COMMIT) {
      gitMut(['add', '-A']);
      gitMut(['commit', '-m', `chore(release): ${tag}`]);
    }
    gitMut(['tag', '-a', tag, '-m', `Release ${tag}`]);
    gitMut(['push', 'origin', branch]);
    gitMut(['push', 'origin', tag]);
  }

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
      // Idempotent: a failed upload may leave the Release behind. Reuse it instead of colliding on tag.
      const existing = await apiFetch(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`, { headers });
      let release;
      if (existing.ok) {
        release = await existing.json();
        console.log(`  Release 已存在，复用：${release.html_url}`);
      } else if (existing.status === 404) {
        const createRes = await apiFetch(`https://api.github.com/repos/${owner}/${repo}/releases`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ tag_name: tag, name: `Nexus ${tag}`, body, draft: false, prerelease: false }),
        });
        if (!createRes.ok) {
          const detail = await createRes.text();
          fail(`创建 Release 失败（HTTP ${createRes.status}）：${detail.slice(0, 300)}`);
        }
        release = await createRes.json();
        console.log(`  Release: ${release.html_url}`);
      } else {
        fail(`查询 Release 失败（HTTP ${existing.status}）：${(await existing.text()).slice(0, 300)}`);
      }

      const uploadBase = release.upload_url.split('{')[0];
      const have = new Set((release.assets ?? []).map((a) => a.name));
      for (const name of exeNames) {
        if (have.has(name)) {
          console.log(`  已存在，跳过 ${name}`);
          continue;
        }
        const file = fs.readFileSync(path.join(ROOT, 'release', name));
        // 120 MB over a filtered connection can outlive the default timeout
        const upRes = await apiFetch(`${uploadBase}?name=${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/octet-stream' },
          body: file,
        }, { timeoutMs: 300000, attempts: 3 });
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