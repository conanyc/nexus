import { tr, trt } from '../lib/i18n.ts';
import React, { useMemo, useState } from 'react';
import { Container as ContainerIcon, Plus, RefreshCw, Search } from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import { Badge, Button, EmptyState, Input, Panel, SkeletonRows } from '../components/ui.tsx';
import { useToast } from '../components/Toast.tsx';
import { api } from '../lib/api.ts';
import { CLI_LABEL, CLI_STATUS_META, containerStatusMeta, relTime } from '../lib/format.ts';
import type { PageProps } from '../lib/page.ts';
import type { AnmContainer } from '../lib/types.ts';
import { cn } from '../lib/cn.ts';

type Filter = 'all' | 'windows' | 'docker' | 'managed' | 'running' | 'attention';

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: "全部" },
  { key: 'windows', label: "Windows 本机" },
  { key: 'docker', label: "Docker 容器" },
  { key: 'managed', label: "已纳管" },
  { key: 'attention', label: "待处理" },
];

const isLocal = (c: AnmContainer) => c.nodeKind === 'windows-local' || c.id === 'local-windows';

export function ContainersPage({ overview, refresh, navigate }: PageProps) {
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [busyId, setBusyId] = useState<string | null>(null);

  const containers = overview?.containers ?? [];

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return containers
      .filter((c) => {
        if (q && !`${c.name} ${c.image} ${c.id}`.toLowerCase().includes(q)) return false;
        if (filter === 'windows') return isLocal(c);
        if (filter === 'docker') return !isLocal(c);
        if (filter === 'managed') return c.managed;
        if (filter === 'running') return c.status === 'running';
        if (filter === 'attention') return c.managed && c.status === 'running' && c.cliStatus !== 'ready';
        return true;
      })
      .sort((a, b) => Number(isLocal(b)) - Number(isLocal(a)));
  }, [containers, query, filter]);

  const toggle = async (c: AnmContainer) => {
    setBusyId(c.id);
    try {
      await api.post(`/api/containers/${c.id}/manage`, { managed: !c.managed });
      await refresh();
      toast.push(c.managed ? trt`已取消纳管 ${c.name}` : trt`已纳管 ${c.name}，正在探测 CLI`, 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const probe = async (c: AnmContainer) => {
    setBusyId(c.id);
    try {
      const res = await api.post<{ status: string }>(`/api/containers/${c.id}/probe`);
      await refresh();
      toast.push(trt`已探测 ${c.name}：${tr(CLI_STATUS_META[res.status]?.label ?? res.status)}`, 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <PageHeader
        title={tr("节点")}
        actions={
          <Button onClick={() => void refresh()}>
            <RefreshCw className="size-3.5" />{tr("\n            刷新\n          ")}</Button>
        }
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-faint" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr("搜索容器名、镜像或 ID")}
            aria-label={tr("搜索容器")}
            className="pl-8"
          />
        </div>
        <div role="tablist" aria-label={tr("筛选容器")} className="flex rounded-md border border-line bg-surface p-0.5">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              role="tab"
              aria-selected={filter === f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={cn(
                'rounded px-2.5 py-1.5 text-[12px] transition-colors duration-150',
                filter === f.key ? 'bg-surface-3 text-ink' : 'text-ink-dim hover:text-ink',
              )}
            >
              {tr(f.label)}
            </button>
          ))}
        </div>
      </div>

      <Panel>
        {!overview ? (
          <SkeletonRows rows={6} />
        ) : visible.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="border-b border-line text-[11px] text-ink-faint">
                  <th scope="col" className="px-5 py-2.5 font-medium">{tr("节点")}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{tr("状态")}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">CLI</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{tr("CLI 状态")}</th>
                  <th scope="col" className="px-3 py-2.5 font-medium">{tr("纳管方式")}</th>
                  <th scope="col" className="px-5 py-2.5 text-right font-medium">{tr("操作")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visible.map((c) => {
                  const meta = CLI_STATUS_META[c.cliStatus] ?? CLI_STATUS_META.unknown;
                  const local = isLocal(c);
                  return (
                    <tr key={c.id} className="transition-colors duration-150 hover:bg-surface-2/50">
                      <td className="max-w-[280px] px-5 py-3">
                        <button
                          type="button"
                          onClick={() => navigate(`/containers/${c.id}`)}
                          className="block max-w-full text-left"
                        >
                          <p className="truncate text-ink hover:text-accent">{tr(c.name)}</p>
                        </button>
                        <p className="truncate font-mono text-[10.5px] text-ink-faint">{tr(c.image)}</p>
                      </td>
                      <td className="px-3 py-3">
                        <Badge tone={containerStatusMeta(c.status).tone}>{tr(containerStatusMeta(c.status).label)}</Badge>
                      </td>
                      <td className="px-3 py-3 text-ink-dim">{c.cliTool ? CLI_LABEL[c.cliTool] ?? c.cliTool : '—'}</td>
                      <td className="px-3 py-3">
                        <Badge tone={meta.tone}>{tr(meta.label)}</Badge>
                      </td>
                      <td className="px-3 py-3">
                        <p className="text-xs text-ink-dim">{tr(c.matchedBy ?? "未纳管")}</p>
                        <p className="text-[10px] text-ink-faint">
                          {c.lastProbeAt ? trt`探测于 ${relTime(c.lastProbeAt)}` : tr("尚未探测")}
                        </p>
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex justify-end gap-1.5">
                          {c.managed ? (
                            <>
                              <Button
                                disabled={busyId === c.id || c.status !== 'running'}
                                onClick={() => void probe(c)}
                                title={c.status !== 'running' ? tr("容器未运行") : tr("重新探测 CLI")}
                              >{tr("\n                                探测\n                              ")}</Button>
                              <Button onClick={() => navigate(`/containers/${c.id}`)} variant="primary">{tr("\n                                管理\n                              ")}</Button>
                              {local ? (
                                <Badge tone="info" dot={false}>{tr("本机")}</Badge>
                              ) : (
                                <Button
                                  variant="ghost"
                                  disabled={busyId === c.id}
                                  onClick={() => void toggle(c)}
                                >{tr("\n                                  取消纳管\n                                ")}</Button>
                              )}
                            </>
                          ) : (
                            <Button disabled={busyId === c.id} onClick={() => void toggle(c)}>
                              <Plus className="size-3.5" />{tr("\n                              纳管\n                            ")}</Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            icon={<ContainerIcon className="size-6" />}
            title={containers.length ? tr("没有匹配的容器") : tr("未发现容器")}
            desc={containers.length ? undefined : tr("先确认 Docker 已启动，并且本机有容器。")}
            action={
              containers.length ? (
                <Button onClick={() => { setQuery(''); setFilter('all'); }}>{tr("清除筛选")}</Button>
              ) : (
                <Button onClick={() => void refresh()}>
                  <RefreshCw className="size-3.5" />{tr("\n                  刷新\n                ")}</Button>
              )
            }
          />
        )}
      </Panel>
    </>
  );
}
