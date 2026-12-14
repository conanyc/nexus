/**
 * Nexus · desktop main process
 *
 * Structure:
 *   Electron main process (window / tray / menu)
 *     └─ child process: server/dist/server.mjs (run with process.execPath + ELECTRON_RUN_AS_NODE
 *        in pure Node mode, with built-in node:sqlite and the gateway listener)
 *
 * Why a child process instead of running the server inside the main process:
 *   1. The server holds SQLite handles and Docker event streams; a crash in a separate process won't take down the UI;
 *   2. Logs can be written to disk separately so users can inspect them for troubleshooting;
 *   3. Closing the window → main process exits → child process ends with it, leaving no zombie processes.
 *
 * The data directory follows the CLI version's %APPDATA%\ai-node-manager,
 * so the desktop app shares the same database, keys and settings as `npm start`.
 */
'use strict';

const { app, BrowserWindow, Tray, Menu, dialog, shell, nativeImage, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');

const APP_ID = 'com.yhx.ai-node-manager';
const PRODUCT = 'Nexus';

app.setAppUserModelId(APP_ID);

const isDev = !app.isPackaged;
const ROOT = path.join(__dirname, '..');
const RES = isDev ? ROOT : process.resourcesPath;

const paths = {
  web: isDev ? path.join(ROOT, 'web', 'dist') : path.join(RES, 'web'),
  server: isDev ? path.join(ROOT, 'server', 'dist', 'server.mjs') : path.join(RES, 'server', 'server.mjs'),
  tray: path.join(__dirname, 'assets', 'tray.png'),
  get data() {
    const base = process.env.APPDATA || path.join(require('node:os').homedir(), 'AppData', 'Roaming');
    return path.join(base, 'ai-node-manager');
  },
  get log() {
    return path.join(this.data, 'logs');
  },
  get state() {
    return path.join(app.getPath('userData'), 'window-state.json');
  },
};

/* ------------------------------------------------------------------ *
 * Logging
 * ------------------------------------------------------------------ */
let logStream = null;

function openLog() {
  try {
    fs.mkdirSync(paths.log, { recursive: true });
    const file = path.join(paths.log, 'desktop.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 4 * 1024 * 1024) {
      fs.renameSync(file, path.join(paths.log, 'desktop.old.log'));
    }
    logStream = fs.createWriteStream(file, { flags: 'a' });
  } catch {
    logStream = null;
  }
}

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  if (isDev) console.log(text);
  logStream?.write(text + '\n');
}

/* ------------------------------------------------------------------ *
 * Settings read (ports only; everything else is managed by the server)
 * ------------------------------------------------------------------ */
function readPorts() {
  const fallback = { apiPort: 8789, gatewayPort: 8899 };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(paths.data, 'settings.json'), 'utf8'));
    return {
      apiPort: Number(raw.apiPort) || fallback.apiPort,
      gatewayPort: Number(raw.gatewayPort) || fallback.gatewayPort,
    };
  } catch {
    return fallback;
  }
}

/* ------------------------------------------------------------------ *
 * Server child process
 * ------------------------------------------------------------------ */
let server = null;
let serverExited = false;
let quitting = false;

function startServer() {
  if (!fs.existsSync(paths.server)) {
    throw new Error(
      `未找到服务端产物：${paths.server}\n请先执行 npm run build:server（或 npm run dist 打包）。`,
    );
  }
  if (!fs.existsSync(path.join(paths.web, 'index.html'))) {
    throw new Error(
      `未找到前端产物：${path.join(paths.web, 'index.html')}\n请先执行 npm run build（或 npm run dist 打包）。`,
    );
  }

  fs.mkdirSync(paths.data, { recursive: true });
  const { apiPort, gatewayPort } = readPorts();

  server = spawn(process.execPath, [paths.server], {
    cwd: path.dirname(paths.server),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ANM_DATA_DIR: paths.data,
      ANM_WEB_DIST: paths.web,
      ANM_DESKTOP: '1',
      // The server runs as plain Node and cannot read package.json from inside app.asar. Pass the
      // authoritative version from the main process (Electron reads it from the packed manifest).
      ANM_VERSION: app.getVersion(),
    },
  });

  const pipe = (stream, tag) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\s+$/, '');
        buf = buf.slice(i + 1);
        if (line) log(`${tag} ${line}`);
      }
    });
  };
  pipe(server.stdout, '·');
  pipe(server.stderr, '!');

  server.on('exit', (code, signal) => {
    serverExited = true;
    log(`服务端退出 code=${code} signal=${signal}`);
    if (quitting) return;
    const tail = readLogTail(25);
    dialog.showMessageBoxSync({
      type: 'error',
      title: `${PRODUCT} · 服务端意外退出`,
      message: '后台服务已停止，应用即将关闭。',
      detail: tail || `退出码 ${code}。详细日志：${path.join(paths.log, 'desktop.log')}`,
      buttons: ['确定'],
    });
    app.quit();
  });

  return { apiPort, gatewayPort };
}

function readLogTail(n) {
  try {
    const file = path.join(paths.log, 'desktop.log');
    const text = fs.readFileSync(file, 'utf8');
    return text.split('\n').filter(Boolean).slice(-n).join('\n');
  } catch {
    return '';
  }
}

function probeHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/health', timeout: 1500 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(port, timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await probeHealth(port)) return true;
    if (serverExited) return false;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Window
 * ------------------------------------------------------------------ */
let win = null;
let tray = null;
let baseUrl = 'http://127.0.0.1:8789';

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(paths.state, 'utf8'));
  } catch {
    return {};
  }
}

function saveState() {
  if (!win || win.isDestroyed()) return;
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(
      paths.state,
      JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() }, null, 2),
    );
  } catch {
    /* Failure to write the state file does not affect usage */
  }
}

const SPLASH = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{height:100%;margin:0;background:var(--bg,#f6f7f9);color:var(--fg,#171a1f);
    font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;overflow:hidden}
  @media (prefers-color-scheme:dark){html,body{--bg:#0f1115;--fg:#e8eaed}}
  .wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px}
  .logo{width:44px;height:44px;border-radius:12px;background:#2563eb;display:flex;align-items:center;
    justify-content:center;color:#fff;font:700 24px ui-sans-serif,system-ui,sans-serif}
  .dot{width:8px;height:8px;border-radius:50%;background:#2563eb;animation:p 1.1s ease-in-out infinite}
  .dots{display:flex;gap:7px}
  .dots .dot:nth-child(2){animation-delay:.14s;opacity:.6}
  .dots .dot:nth-child(3){animation-delay:.28s;opacity:.35}
  @keyframes p{0%,100%{transform:translateY(0);opacity:.35}50%{transform:translateY(-5px);opacity:1}}
  h1{font-size:16px;font-weight:600;letter-spacing:.01em;margin:0}
  p{margin:0;font-size:12px;color:var(--fg,#6b7480);opacity:.65}
  @media (prefers-reduced-motion:reduce){.dot{animation:none}}
</style></head><body><div class="wrap">
  <div class="logo">N</div>
  <h1>Nexus</h1>
  <div class="dots"><i class="dot"></i><i class="dot"></i><i class="dot"></i></div>
  <p>正在启动本地服务…</p>
</div></body></html>`;

function createWindow() {
  const st = loadState();
  win = new BrowserWindow({
    width: st.width || 1440,
    height: st.height || 920,
    x: st.x,
    y: st.y,
    minWidth: 1120,
    minHeight: 700,
    show: false,
    backgroundColor: '#f7f8fa',
    title: PRODUCT,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  if (st.maximized) win.maximize();

  win.once('ready-to-show', () => win.show());
  win.on('resize', saveState);
  win.on('move', saveState);
  win.on('close', saveState);

  // External links open in the system browser; in-app navigation always stays inside the window
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url)) {
      win.loadURL(url);
      return { action: 'deny' };
    }
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });

  // F12 / Ctrl+Shift+I for DevTools, Ctrl+R to reload
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
      win.webContents.toggleDevTools();
    }
    if (input.control && input.key.toLowerCase() === 'r') win.webContents.reload();
  });

  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(SPLASH)}`);
  return win;
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '打开数据目录', click: () => shell.openPath(paths.data) },
        { label: '打开日志', click: () => shell.openPath(path.join(paths.log, 'desktop.log')) },
        { type: 'separator' },
        { label: '退出', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '刷新', accelerator: 'F5', click: () => win?.webContents.reload() },
        { label: '强制刷新', accelerator: 'Ctrl+F5', click: () => win?.webContents.reloadIgnoringCache() },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' },
        { type: 'separator' },
        { label: '开发者工具', accelerator: 'F12', click: () => win?.webContents.toggleDevTools() },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '复制网关地址',
          click: () => clipboard.writeText(baseUrl.replace(/:\d+$/, `:${readPorts().gatewayPort}`)),
        },
        {
          label: '关于',
          click: () =>
            dialog.showMessageBox(win, {
              type: 'info',
              title: `关于 ${PRODUCT}`,
              message: `${PRODUCT} ${app.getVersion()}`,
              detail: [
                '管理本机 Docker 容器里的 AI CLI，并通过统一网关接入模型、统计用量',
                '',
                `管理面   ${baseUrl}`,
                `数据目录 ${paths.data}`,
                `Electron ${process.versions.electron} · Node ${process.versions.node} · Chromium ${process.versions.chrome}`,
              ].join('\n'),
              buttons: ['确定'],
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function buildTray() {
  try {
    const img = nativeImage.createFromPath(paths.tray);
    if (img.isEmpty()) return;
    tray = new Tray(img.resize({ width: 16, height: 16 }));
    tray.setToolTip(PRODUCT);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开控制台', click: () => { win?.show(); win?.focus(); } },
        { label: '在浏览器中打开', click: () => shell.openExternal(baseUrl) },
        { label: '复制网关地址', click: () => clipboard.writeText(baseUrl.replace(/:\d+$/, `:${readPorts().gatewayPort}`)) },
        { type: 'separator' },
        { label: '打开数据目录', click: () => shell.openPath(paths.data) },
        { type: 'separator' },
        { label: '退出', click: () => app.quit() },
      ]),
    );
    tray.on('double-click', () => { win?.show(); win?.focus(); });
  } catch (e) {
    log(`托盘创建失败：${e.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    openLog();
    log(`=== 启动 ${PRODUCT} ${app.getVersion()} · electron ${process.versions.electron} · node ${process.versions.node}`);
    buildMenu();

    let ports;
    try {
      ports = startServer();
    } catch (e) {
      dialog.showMessageBoxSync({ type: 'error', title: `${PRODUCT} · 启动失败`, message: '缺少运行产物', detail: e.message, buttons: ['确定'] });
      app.quit();
      return;
    }

    baseUrl = `http://127.0.0.1:${ports.apiPort}`;
    createWindow();
    buildTray();

    const ok = await waitForServer(ports.apiPort);
    if (!ok) {
      const tail = readLogTail(30);
      dialog.showMessageBoxSync({
        type: 'error',
        title: `${PRODUCT} · 服务未就绪`,
        message: `本地服务在 45 秒内没有响应（端口 ${ports.apiPort}）。`,
        detail:
          `常见原因：端口被占用（例如另一个实例或命令行版仍在运行）。\n` +
          `可修改 ${path.join(paths.data, 'settings.json')} 中的 apiPort 后重启。\n\n` +
          (tail ? `最近日志：\n${tail}` : ''),
        buttons: ['确定'],
      });
      app.quit();
      return;
    }

    log(`服务就绪：${baseUrl}`);
    if (win && !win.isDestroyed()) win.loadURL(baseUrl);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      win?.show();
      win?.focus();
    });
  });

  // Closing the window quits the app (the tray still has "Open Console", but the server stops on exit as well)
  app.on('window-all-closed', () => app.quit());

  let cleaned = false;
  app.on('before-quit', (e) => {
    if (cleaned) return;
    cleaned = true;
    quitting = true;
    saveState();
    if (server && !serverExited) {
      e.preventDefault();
      log('正在停止服务端…');
      const kill = () => {
        try {
          server.kill();
        } catch {
          /* ignore */
        }
      };
      kill();
      const t = setTimeout(() => {
        try {
          server.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        app.quit();
      }, 2500);
      server.once('exit', () => {
        clearTimeout(t);
        app.quit();
      });
    }
  });

  process.on('uncaughtException', (err) => {
    log(`主进程异常：${err.stack || err.message}`);
  });
}
