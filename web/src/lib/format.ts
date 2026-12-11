import { tr, trt } from './i18n.ts';
/** Presentation-layer formatting: all numbers go through here to keep table column widths stable */

export function fmtTokens(n: number): string {
  if (!n) return '0';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}K`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Costs are always displayed in CNY (the ledger is also in CNY) */
export function fmtCost(n: number): string {
  if (!n) return '¥0.00';
  if (n < 0.01) return `¥${n.toFixed(4)}`;
  if (n < 1) return `¥${n.toFixed(3)}`;
  return `¥${n.toFixed(2)}`;
}

export function fmtNum(n: number): string {
  return n.toLocaleString('zh-CN');
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function relTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return tr("刚刚");
  const s = Math.floor(diff / 1000);
  if (s < 60) return trt`${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return trt`${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return trt`${h} 小时前`;
  return trt`${Math.floor(h / 24)} 天前`;
}

export function fmtBucket(bucket: string, withHour: boolean): string {
  if (bucket.includes('T')) {
    const d = new Date(bucket);
    return `${String(d.getHours()).padStart(2, '0')}:00`;
  }
  if (withHour) return bucket.slice(5);
  return bucket.slice(5);
}

/** Latency display: local simulated upstream is usually <1ms, avoid showing 0ms which can mislead */
export function fmtLatency(ms: number, requests: number): string {
  if (!requests) return '—';
  if (ms <= 0) return '<1ms';
  return `${ms}ms`;
}

export function fmtUptime(startedAt: string | null): string {
  if (!startedAt) return '—';
  const s = Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export const CLI_STATUS_META: Record<string, { label: string; tone: 'ok' | 'warn' | 'err' | 'muted' | 'info' }> = {
  unknown: { label: "未探测", tone: 'muted' },
  not_installed: { label: "未安装", tone: 'warn' },
  installed: { label: "待配置", tone: 'warn' },
  configured: { label: "已配置", tone: 'info' },
  ready: { label: "就绪", tone: 'ok' },
};

export const CLI_LABEL: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  kimi: 'Kimi CLI',
  'dsh-tui': 'dsh-TUI',
  workbuddy: 'WorkBuddy',
};

/** Chinese labels for Docker container statuses */
const CONTAINER_STATUS_META: Record<string, { label: string; tone: 'ok' | 'warn' | 'err' | 'muted' }> = {
  running: { label: "运行中", tone: 'ok' },
  created: { label: "已创建", tone: 'warn' },
  restarting: { label: "重启中", tone: 'warn' },
  paused: { label: "已暂停", tone: 'warn' },
  exited: { label: "已退出", tone: 'muted' },
  dead: { label: "异常", tone: 'err' },
};

export function containerStatusMeta(status: string): { label: string; tone: 'ok' | 'warn' | 'err' | 'muted' } {
  return CONTAINER_STATUS_META[status] ?? { label: status, tone: 'muted' };
}
