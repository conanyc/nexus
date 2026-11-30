#!/usr/bin/env node
/**
 * Zero-dependency screenshots + console error collection: drive headless Chrome via the Chrome DevTools Protocol.
 * Usage: node scripts/shot.mjs [baseUrl] [outDir] [route1 route2 ...]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const BASE = process.argv[2] || 'http://127.0.0.1:8789';
const OUT = process.argv[3] || '.shots';
const ROUTES = process.argv.slice(4);
if (!ROUTES.length) {
  console.error('用法：node scripts/shot.mjs <baseUrl> <outDir> <route...>');
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });

const CHROME =
  process.platform === 'win32'
    ? [
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      ].find((p) => fs.existsSync(p))
    : '/usr/bin/google-chrome';

const PORT = 9333 + Math.floor(Math.random() * 200);
const profile = path.resolve(OUT, `.profile-${PORT}`);
fs.rmSync(profile, { recursive: true, force: true });

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--disable-extensions',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 15000, interval = 200) {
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

const main = async () => {
  const version = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    return res.ok ? res.json() : null;
  });
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', j, { once: true });
  });
  const browser = new CDP(ws);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const pageTarget = targets.find((t) => t.id === targetId);
  const pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    pageWs.addEventListener('open', r, { once: true });
    pageWs.addEventListener('error', j, { once: true });
  });
  const page = new CDP(pageWs);

  const problems = [];
  page.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      problems.push(`EXCEPTION: ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      problems.push(`CONSOLE ${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      problems.push(`LOG: ${msg.params.entry.text} ${msg.params.entry.url ?? ''}`);
    }
  });

  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: Number(process.env.SHOT_WIDTH) || 1500,
    height: Number(process.env.SHOT_HEIGHT) || 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  for (const rawRoute of ROUTES) {
    // Supports "route|click=button text;click=next": click in order before taking the screenshot, convenient for capturing dialogs
    const [route, action] = rawRoute.split('|');
    const clicks = (action ?? '')
      .split(';')
      .map((s) => (s.startsWith('click=') ? s.slice(6) : ''))
      .filter(Boolean);
    const clickText = clicks[0] ?? null;
    const base = route.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'root';
    const name = clicks.length ? `${base}_dialog` : base;
    const url = `${BASE}/#${route}`;
    problems.length = 0;
    await page.send('Page.navigate', { url });
    await sleep(2200);
    for (const text of clicks) {
      // Supports "text@2": when multiple buttons share the same name on the page, click the second one (0-based)
      const [label, nthRaw] = text.split('@');
      const nth = nthRaw === undefined ? 0 : Number(nthRaw);
      const { result } = await page.send('Runtime.evaluate', {
        expression: `(()=>{const els=[...document.querySelectorAll('button')].filter(b=>b.textContent.includes(${JSON.stringify(
          label,
        )}));const el=els[${Number.isFinite(nth) ? nth : 0}];if(el){el.click();return true}return els.length?'outofrange':false})()`,
        returnByValue: true,
      });
      if (!result?.value) console.log(`   · 没找到按钮「${text}」`);
      // Clicking may trigger a network request (e.g. "Test connection" hits the upstream), so allow enough time for the result to render
      await sleep(2400);
    }
    // Scroll to the top and wait for charts to render
    await page.send('Runtime.evaluate', { expression: 'window.scrollTo(0,0)' });
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const file = path.join(OUT, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`✓ ${route} → ${file}${problems.length ? `  (${problems.length} 条控制台问题)` : '  (无控制台错误)'}`);
    for (const p of problems.slice(0, 6)) console.log(`   · ${p}`);
  }

  pageWs.close();
  ws.close();
  chrome.kill();
  fs.rmSync(profile, { recursive: true, force: true });
  process.exit(0);
};

main().catch((e) => {
  console.error('截图失败：', e.message);
  chrome.kill();
  process.exit(1);
});
