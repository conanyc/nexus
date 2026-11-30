import { tr, trt } from '../lib/i18n.ts';
import React, { useMemo, useState } from 'react';
import { Activity, ArrowRight, Container as ContainerIcon, PlayCircle, RefreshCw, Server } from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import { Badge, Button, EmptyState, Panel, PanelHead, Stat } from '../components/ui.tsx';
import { HBarList, StackedBars } from '../components/charts.tsx';
import { useToast } from '../components/Toast.tsx';
import { api } from '../lib/api.ts';
import { CLI_LABEL, CLI_STATUS_META, fmtBucket, fmtCost, fmtLatency, fmtNum, fmtTokens, relTime } from '../lib/format.ts';
import type { PageProps } from '../lib/page.ts';
import type { ActivityEvent } from '../lib/types.ts';
import { cn } from '../lib/cn.ts';

const levelDot: Record<string, string> = {
  info: 'bg-accent',
  success: 'bg-ok',
  warn: 'bg-warn',
  error: 'bg-err',
};

export function OverviewPage({ overview, refresh, live, navigate }: PageProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const activity = useMemo(() => {
    const merged = [...live.activity, ...(overview?.activity ?? [])] as ActivityEvent[];
    const seen = new Set<number>();
    return merged.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true))).slice(0, 14);
  }, [live.activity, overview?.activity]);

  if (!overview) return null;

  const { usage, node, providers, gateway, containers, managedCount, readyCount } = overview;
  const tokens24 = usage.h24.inputTokens + usage.h24.outputTokens;
  const points = usage.series.points.map((p) => ({
    label: fmtBucket(p.bucket, usage.series.bucket === 'hour'),
    a: p.input_tokens,
    b: p.output_tokens,
  }));
  const hasUsage = usage.series.points.some((p) => p.input_tokens + p.output_tokens > 0);
  const managed = containers.filter((c) => c.managed);
  const needAttention = managed.filter((c) => c.cliStatus !== 'ready' && c.status === 'running');

  const generate = async (count: number) => {
    setBusy(true);
    try {
      const res = await api.post<{ sent: number; failures: string[] }>('/api/demo/traffic', { count });
      await refresh();
      toast.push(
        res.sent
          ? trt`已发送 ${res.sent} 个测试请求，已计入用量`
          : trt`请求失败：${res.failures[0] ?? tr("未知原因")}`,
        res.sent ? 'success' : 'error',
      );
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={tr("概览")}
        actions={
          <>
            <Button onClick={() => void refresh()}>
              <RefreshCw className="size-3.5" />{tr("\n              刷新\n            ")}</Button>
            <Button
              variant="primary"
              disabled={busy || !managed.length}
              onClick={() => void generate(8)}
              title={!managed.length ? tr("需要先纳管容器") : tr("通过网关发几个测试请求")}
            >
              <PlayCircle className="size-3.5" />
              {busy ? tr("发送中…") : tr("发送测试请求")}
            </Button>
          </>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label={tr("纳管的容器")}
          value={`${readyCount}/${managedCount}`}
          sub={trt`${readyCount} 个就绪，共发现 ${containers.length} 个容器`}
          tone={managedCount && readyCount === managedCount ? 'ok' : undefined}
        />
        <Stat
          label={tr("24 小时 Token")}
          value={fmtTokens(tokens24)}
          sub={trt`${fmtNum(usage.h24.requests)} 次请求，输入 ${fmtTokens(usage.h24.inputTokens)} / 输出 ${fmtTokens(usage.h24.outputTokens)}`}
        />
        <Stat
          label={tr("24 小时成本（估算）")}
          value={fmtCost(usage.h24.cost)}
          sub={trt`近 7 天 ${fmtCost(usage.d7.cost)}，平均延迟 ${fmtLatency(usage.h24.avgLatency, usage.h24.requests)}`}
        />
        <Stat
          label={tr("网关")}
          value={gateway.running ? tr("运行中") : tr("未启动")}
          sub={trt`${gateway.host}:${gateway.port}，已转发 ${fmtNum(gateway.requestCount)} 次请求`}
          tone={gateway.running ? 'ok' : 'err'}
        />
      </div>

      <div className="mt-4 grid items-start gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Panel>
            <PanelHead
              title={tr("Token 趋势（7 天）")}
              actions={
                <Button onClick={() => navigate('/usage')}>{tr("\n                  用量明细\n                  ")}<ArrowRight className="size-3.5" />
                </Button>
              }
            />
            {hasUsage ? (
              <div className="px-5 py-4">
                <StackedBars points={points} fmt={fmtTokens} height={176} />
              </div>
            ) : (
              <EmptyState
                icon={<Activity className="size-6" />}
                title={tr("还没有用量数据")}
                desc={tr("发送测试请求，或在容器里运行一次 CLI。")}
                action={
                  <Button variant="primary" onClick={() => void generate(8)} disabled={busy || !managed.length}>
                    <PlayCircle className="size-3.5" />{tr("\n                    发送测试请求\n                  ")}</Button>
                }
              />
            )}
          </Panel>

          <Panel>
            <PanelHead title={tr("成本分布（7 天）")} />
            <div className="px-5 py-4">
              <HBarList
                rows={usage.byContainer.map((r) => ({
                  key: r.key,
                  value: r.cost,
                  sub: trt`${fmtNum(r.requests)} 次请求 · ${fmtTokens(r.input_tokens + r.output_tokens)} Token`,
                }))}
                fmt={fmtCost}
                emptyLabel={tr("暂无请求记录")}
              />
            </div>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel>
            <PanelHead title={tr("节点")} />
            <div className="space-y-3 px-5 py-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-[13px] text-ink">
                  <Server className="size-4 text-ink-faint" />
                  {tr(node.name)}
                </div>
                <Badge tone={node.status === 'online' ? 'ok' : 'err'}>
                  {node.status === 'online' ? tr("在线") : tr("离线")}
                </Badge>
              </div>
              <dl className="space-y-1.5 text-xs">
                <div className="flex justify-between gap-3">
                  <dt className="text-ink-faint">Docker</dt>
                  <dd className="num text-ink-dim">{node.dockerVersion ?? '—'}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="shrink-0 text-ink-faint">Host</dt>
                  <dd className="truncate font-mono text-[11px] text-ink-dim">{node.host}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-ink-faint">{tr("运行中容器")}</dt>
                  <dd className="num text-ink-dim">
                    {containers.filter((c) => c.status === 'running').length} / {containers.length}
                  </dd>
                </div>
              </dl>
            </div>
          </Panel>

          <Panel>
            <PanelHead
              title={tr("上游提供商")}
              actions={
                <Button onClick={() => navigate('/providers')}>{tr("\n                  配置\n                  ")}<ArrowRight className="size-3.5" />
                </Button>
              }
            />
            <ul className="max-h-96 divide-y divide-line overflow-auto">
              {providers.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 px-5 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-[13px] text-ink">{tr(p.name)}</p>
                    <p className="truncate font-mono text-[10.5px] text-ink-faint">
                      {p.endpoints?.map((e) => e.protocol).join(' / ') ?? p.kind} · {trt`${p.aliases.length} 个别名`}
                    </p>
                  </div>
                  <Badge tone={p.simulated ? 'warn' : p.hasKey ? 'ok' : 'muted'} dot={false}>
                    {p.simulated ? tr("模拟") : p.hasKey ? tr("真实") : tr("未配置")}
                  </Badge>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>

      <div className="mt-4 grid items-start gap-4 xl:grid-cols-3">
        <Panel className="xl:col-span-2">
          <PanelHead
            title={tr("容器就绪度")}
            desc={
              needAttention.length
                ? trt`${needAttention.length} 个运行中的容器还没配好 CLI`
                : tr("运行中的容器都已配好 CLI")
            }
            actions={
              <Button onClick={() => navigate('/containers')}>{tr("\n                全部容器\n                ")}<ArrowRight className="size-3.5" />
              </Button>
            }
          />
          {managed.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-[11px] text-ink-faint">
                    <th scope="col" className="px-5 py-2 font-medium">{tr("容器")}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{tr("状态")}</th>
                    <th scope="col" className="px-3 py-2 font-medium">CLI</th>
                    <th scope="col" className="px-3 py-2 font-medium">{tr("CLI 状态")}</th>
                    <th scope="col" className="px-5 py-2 text-right font-medium">{tr("操作")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {managed.slice(0, 8).map((c) => {
                    const meta = CLI_STATUS_META[c.cliStatus] ?? CLI_STATUS_META.unknown;
                    return (
                      <tr key={c.id} className="transition-colors duration-150 hover:bg-surface-2/60">
                        <td className="max-w-[240px] px-5 py-2.5">
                          <p className="truncate text-ink">{tr(c.name)}</p>
                          <p className="truncate font-mono text-[10.5px] text-ink-faint">{tr(c.image)}</p>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone={c.status === 'running' ? 'ok' : 'muted'}>{c.status}</Badge>
                        </td>
                        <td className="px-3 py-2.5 text-ink-dim">{c.cliTool ? CLI_LABEL[c.cliTool] ?? c.cliTool : '—'}</td>
                        <td className="px-3 py-2.5">
                          <Badge tone={meta.tone}>{tr(meta.label)}</Badge>
                        </td>
                        <td className="px-5 py-2.5 text-right">
                          <Button onClick={() => navigate(`/containers/${c.id}`)}>{tr("详情")}</Button>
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
              title={tr("还没有纳管任何容器")}
              desc={tr("名称或镜像命中关键词后自动纳管。")}
              action={
                <Button variant="primary" onClick={() => navigate('/containers')}>{tr("\n                  去容器列表\n                ")}</Button>
              }
            />
          )}
        </Panel>

        <div className="space-y-4">
          <Panel>
            <PanelHead title={tr("活动流")} />
            {activity.length ? (
              <ul className="max-h-72 space-y-2.5 overflow-y-auto px-5 py-4">
                {activity.map((a) => (
                  <li key={a.id} className="flex gap-2.5">
                    <span className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', levelDot[a.level] ?? 'bg-ink-faint')} />
                    <div className="min-w-0">
                      <p className="text-[12px] leading-5 text-ink-dim text-pretty">{tr(a.message)}</p>
                      <p className="text-[10px] text-ink-faint">
                        {a.kind} · {relTime(a.ts)}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                icon={<Activity className="size-6" />}
                title={tr("暂无事件")}
                desc={tr("发送测试请求后，这里会实时显示网关活动。")}
                action={
                  <Button variant="secondary" disabled={busy || !managed.length} onClick={() => void generate(8)}>
                    <PlayCircle className="size-3.5" />{tr("\n                    发送测试请求\n                  ")}</Button>
                }
              />
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
