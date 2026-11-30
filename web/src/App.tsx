import { tr, trt } from './lib/i18n.ts';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { ToastProvider } from './components/Toast.tsx';
import { MobileNav, Sidebar, type RouteKey } from './components/Sidebar.tsx';
import { Button, Panel, Skeleton } from './components/ui.tsx';
import { api, subscribeEvents } from './lib/api.ts';
import { useLang } from './lib/i18n.ts';
import type { ActivityEvent, GatewayRequestLog, Job, Overview } from './lib/types.ts';
import type { LiveState } from './lib/page.ts';
import { OverviewPage } from './pages/Overview.tsx';
import { ContainersPage } from './pages/Containers.tsx';
import { ContainerDetailPage } from './pages/ContainerDetail.tsx';
import { ProvidersPage } from './pages/Providers.tsx';
import { GatewayPage } from './pages/Gateway.tsx';
import { UsagePage } from './pages/Usage.tsx';
import { SettingsPage } from './pages/Settings.tsx';

interface Route {
  key: RouteKey;
  id?: string;
}

function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  const [, first, second] = path.split('/');
  switch (first) {
    case 'containers':
      return { key: 'containers', id: second };
    case 'providers':
      return { key: 'providers' };
    case 'gateway':
      return { key: 'gateway' };
    case 'usage':
      return { key: 'usage' };
    case 'settings':
      return { key: 'settings' };
    default:
      return { key: 'overview' };
  }
}

function Shell() {
  // Language change → re-render the whole tree so tr() can cover all pages and dialogs
  useLang();
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState<LiveState>({ activity: [], requests: [], jobs: [] });
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await api.get<Overview>('/api/overview');
      setOverview(data);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 12_000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const off = subscribeEvents((evt) => {
      if (evt.type === 'activity') {
        const item = evt.payload as ActivityEvent;
        setLive((prev) => ({ ...prev, activity: [item, ...prev.activity].slice(0, 80) }));
      }
      if (evt.type === 'usage') {
        const item = evt.payload as GatewayRequestLog;
        setLive((prev) => ({ ...prev, requests: [item, ...prev.requests].slice(0, 120) }));
      }
      if (evt.type === 'job') {
        const job = evt.payload as Job;
        setLive((prev) => ({
          ...prev,
          jobs: [job, ...prev.jobs.filter((j) => j.id !== job.id)].slice(0, 30),
        }));
      }
      if (evt.type === 'container') {
        if (debounce.current) clearTimeout(debounce.current);
        debounce.current = setTimeout(() => void refresh(), 500);
      }
    });
    return off;
  }, [refresh]);

  const navigate = useCallback((path: string) => {
    window.location.hash = path;
  }, []);

  const gatewayRunning = !!overview?.gateway?.running;
  const managedCount = overview?.managedCount ?? 0;

  if (error && !overview) {
    return (
      <div className="flex min-h-dvh items-center justify-center p-6">
        <Panel className="w-full max-w-lg p-6">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 size-5 shrink-0 text-err" />
            <div className="min-w-0">
              <h1 className="text-sm font-medium text-ink">{tr("无法连接管理面服务")}</h1>
              <p className="mt-1 text-[13px] text-ink-dim text-pretty">{error}</p>
              <p className="mt-3 rounded-md border border-line bg-canvas px-3 py-2 font-mono text-[11.5px] text-ink-faint">
                npm start
              </p>
              <p className="mt-2 text-xs text-ink-faint text-pretty">{tr("\n                请确认服务端已在 8789 端口运行（开发模式：npm run dev）。\n              ")}</p>
              <Button
                className="mt-4"
                variant="primary"
                onClick={() => {
                  setLoading(true);
                  void refresh();
                }}
              >
                <RefreshCw className="size-3.5" />{tr("\n                重试连接\n              ")}</Button>
            </div>
          </div>
        </Panel>
      </div>
    );
  }

  const pageProps = { overview, refresh, live, navigate };

  return (
    <div className="flex min-h-dvh bg-canvas">
      <Sidebar
        active={route.key}
        onNavigate={navigate}
        gatewayRunning={gatewayRunning}
        managedCount={managedCount}
        queueCount={overview?.jobs.length ?? 0}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <MobileNav active={route.key} onNavigate={navigate} />
        <main className="mx-auto w-full max-w-[1400px] flex-1 px-5 py-6 md:px-8">
          <div key={`${route.key}:${route.id ?? ''}`} className="page-enter">
          {loading && !overview ? (
            <div className="space-y-4">
              <Skeleton className="h-10 w-64" />
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-24 w-full" />
                ))}
              </div>
              <Skeleton className="h-72 w-full" />
            </div>
          ) : route.key === 'overview' ? (
            <OverviewPage {...pageProps} />
          ) : route.key === 'containers' && route.id ? (
            <ContainerDetailPage {...pageProps} containerId={route.id} />
          ) : route.key === 'containers' ? (
            <ContainersPage {...pageProps} />
          ) : route.key === 'providers' ? (
            <ProvidersPage {...pageProps} />
          ) : route.key === 'gateway' ? (
            <GatewayPage {...pageProps} />
          ) : route.key === 'usage' ? (
            <UsagePage {...pageProps} />
          ) : (
            <SettingsPage {...pageProps} />
          )}
          </div>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
