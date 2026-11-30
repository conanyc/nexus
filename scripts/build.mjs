#!/usr/bin/env node
/**
 * 一体化构建：前端静态产物 + 服务端单文件产物。
 *
 * 不用 `npm run a && npm run b` 的嵌套写法：在部分环境（例如经 cmd.exe 派生的
 * 子进程）PATH 里可能找不到 npm 自身，导致中间步骤莫名失败。这里直接调用
 * vite / esbuild 的 JS 入口，跨平台且不依赖 shell 解析。
 *
 * 用法：node scripts/build.mjs [web|server|all]（默认 all）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] || 'all';

function run(label, args) {
  const started = Date.now();
  console.log(`› ${label}`);
  const res = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', env: process.env });
  if (res.status !== 0) {
    console.error(`✗ ${label} 失败（退出码 ${res.status ?? res.signal}）`);
    process.exit(res.status || 1);
  }
  console.log(`✓ ${label} ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

function buildWeb() {
  const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(vite)) {
    console.error('未找到 vite，请先执行 npm install');
    process.exit(1);
  }
  run('前端 → web/dist', [vite, 'build', path.join(ROOT, 'web')]);
}

function buildServer() {
  const esbuild = path.join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild');
  run('服务端 → server/dist/server.mjs', [
    esbuild,
    path.join(ROOT, 'server', 'src', 'main.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    `--outfile=${path.join(ROOT, 'server', 'dist', 'server.mjs')}`,
    '--external:node:*',
    '--legal-comments=none',
    '--log-level=warning',
  ]);
}

if (target === 'web' || target === 'all') buildWeb();
if (target === 'server' || target === 'all') buildServer();

const webIndex = path.join(ROOT, 'web', 'dist', 'index.html');
const serverOut = path.join(ROOT, 'server', 'dist', 'server.mjs');
console.log('');
console.log('产物：');
console.log(`  web/dist/index.html        ${fs.existsSync(webIndex) ? '✓' : '✗'}`);
console.log(`  server/dist/server.mjs     ${fs.existsSync(serverOut) ? `${(fs.statSync(serverOut).size / 1024).toFixed(1)} KB` : '✗'}`);
