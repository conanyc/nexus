#!/usr/bin/env node
/**
 * Desktop window screenshot + console error collection.
 * Connect to an already-running Electron instance (must be started with --remote-debugging-port),
 * capture the window content directly, for post-packaging regression verification.
 *
 * Usage: node scripts/desktop-shot.mjs <port> <outFile>
 */
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.argv[2] || 9333);
const OUT = process.argv[3] || 'desktop.png';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 30000, interval = 300) {
  const started = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    if (Date.now() - started > timeout) throw new Error('等待超时');
    await sleep(interval);
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(fn) {
    this.listeners.push(fn);
  }
}

async function connect() {
  const list = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    if (!res.ok) return null;
    const arr = await res.json();
    const page = arr.find((t) => t.type === 'page' && /127\.0\.0\.1|localhost/.test(t.url));
    return page || null;
  });
  const ws = new WebSocket(list.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', j, { once: true });
  });
  return { cdp: new CDP(ws), url: list.url, title: list.title, ws };
}

const main = async () => {
  const { cdp, url, title, ws } = await connect();
  console.log(`已连接窗口：${title}  ${url}`);

  const problems = [];
  cdp.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      problems.push(`EXCEPTION ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      problems.push(`CONSOLE ${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    }
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  // Wait for the initial frontend render to finish (sidebar appears + overview cards have data)
  await waitFor(
    () => cdp.send('Runtime.evaluate', {
      expression: `(() => { const t = document.body.innerText; return t.includes('概览') && (t.includes('容器') || t.includes('网关')); })()`,
      returnByValue: true,
    }).then((r) => r.result.value === true),
    30000,
  );
  await sleep(1800);

  const meta = await cdp.send('Runtime.evaluate', {
    expression: `JSON.stringify({ title: document.title, w: innerWidth, h: innerHeight, hash: location.hash, nav: [...document.querySelectorAll('nav a')].map(a => a.textContent.trim()) })`,
    returnByValue: true,
  });
  console.log(`页面状态：${meta.result.value}`);

  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(data, 'base64'));
  console.log(`✓ 截图 → ${OUT}`);

  if (problems.length) {
    console.log(`控制台问题 ${problems.length} 条：`);
    for (const p of problems.slice(0, 8)) console.log(` · ${p}`);
  } else {
    console.log('控制台：无 error / warning');
  }

  ws.close();
  process.exit(0);
};

main().catch((e) => {
  console.error('失败：', e.message);
  process.exit(1);
});
