/**
 * 系统级能力：版本信息、数据备份/恢复、日志检索。
 * 只被管理面 http.ts 调用；所有路径基于 core/config.ts 的 paths，防止越界。
 */
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db.ts';
import { paths, dataDir, loadSettings } from '../core/config.ts';

/** 备份包版本，恢复时校验 */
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

export function versionInfo(): VersionInfo {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../../package.json'), 'utf8')) as {
    version: string;
  };
  return {
    version: pkg.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    electron: process.versions.electron ?? null,
    uptimeSeconds: Math.floor(process.uptime()),
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
}

/** 备份数据目录里的关键文件；db 用 VACUUM INTO 生成一致性快照，避免 WAL 读到半截数据 */
export async function createBackup(): Promise<{ fileName: string; data: string; files: string[] }> {
  const files: Record<string, string> = {};

  // 数据库快照（含 WAL 内容）：SQLite 的 VACUUM INTO 生成一致性副本
  const snapPath = path.join(dataDir(), `.backup-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`);
    files['anm.db'] = fs.readFileSync(snapPath).toString('base64');
  } finally {
    try {
      fs.unlinkSync(snapPath);
    } catch {
      /* 忽略 */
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
 * 恢复备份：校验包结构后覆盖关键文件。
 * 覆盖前把当前数据目录里的同名文件另存为 .before-restore-<时间戳>，便于回滚。
 * 数据库恢复需要重启服务进程才能生效（返回值里明确告知）。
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
        /* 忽略：备份失败不阻断恢复 */
      }
    }
    fs.writeFileSync(target, Buffer.from(raw, 'base64'));
  }
  return { restored: names, needRestart: true };
}

/** 应用日志：优先读活动表；level 过滤；不返回密钥等敏感内容 */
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
