#!/usr/bin/env node
/**
 * Dev mode: start the admin-plane service (--watch hot restart) and the Vite frontend (HMR) together.
 * The frontend uses the vite proxy to forward /api to 127.0.0.1:8789.
 */
import { spawn } from 'node:child_process';
import process from 'node:process';

const isWin = process.platform === 'win32';
const npm = isWin ? 'npm.cmd' : 'npm';

const children = [];

function run(name, cmd, args, color) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: isWin });
  const prefix = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (stream, target) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        target.write(prefix + buf.slice(0, i) + '\n');
        buf = buf.slice(i + 1);
      }
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    process.stdout.write(prefix + `进程退出（code ${code}）\n`);
  });
  children.push(child);
  return child;
}

run('server', process.execPath, ['--disable-warning=ExperimentalWarning', '--watch', 'server/src/main.ts'], '36');
run('web', npm, ['run', 'dev', '--workspace', 'web'], '35');

const shutdown = () => {
  for (const c of children) c.kill();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.stdout.write('\n  管理面 http://127.0.0.1:8789\n  前端（HMR） http://127.0.0.1:5273\n\n');
