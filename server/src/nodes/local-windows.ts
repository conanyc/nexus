/**
 * Windows 本机节点。
 *
 * 它和 Docker 容器共用 containers 表 / CLI 生命周期 API / 网关鉴权，只是执行后端不同：
 *   容器        → docker exec <id> /bin/sh -c
 *   Windows 本机 → PowerShell（当前进程直接起子进程）
 *
 * 固定 id 与固定虚拟 Key，保证升级前后不变；网关按 Key 反查容器时同样能找到它。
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
 * 测试隔离：设置后所有 PowerShell 调用的 USERPROFILE 指向该目录，
 * 避免验证时改动真实用户配置。生产环境留空。
 */
let testHome: string | null = process.env.ANM_TEST_HOME || null;
export function setTestHome(dir: string | null): void {
  testHome = dir;
}
export function envOverrides(): Record<string, string> {
  return testHome ? { USERPROFILE: testHome } : {};
}

/** 网关地址：本机走回环，不需要 host.docker.internal */
export function localGatewayBase(): string {
  return `http://127.0.0.1:${loadSettings().gatewayPort}`;
}

/**
 * 启动或补齐本机节点记录。幂等：已存在时只更新名字与 Key，不动 CLI 状态。
 * Docker 发现刷新时会跳过这条记录，避免被当成"已销毁的容器"删掉。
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
 * 执行 PowerShell 脚本。
 *
 * 用 -EncodedCommand 传 UTF-16LE base64：脚本里含中文路径、引号、换行时，
 * 命令行转义在 Windows 上极其脆弱，编码后能原样送达且不依赖调用方的代码页。
 */
export async function powershell(
  script: string,
  timeoutMs = 60000,
  extraEnv: Record<string, string> = {},
): Promise<{ exitCode: number; output: string }> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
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
