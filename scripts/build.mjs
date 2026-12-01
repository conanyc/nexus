#!/usr/bin/env node
/**
 * One-shot build: frontend static assets + single-file server bundle.
 *
 * Avoid the nested `npm run a && npm run b` pattern: in some environments (e.g. child processes spawned via cmd.exe),
 * npm itself may not be found on PATH, causing intermediate steps to fail inexplicably. Instead, call the
 * vite / esbuild JS entry points directly — cross-platform and independent of shell parsing.
 *
 * Usage: node scripts/build.mjs [web|server|all] (default: all)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuildBuild } from 'esbuild';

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

async function buildServer() {
  const started = Date.now();
  console.log('› 服务端 → server/dist/server.mjs');
  try {
    await esbuildBuild({
      entryPoints: [path.join(ROOT, 'server', 'src', 'main.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: path.join(ROOT, 'server', 'dist', 'server.mjs'),
      external: ['node:*'],
      legalComments: 'none',
      logLevel: 'warning',
    });
  } catch (err) {
    console.error(`✗ 服务端构建失败：${err.message}`);
    process.exit(1);
  }
  console.log(`✓ 服务端 → server/dist/server.mjs ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

if (target === 'web' || target === 'all') buildWeb();
if (target === 'server' || target === 'all') await buildServer();

const webIndex = path.join(ROOT, 'web', 'dist', 'index.html');
const serverOut = path.join(ROOT, 'server', 'dist', 'server.mjs');
console.log('');
console.log('产物：');
console.log(`  web/dist/index.html        ${fs.existsSync(webIndex) ? '✓' : '✗'}`);
console.log(`  server/dist/server.mjs     ${fs.existsSync(serverOut) ? `${(fs.statSync(serverOut).size / 1024).toFixed(1)} KB` : '✗'}`);
