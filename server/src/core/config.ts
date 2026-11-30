/**
 * Runtime configuration and data directories.
 * Windows: %APPDATA%\ai-node-manager
 * Linux/macOS: ~/.local/share/ai-node-manager
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { Settings } from '../domain/types.ts';

export const APP_NAME = 'ai-node-manager';

export function dataDir(): string {
  if (process.env.ANM_DATA_DIR) return process.env.ANM_DATA_DIR;
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, APP_NAME);
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', APP_NAME);
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), APP_NAME);
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export const paths = {
  get root() {
    return ensureDir(dataDir());
  },
  get db() {
    return path.join(this.root, 'anm.db');
  },
  get settings() {
    return path.join(this.root, 'settings.json');
  },
  get secret() {
    return path.join(this.root, 'secret.key');
  },
};

export const DEFAULT_SETTINGS: Settings = {
  keywords: ['embedded', 'toolchain', 'crosscompile', 'cross-compile', 'builder', 'riscv', 'mips'],
  apiPort: 8789,
  gatewayPort: 8899,
  gatewayBind: '0.0.0.0',
  publicHost: 'host.docker.internal',
  autoProbe: true,
  installOverrides: {},
  usdCnyRate: 7.1,
  theme: 'system',
  language: 'zh',
  launchAtStartup: false,
  startMinimized: false,
  seededPresets: [],
  endpointsRev: 0,
};

export function loadSettings(): Settings {
  try {
    const raw = fs.readFileSync(paths.settings, 'utf8');
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next = { ...loadSettings(), ...patch };
  fs.writeFileSync(paths.settings, JSON.stringify(next, null, 2), 'utf8');
  return next;
}
