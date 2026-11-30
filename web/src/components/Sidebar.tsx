import { tr, trt } from '../lib/i18n.ts';
import React from 'react';
import {
  Boxes,
  Cable,
  Container as ContainerIcon,
  Gauge,
  LayoutDashboard,
  Settings as SettingsIcon,
} from 'lucide-react';
import { cn } from '../lib/cn.ts';
import { t, useLang } from '../lib/i18n.ts';
import { Badge } from './ui.tsx';

export type RouteKey = 'overview' | 'containers' | 'providers' | 'gateway' | 'usage' | 'settings';

const NAV: { key: RouteKey; labelKey: string; icon: React.ReactNode; path: string }[] = [
  { key: 'overview', labelKey: 'nav.overview', icon: <LayoutDashboard className="size-4" />, path: '/' },
  { key: 'containers', labelKey: 'nav.nodes', icon: <ContainerIcon className="size-4" />, path: '/containers' },
  { key: 'providers', labelKey: 'nav.providers', icon: <Boxes className="size-4" />, path: '/providers' },
  { key: 'gateway', labelKey: 'nav.gateway', icon: <Cable className="size-4" />, path: '/gateway' },
  { key: 'usage', labelKey: 'nav.usage', icon: <Gauge className="size-4" />, path: '/usage' },
  { key: 'settings', labelKey: 'nav.settings', icon: <SettingsIcon className="size-4" />, path: '/settings' },
];

export function Sidebar({
  active,
  onNavigate,
  gatewayRunning,
  managedCount,
  queueCount,
}: {
  active: RouteKey;
  onNavigate: (path: string) => void;
  gatewayRunning: boolean;
  managedCount: number;
  queueCount: number;
}) {
  useLang(); // Subscribe to language changes to trigger a re-render
  return (
    <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-line bg-surface px-3 py-4 md:flex">
      <div className="flex items-center gap-2.5 px-2 pb-5">
        <img
          src="/nexus-mark.svg"
          alt=""
          width={32}
          height={32}
          draggable={false}
          className="size-8 shrink-0"
        />
        <p className="truncate text-[14px] font-semibold tracking-tight text-ink">Nexus</p>
      </div>

      <nav aria-label={tr("主导航")} className="flex-1 space-y-0.5">
        {NAV.map((item) => {
          const isActive = item.key === active;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onNavigate(item.path)}
              aria-current={isActive ? 'page' : undefined}
              className={cn(
                'group flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-[13px] transition-colors duration-150',
                isActive
                  ? 'bg-surface-2 text-ink'
                  : 'text-ink-dim hover:bg-surface-2/70 hover:text-ink',
              )}
            >
              <span className={cn('shrink-0', isActive ? 'text-accent' : 'text-ink-faint')}>{item.icon}</span>
              <span className="truncate">{t(item.labelKey)}</span>
              {item.key === 'containers' && managedCount > 0 ? (
                <span className="num ml-auto rounded bg-surface-3 px-1.5 text-[10px] text-ink-faint">
                  {managedCount}
                </span>
              ) : null}
              {item.key === 'overview' && queueCount > 0 ? (
                <span className="num ml-auto rounded bg-accent/15 px-1.5 text-[10px] text-accent">{queueCount}</span>
              ) : null}
            </button>
          );
        })}
      </nav>

      <div className="mt-4 space-y-2 border-t border-line pt-3 px-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-ink-faint">{tr("网关")}</span>
          <Badge tone={gatewayRunning ? 'ok' : 'err'}>{gatewayRunning ? tr("运行中") : tr("未启动")}</Badge>
        </div>
        <p className="text-[10px] text-ink-faint/80">v0.1.0</p>
      </div>
    </aside>
  );
}

export function MobileNav({ active, onNavigate }: { active: RouteKey; onNavigate: (p: string) => void }) {
  useLang();
  return (
    <nav
      aria-label={tr("主导航")}
      className="sticky top-0 z-20 flex gap-1 overflow-x-auto border-b border-line bg-surface px-3 py-2 md:hidden"
    >
      {NAV.map((item) => (
        <button
          key={item.key}
          type="button"
          onClick={() => onNavigate(item.path)}
          aria-current={item.key === active ? 'page' : undefined}
          className={cn(
            'flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px]',
            item.key === active ? 'bg-surface-2 text-ink' : 'text-ink-dim',
          )}
        >
          {item.icon}
          {t(item.labelKey)}
        </button>
      ))}
    </nav>
  );
}
