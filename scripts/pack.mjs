#!/usr/bin/env node
/**
 * Local packaging entry (npm run dist / desktop:pack): icons -> build -> electron-builder.
 *
 * Why this exists instead of calling electron-builder directly:
 * electron-builder.yml pins `directories.output: release`, so every run reuses the same output
 * directory and collides with leftovers from a previous build. On Windows a stale, still-locked
 * `win-unpacked.tmp/resources/default_app.asar` then aborts the build with EBUSY — observed twice.
 *
 * So each run builds into a fresh `run-<timestamp>` directory under `.release-build/`, then copies
 * only the produced exes into `release/` (where releases are collected). Cleanup is best-effort.
 *
 * Usage:
 *   node scripts/pack.mjs           # full installers (nsis + portable)
 *   node scripts/pack.mjs --dir     # unpacked directory only (desktop:pack)
 *   node scripts/pack.mjs --skip-build  # skip make-icon/build (already built)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const DIR_ONLY = args.includes('--dir');
const SKIP_BUILD = args.includes('--skip-build');

const TMP_ROOT = path.join(ROOT, '.release-build');
const OUT_DIR = path.join(TMP_ROOT, `run-${Date.now()}`);
const RELEASE_DIR = path.join(ROOT, 'release');
function step(msg) {
  console.log(`\n[pack] ${msg}`);
}

function fail(msg) {
  console.error(`\n[pack] 错误：${msg}`);
  process.exit(1);
}

/** Best-effort removal: a locked gitignored leftover must never fail the build */
function removeDir(dir, attempts = 3, pauseMs = 600) {
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch {
      if (i < attempts - 1) sleep(pauseMs);
    }
  }
  if (fs.existsSync(dir)) {
    console.warn(`[pack] 警告：${path.relative(ROOT, dir)} 未能清理（已忽略，不影响本次构建）`);
    return false;
  }
  return true;
}

function run(label, cmd, cmdArgs, extraEnv = {}) {
  step(label);
  const r = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv, NODE_OPTIONS: '' },
  });
  if (r.status !== 0) fail(`命令失败：${cmd} ${cmdArgs.join(' ')}`);
}

step('清理历史构建目录（best-effort）');
if (fs.existsSync(TMP_ROOT)) {
  for (const name of fs.readdirSync(TMP_ROOT)) {
    if (/^run-\d+$/.test(name)) removeDir(path.join(TMP_ROOT, name));
  }
}
// Older builds ran electron-builder straight into release/, leaving unpacked trees and a .tmp dir
// that can be locked. Only these build-intermediate names are removed — never an .exe.
if (fs.existsSync(RELEASE_DIR)) {
  const intermediates = ['.old-unpacked', '.old-unpacked-tmp', 'unpacked-latest', 'win-unpacked', 'win-unpacked.tmp'];
  for (const name of intermediates) {
    const p = path.join(RELEASE_DIR, name);
    if (fs.existsSync(p)) removeDir(p);
  }
}
fs.mkdirSync(OUT_DIR, { recursive: true });
console.log(`  输出目录 ${path.relative(ROOT, OUT_DIR)}`);

if (!SKIP_BUILD) {
  run('生成图标', 'node', ['scripts/make-icon.mjs']);
  run('构建前后端', 'node', ['scripts/build.mjs']);
}

const builderArgs = [
  'node_modules/electron-builder/cli.js',
  '--config',
  'electron-builder.yml',
  '--publish',
  'never',
  `-c.directories.output=${OUT_DIR}`,
];
if (DIR_ONLY) builderArgs.push('--dir');

// Mirror settings keep the Electron download off a blocked connection
run(DIR_ONLY ? '打包（目录模式）' : '打包安装包', 'node', builderArgs, {
  ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: 'https://npmmirror.com/mirrors/electron-builder-binaries/',
});

// Collect artifacts. Installers go to release/ for distribution; a --dir build stays in place.
if (!DIR_ONLY) {
  step('回拷安装包到 release/');
  const exes = fs.readdirSync(OUT_DIR).filter((f) => f.endsWith('.exe'));
  if (exes.length === 0) fail('没有找到 exe 产物，请检查 electron-builder 输出');
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  for (const name of exes) {
    fs.copyFileSync(path.join(OUT_DIR, name), path.join(RELEASE_DIR, name));
    const mb = (fs.statSync(path.join(RELEASE_DIR, name)).size / 1048576).toFixed(1);
    console.log(`  release/${name}  (${mb} MB)`);
  }
  removeDir(OUT_DIR);
} else {
  console.log(`\n[pack] 目录产物：${path.relative(ROOT, path.join(OUT_DIR, 'win-unpacked'))}`);
}

console.log('\n[pack] 完成');
