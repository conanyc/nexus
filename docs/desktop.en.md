# Desktop (Windows EXE) Packaging and Distribution
> [中文版](desktop.md) | English

Install Nexus as a Windows desktop app that works with a double-click: it has its own window, icon, and tray, and no longer depends on a browser or command line.

---

## 1. Artifacts

`npm run dist` produces two exe files (in the `release/` directory):

| Artifact | Size | Use case |
| --- | --- | --- |
| `Nexus-Setup-<version>.exe` | ≈ 116 MB | NSIS installer. Optional install directory, creates desktop/Start menu shortcuts, can be uninstalled via "Apps and Features" |
| `Nexus-Portable-<version>.exe` | ≈ 106 MB | Portable single file. Double-click to use, extracts to `%TEMP%` to run, suitable for a USB drive or letting colleagues try it, does not write to the registry |

There is also a `release/win-unpacked/` no-install directory version, for debugging (fastest startup; just replace the resources directly after changing them).

The size comes mainly from the Chromium runtime (Electron ships with Node 24, so no separate Node installation is needed for the server).

## 2. One command

```bash
cd ai-node-manager
npm install                # first run: install frontend deps + electron/electron-builder/esbuild
npm run dist               # generate icons → build frontend/backend → package exe
```

The artifacts are in `release/`. If you just want to quickly see the result:

```bash
npm run desktop            # after build, launch the window in dev mode (no packaging)
npm run desktop:pack       # only generate release/win-unpacked (no installer, fastest)
```

> When the network is restricted, the Electron binary and NSIS toolchain will be downloaded via mirrors. You can specify this explicitly in the command:
> `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run dist`
> (The Electron mirror is already built into `electron-builder.yml`, so no extra setup is usually needed.)

## 3. Process model

```
Nexus.exe (Electron main process)
├─ window / tray / menu / window-state memory
└─ child process: resources/server/server.mjs
     started with ELECTRON_RUN_AS_NODE=1 (pure Node mode, Electron bundled Node 24)
     ├─ control plane 127.0.0.1:8789   (REST + SSE + hosts resources/web static site)
     └─ gateway   0.0.0.0:8899     (reachable from containers, virtual-key auth)
```

Why the server runs in a child process instead of inside the main process:

1. The server holds SQLite handles and the Docker event stream; a crash of the separate process will not take down the UI;
2. The server's stdout/stderr are written to disk separately, so when troubleshooting you can see the actual output of `docker exec` directly;
3. Closing the window → the main process exits → the child process receives SIGTERM and ends along with it, leaving no zombie processes (tested: ports are released immediately).

### File and data locations

| Content | Path |
| --- | --- |
| Program itself | Install directory (default `%LOCALAPPDATA%\Programs\Nexus`) |
| Frontend and server artifacts | `resources\web` and `resources\server` under the install directory |
| Database / settings / secrets | `%APPDATA%\ai-node-manager\` (**shared with the CLI version**, switching between launch methods does not lose data) |
| Desktop logs | `%APPDATA%\ai-node-manager\logs\desktop.log` (auto-rotates to `desktop.old.log` when it exceeds 4 MB) |
| Window size/position | `%APPDATA%\Nexus\window-state.json` |

The menu "File → Open Data Directory / Open Logs" takes you directly there; the tray right-click menu has the same entries.

## 4. Relationship with the CLI version

The same server and frontend; the desktop version just adds a native window shell:

- Data, secrets, settings, and usage records are fully shared, and the two launch methods can be used alternately (only one instance can run at a time; the desktop version has a single-instance lock, and double-clicking again focuses the existing window).
- The database stores the real Keys with **host-bound encryption**, so they can be decrypted no matter which side launches it.
- If the desktop version already occupies 8789, `npm start` will fail with a port conflict error; and vice versa. The port can be changed on the "Settings" page, and the change takes effect after restarting the program.

## 5. What to expect on first run (stated honestly)

| Symptom | Cause | Handling |
| --- | --- | --- |
| Blue SmartScreen warning "Windows protected your PC" | The installer is not code-signed (see §8) | Click "More info" → "Run anyway". For enterprise distribution, signing or allowlisting is recommended |
| Windows Firewall popup asking whether to allow network access | The gateway listens on `0.0.0.0:8899` and needs to be accessed by containers | Allow "Private networks". If you only use local Docker Desktop via `host.docker.internal`, you can also uncheck one of the network types |
| The UI opens, but a node shows "Offline" | Docker Desktop is not running / not logged in / the pipe is unavailable | Start Docker Desktop, wait for the whale icon to stay in the tray, then click "Refresh" |
| Popup after startup: "Service not ready (45 seconds)" | 8789 is occupied (usually by another instance or the CLI version still running) | Close the process occupying it, or change `apiPort` in `settings.json` |
| The window flashes and disappears after double-clicking | Rare: a global `ELECTRON_RUN_AS_NODE=1` variable exists in the system environment, causing Electron to start in Node mode | Remove that entry from the system environment variables and restart the computer |

## 6. Troubleshooting

1. **Check the logs first**: `%APPDATA%\ai-node-manager\logs\desktop.log`. Each line prefixed with `·` is server stdout, and `!` is stderr.
2. **Blank screen**: Press `F12` inside the window to open DevTools and check the console; a common cause is antivirus software quarantining the js under `resources\web\assets`.
3. **Gateway unreachable**: Run `wget -qO- http://host.docker.internal:8899/health` inside the container; confirm the "Gateway" page shows "Running" and that the port matches the Settings page.
4. **Starting completely fresh**: Exit the program → delete `%APPDATA%\ai-node-manager` (this loses provider Keys and usage records) → restart. It is recommended to back up that directory first.

## 7. Uninstallation

- Installed version: "Settings → Apps → Installed apps → Nexus → Uninstall", or uninstall via Control Panel.
- Uninstallation **does not** delete `%APPDATA%\ai-node-manager` (`deleteAppDataOnUninstall: false`), so the data remains after reinstalling. To clean it out completely, delete that directory manually.
- Portable version: just delete the exe; the extraction directory under `%TEMP%` is cleaned up automatically.

## 8. Code signing (optional, eliminates SmartScreen)

Once you have a code-signing certificate (OV/EV), add the following to the `win` section of `electron-builder.yml`:

```yaml
win:
  signingHashAlgorithms: [sha256]
  certificateFile: build/cert.pfx        # or switch to cloud signing
  certificatePassword: ${env.CSC_KEY_PASSWORD}
```

Then run `set CSC_KEY_PASSWORD=<your-password> && npm run dist`. Without a certificate, use the portable version for internal distribution, or have IT allowlist the exe hash.

## 9. Customization

| What you want to change | Where to change it |
| --- | --- |
| Product name / window title | `productName` in `package.json`, `productName` and `nsis.shortcutName` in `electron-builder.yml` |
| Icon | Replace the drawing logic in `scripts/make-icon.mjs` (or just overwrite `build/icon.ico` with a 256×256 image), then run `npm run dist` |
| Version number | `version` in `package.json` (both the exe filename and the "About" dialog read it) |
| Default port | `DEFAULT_SETTINGS` in `server/src/core/config.ts` (only affects brand-new data directories) |
| Installer appearance | The `nsis` section of `electron-builder.yml` (`oneClick` / `perMachine` / optional install directory, etc.) |

## 10. Packaging config highlights (`electron-builder.yml`)

- `files: desktop/**` — only the main-process code and icons go into the asar (about 24 KB); build tools are not packaged.
- `extraResources` — `server/dist/server.mjs` (single file, 89 KB) and `web/dist` are placed in `resources/`, so **the server does not need asar support** and won't be tripped up by asar's read-only nature.
- `compression: maximum` — NSIS uses maximum compression, shrinking the installer from ~250 MB to ~116 MB.
- `requestedExecutionLevel: asInvoker` — a desktop management tool does not need admin privileges, avoiding a UAC prompt every time.
- `electronDownload.mirror` — fetch the Electron binary directly from a mirror on domestic networks.

## 11. Verified items (tested locally)

| Item | Result |
| --- | --- |
| `npm run dist` full flow | Passed; produced Setup 116.0 MB / Portable 105.5 MB |
| Startup after packaging | The window renders the full dashboard normally, with 0 errors / 0 warnings in the console |
| Server child process | In the packaged state, `Nexus.exe` + `ELECTRON_RUN_AS_NODE=1` starts successfully, the Docker pipe connects, and 8 containers are discovered |
| Data reuse | Shares `%APPDATA%\ai-node-manager` with the CLI version; historical usage and managed status are immediately visible |
| Smoke test (`npm run smoke` run against the live desktop version) | 16/16 passed |
| Exit by closing the window | Process exit code 0, server receives SIGTERM, ports 8789/8899 are released immediately, no leftover processes |
| Portable version | Works after self-extraction as well; window and API fully functional |

> Unverified items: code signing (no certificate), systems older than Windows 10 21H2, non-x64 architectures (arm64 requires adding it in `win.target.arch` and building on an arm machine).
