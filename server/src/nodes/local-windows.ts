/**
 * Windows local node.
 *
 * It shares the containers table / CLI lifecycle API / gateway auth with Docker containers; only the execution backend differs:
 *   Container     → docker exec <id> /bin/sh -c
 *   Windows local → PowerShell (the current process spawns a child process directly)
 *
 * A fixed id and fixed virtual Key keep it stable across upgrades; the gateway can also find it when looking up a container by Key.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db } from '../db.ts';
import { loadSettings } from '../core/config.ts';
import { logActivity } from '../core/events.ts';
import { containersRepo } from '../store/containers.repo.ts';
import type { AnmContainer } from '../domain/types.ts';

const execFileAsync = promisify(execFile);

export const LOCAL_WINDOWS_ID = 'local-windows';
export const LOCAL_WINDOWS_KEY = 'nm_localwin';
export const LOCAL_WINDOWS_NAME = 'Windows 本机';

export function isLocalWindows(id: string): boolean {
  return id === LOCAL_WINDOWS_ID;
}

/**
 * Test isolation: once set, USERPROFILE for every PowerShell call points to this directory,
 * so verification never modifies real user configuration. Leave empty in production.
 */
let testHome: string | null = process.env.ANM_TEST_HOME || null;
export function setTestHome(dir: string | null): void {
  testHome = dir;
}
export function envOverrides(): Record<string, string> {
  return testHome ? { USERPROFILE: testHome } : {};
}

/** Gateway address: the local node uses loopback, no host.docker.internal needed */
export function localGatewayBase(): string {
  return `http://127.0.0.1:${loadSettings().gatewayPort}`;
}

/**
 * Create or complete the local node record. Idempotent: when it already exists, only update the name and Key, leaving CLI state untouched.
 * Docker discovery refresh skips this record so it is not deleted as a "destroyed container".
 */
export function ensureLocalWindowsNode(): AnmContainer {
  const existing = containersRepo.get(LOCAL_WINDOWS_ID);
  if (existing) {
    if (!existing.virtualKey || existing.virtualKey !== LOCAL_WINDOWS_KEY || existing.matchedBy !== '本机节点') {
      containersRepo.patch(LOCAL_WINDOWS_ID, { virtualKey: LOCAL_WINDOWS_KEY, matchedBy: '本机节点' });
    }
    return containersRepo.get(LOCAL_WINDOWS_ID)!;
  }
  db.prepare(
    `INSERT INTO containers
       (id, name, image, node_id, managed, cli_status, virtual_key, gateway_configured, matched_by, created_at)
     VALUES (?, ?, ?, ?, 1, 'unknown', ?, 0, ?, ?)`,
  ).run(LOCAL_WINDOWS_ID, LOCAL_WINDOWS_NAME, 'Windows 宿主机', LOCAL_WINDOWS_ID, LOCAL_WINDOWS_KEY, '本机节点', new Date().toISOString());
  logActivity('info', 'node', '已注册 Windows 本机节点');
  return containersRepo.get(LOCAL_WINDOWS_ID)!;
}

/**
 * Execute a PowerShell script.
 *
 * Pass UTF-16LE base64 via -EncodedCommand: when the script contains Chinese paths, quotes or newlines,
 * command-line escaping on Windows is extremely fragile; encoding delivers it verbatim and does not depend on the caller's code page.
 *
 * A prologue is prepended for two reasons learned from real runs:
 *  - Progress records are written to stderr as CLIXML and get merged into the captured output, corrupting file contents
 *    and JSON/TOML parsing. Silencing progress keeps the payload clean.
 *  - The default console output encoding is the OEM code page (GBK on zh-CN), so any Chinese text read from a config file
 *    comes back garbled when decoded as UTF-8. Forcing UTF-8 makes both probes and config round-trips lossless.
 */
export async function powershell(
  script: string,
  timeoutMs = 60000,
  extraEnv: Record<string, string> = {},
): Promise<{ exitCode: number; output: string }> {
  const prologue = [
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
    'try { $OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
  ].join('\n');
  const encoded = Buffer.from(`${prologue}\n${script}`, 'utf16le').toString('base64');
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encoded,
  ];
  try {
    const { stdout, stderr } = await execFileAsync('powershell.exe', args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, ...envOverrides(), ...extraEnv },
    });
    const output = `${stdout}${stderr ? `\n${stderr}` : ''}`;
    return { exitCode: 0, output };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number; killed?: boolean };
    const output = `${err.stdout ?? ''}${err.stderr ? `\n${err.stderr}` : ''}`;
    return {
      exitCode: err.killed ? 124 : typeof err.code === 'number' ? err.code : 1,
      output: output || (err as Error).message,
    };
  }
}
