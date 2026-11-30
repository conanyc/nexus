/**
 * 进程内事件总线：把容器事件、CLI 任务进度、网关请求、活动日志统一推给 UI（SSE）。
 */
import { EventEmitter } from 'node:events';
import { db, nowIso } from '../db.ts';

export type BusEvent =
  | { type: 'container'; payload: unknown }
  | { type: 'activity'; payload: unknown }
  | { type: 'usage'; payload: unknown }
  | { type: 'job'; payload: unknown }
  | { type: 'gateway'; payload: unknown };

export const bus = new EventEmitter();
bus.setMaxListeners(200);

/** 写活动日志 + 广播 */
export function logActivity(
  level: 'info' | 'success' | 'warn' | 'error',
  kind: string,
  message: string,
  containerId?: string | null,
): void {
  const ts = nowIso();
  const res = db
    .prepare('INSERT INTO activity (ts, level, kind, message, container_id) VALUES (?,?,?,?,?)')
    .run(ts, level, kind, message, containerId ?? null);
  const row = {
    id: Number(res.lastInsertRowid),
    ts,
    level,
    kind,
    message,
    containerId: containerId ?? null,
  };
  bus.emit('event', { type: 'activity', payload: row } satisfies BusEvent);
}

export function emit(type: BusEvent['type'], payload: unknown): void {
  bus.emit('event', { type, payload } satisfies BusEvent);
}
