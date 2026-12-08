/**
 * WorkBuddy project-level custom models (`<project>/.workbuddy/models.json`).
 *
 * WorkBuddy reads two model lists: the user-level `~/.workbuddy/models.json` and, for the project it has open,
 * a project-level one, which is merged over the user list (same-`id` entries win). The project file therefore
 * keeps its own plaintext vendor keys, which is exactly what the gateway takeover is supposed to eliminate.
 *
 * Locating the files takes two steps:
 *   1. Which projects: WorkBuddy records every workspace it has opened in `~/.workbuddy/workbuddy.db`
 *      (`workspaces(path, last_opened_at)`). That table is the only trustworthy machine-wide list — the
 *      `~/.workbuddy/projects/<slug>` folders are lossy and cannot be mapped back to real paths.
 *   2. Where inside a project: the client resolves the data directory through its product config. WorkBuddy
 *      uses `.workbuddy`, plain CodeBuddy builds use `.codebuddy`, so both are probed and whichever exists wins.
 *
 * Nexus never writes the workspace registry: the DB is opened read-only (and copied to a temp file when WAL
 * locking refuses a read-only handle), because it belongs to the running WorkBuddy process.
 *
 * The backup of a project file is kept OUTSIDE the project (under the Nexus data directory, keyed by the file
 * path) so taking a project over does not leave a `models.json.bak.anm` artifact inside the user's repository.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { paths } from '../core/config.ts';

/** Candidate project data directories, in probe order */
export const WORKBUDDY_PROJECT_DIRS = ['.workbuddy', '.codebuddy'] as const;

export interface WorkbuddyProjectFile {
  /** Project root (the directory WorkBuddy opened) */
  root: string;
  /** Data directory name, `.workbuddy` or `.codebuddy` */
  dirName: string;
  /** Absolute path of models.json */
  file: string;
}

/** Strip trailing separators without mangling a drive root like `D:\` */
export function normalizeProjectRoot(root: string): string {
  const trimmed = (root ?? '').trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/[\\/]+$/, '');
  // "D:" alone would resolve relative to the current directory on Windows; keep the separator for drive roots
  return /^[A-Za-z]:$/.test(stripped) ? `${stripped}\\` : stripped;
}

/** model file candidates inside one project root (existence decides which one WorkBuddy actually reads) */
export function projectConfigCandidates(root: string): { dirName: string; file: string }[] {
  const base = normalizeProjectRoot(root);
  if (!base) return [];
  return WORKBUDDY_PROJECT_DIRS.map((dirName) => ({ dirName, file: path.join(base, dirName, 'models.json') }));
}

/** Case-insensitive dedupe (Windows paths), preserving the first occurrence and order */
export function dedupeRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roots) {
    const root = normalizeProjectRoot(raw);
    if (!root) continue;
    // WorkBuddy stores `D:\…`, the registry and settings may carry `D:/…`: both name the same project
    const key = root.replace(/[\\/]+/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(root);
  }
  return out;
}

/** User home; ANM_TEST_HOME isolates verification runs from the real machine (same switch as the PowerShell layer) */
function homeDir(): string {
  return process.env.ANM_TEST_HOME?.trim() || os.homedir();
}

function workbuddyDbPath(): string {
  return path.join(homeDir(), '.workbuddy', 'workbuddy.db');
}

/**
 * Read the workspace registry. Returns [] rather than throwing: discovery is a convenience, and a missing
 * or unreadable registry must not break the node probe.
 */
export function readWorkspaceRoots(dbPath = workbuddyDbPath()): string[] {
  if (!fs.existsSync(dbPath)) return [];
  const collect = (db: DatabaseSync): string[] => {
    try {
      const rows = db.prepare('SELECT path FROM workspaces ORDER BY last_opened_at DESC').all() as { path?: unknown }[];
      return rows.map((r) => (typeof r.path === 'string' ? r.path : '')).filter(Boolean);
    } catch {
      return [];
    }
  };

  // Preferred path: read-only handle on the live database
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return dedupeRoots(collect(db));
    } finally {
      db.close();
    }
  } catch {
    /* WAL mode often refuses a read-only handle while the app holds the write lock; fall back to a snapshot */
  }

  // Fallback: copy the database (with its WAL) to a temp location and read that snapshot
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anm-wbdb-'));
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const from = `${dbPath}${suffix}`;
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(tmpDir, `workbuddy.db${suffix}`));
    }
    const db = new DatabaseSync(path.join(tmpDir, 'workbuddy.db'));
    try {
      return dedupeRoots(collect(db));
    } finally {
      db.close();
    }
  } catch {
    return [];
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Existing project-level model files, in registry order (most recently opened project first) */
export function findProjectConfigs(roots: string[]): WorkbuddyProjectFile[] {
  const found: WorkbuddyProjectFile[] = [];
  for (const root of dedupeRoots(roots)) {
    for (const candidate of projectConfigCandidates(root)) {
      try {
        if (fs.statSync(candidate.file).isFile()) found.push({ root, dirName: candidate.dirName, file: candidate.file });
      } catch {
        /* not present */
      }
    }
  }
  return found;
}

/** Discover project-level model files from WorkBuddy's workspace registry */
export function discoverProjectConfigs(extraRoots: string[] = []): WorkbuddyProjectFile[] {
  return findProjectConfigs([...extraRoots, ...readWorkspaceRoots()]);
}

interface BackupRecord {
  /** Absolute path the backup belongs to (self-describing, so a stray backup file is still traceable) */
  path: string;
  savedAt: string;
  content: string;
}

function backupDir(): string {
  return path.join(paths.root, 'backups', 'workbuddy');
}

function backupFileFor(file: string): string {
  const key = crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 20);
  return path.join(backupDir(), `${key}.json`);
}

/** Store the original content of a project model file (outside the project, so no artifact lands in the repo) */
export function saveProjectBackup(file: string, content: string): void {
  const record: BackupRecord = { path: path.resolve(file), savedAt: new Date().toISOString(), content };
  fs.mkdirSync(backupDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(backupFileFor(file), JSON.stringify(record, null, 2), 'utf8');
}

export function readProjectBackup(file: string): BackupRecord | null {
  try {
    const raw = fs.readFileSync(backupFileFor(file), 'utf8');
    const parsed = JSON.parse(raw) as BackupRecord;
    return typeof parsed?.content === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearProjectBackup(file: string): void {
  try {
    fs.rmSync(backupFileFor(file), { force: true });
  } catch {
    /* nothing to clear */
  }
}
