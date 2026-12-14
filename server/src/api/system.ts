/**
 * System-level capabilities: version info, data backup/restore, log search.
 * Called only by the management-side http.ts; all paths are based on the paths from core/config.ts to prevent escaping the data directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db.ts';
import { paths, dataDir, loadSettings } from '../core/config.ts';

/** Backup package version, validated on restore */
const BACKUP_VERSION = 1;

export interface VersionInfo {
  version: string;
  platform: string;
  arch: string;
  node: string;
  electron: string | null;
  uptimeSeconds: number;
  startedAt: string;
}

/**
 * Resolve the running version without ever throwing.
 *
 * Layout differs by launch mode:
 *  - from source: server/src/api/system.ts -> ../../../package.json
 *  - desktop: server.mjs is in `<app>/resources/server/`, and package.json lives inside app.asar,
 *    which plain Node (ELECTRON_RUN_AS_NODE) cannot read. The Electron main process passes the
 *    authoritative version via ANM_VERSION (app.getVersion() reads the packed manifest).
 *
 * The old single relative path resolved to `<install-dir>/../package.json` in packaged mode
 * (e.g. D:\softwares\package.json) and threw ENOENT, breaking both /version and /update-check.
 */
export function appVersion(): string {
  const fromEnv = process.env.ANM_VERSION?.trim();
  if (fromEnv) return fromEnv;

  const candidates = [
    path.resolve(import.meta.dirname, '../../../package.json'),
    // Portable / unpacked layouts keep a manifest next to resources
    path.resolve(import.meta.dirname, '../../package.json'),
    path.resolve(import.meta.dirname, '../package.json'),
  ];
  for (const p of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(p, 'utf8')) as { version?: unknown };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try the next candidate */
    }
  }
  return '0.0.0';
}

export function versionInfo(): VersionInfo {
  return {
    version: appVersion(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    electron: process.versions.electron ?? null,
    uptimeSeconds: Math.floor(process.uptime()),
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
}

/** Key files in the data directory; db uses VACUUM INTO to produce a consistent snapshot, avoiding partial WAL reads */
export async function createBackup(): Promise<{ fileName: string; data: string; files: string[] }> {
  const files: Record<string, string> = {};

  // Database snapshot (including WAL contents): SQLite's VACUUM INTO produces a consistent copy
  const snapPath = path.join(dataDir(), `.backup-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`);
    files['anm.db'] = fs.readFileSync(snapPath).toString('base64');
  } finally {
    try {
      fs.unlinkSync(snapPath);
    } catch {
      /* ignore */
    }
  }

  for (const name of ['settings.json', 'secret.key']) {
    const p = path.join(dataDir(), name);
    if (fs.existsSync(p)) files[name] = fs.readFileSync(p).toString('base64');
  }

  const payload = {
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    app: 'nexus',
    files,
  };
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return {
    fileName: `nexus-backup-${stamp}.json`,
    data: Buffer.from(JSON.stringify(payload)).toString('base64'),
    files: Object.keys(files),
  };
}

/**
 * Restore a backup: validate the package structure, then overwrite the key files.
 * Before overwriting, save same-named files in the current data directory as .before-restore-<timestamp> for easy rollback.
 * Database restore only takes effect after restarting the service process (explicitly stated in the return value).
 */
export function restoreBackup(base64: string): { restored: string[]; needRestart: boolean } {
  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
  } catch {
    throw new Error('备份包不是有效的 base64 JSON');
  }
  if (payload?.version !== BACKUP_VERSION || payload?.app !== 'nexus' || typeof payload.files !== 'object') {
    throw new Error('备份包版本不匹配或内容损坏');
  }
  const allow = new Set(['anm.db', 'settings.json', 'secret.key']);
  const names = Object.keys(payload.files).filter((n) => allow.has(n));
  if (!names.includes('anm.db')) throw new Error('备份包缺少 anm.db，无法恢复');

  const stamp = Date.now();
  for (const name of names) {
    const raw = payload.files[name];
    if (typeof raw !== 'string') throw new Error(`备份文件 ${name} 内容损坏`);
    const target = path.join(dataDir(), name);
    if (fs.existsSync(target)) {
      try {
        fs.copyFileSync(target, `${target}.before-restore-${stamp}`);
      } catch {
        /* ignore: a failed backup must not block the restore */
      }
    }
    fs.writeFileSync(target, Buffer.from(raw, 'base64'));
  }
  return { restored: names, needRestart: true };
}

/** Application logs: read the activity table first; filter by level; never return secrets or other sensitive content */
export function queryLogs(opts: { level?: string; limit?: number; kind?: string } = {}) {
  const limit = Math.min(Math.max(Number(opts.limit ?? 100), 1), 500);
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (opts.level && ['info', 'success', 'warn', 'error'].includes(opts.level)) {
    clauses.push('level = ?');
    args.push(opts.level);
  }
  if (opts.kind) {
    clauses.push('kind = ?');
    args.push(opts.kind);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT ts, level, kind, message, container_id AS containerId FROM activity ${where} ORDER BY id DESC LIMIT ?`).all(...args, limit);
  return { rows, total: Number((db.prepare('SELECT COUNT(*) AS n FROM activity').get() as { n: number }).n) };
}
