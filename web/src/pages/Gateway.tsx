import { tr, trt } from '../lib/i18n.ts';
import React, { useMemo, useState } from 'react';
import { Cable, RefreshCw, ScrollText } from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import { Badge, Button, CopyButton, EmptyState, Panel, PanelHead, Skeleton, Stat } from '../components/ui.tsx';
import { useToast } from '../components/Toast.tsx';
import { api } from '../lib/api.ts';
import { fmtDateTime, fmtNum, fmtTokens, fmtUptime, fmtCost } from '../lib/format.ts';
import type { PageProps } from '../lib/page.ts';
import { cn } from '../lib/cn.ts';

export function GatewayPage({ overview, refresh, live, navigate }: PageProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const gateway = overview?.gateway;
  const managed = (overview?.containers ?? []).filter((c) => c.managed);

  const requests = useMemo(() => {
    const seen = new Set<string>();
    return [...live.requests, ...(gateway?.requests ?? [])]
      .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
      .slice(0, 40);
  }, [live.requests, gateway?.requests]);

  if (!gateway) {
    return (
      <>
        <PageHeader title={tr("网关")} />
        <Skeleton className="h-64 w-full" />
      </>
    );
  }

  const restart = async () => {
    setBusy(true);
    try {
      await api.post('/api/gateway/restart');
      await refresh();
      toast.push(tr("网关已重启"), 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={tr("网关")}
        actions={
          <>
            <Button onClick={() => void refresh()}>
              <RefreshCw className="size-3.5" />{tr("\n              刷新\n            ")}</Button>
            <Button onClick={() => void restart()} disabled={busy}>
              {busy ? tr("重启中…") : tr("重启网关")}
            </Button>
          </>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label={tr("状态")}
          value={gateway.running ? tr("运行中") : tr("未启动")}
          sub={`${gateway.host}:${gateway.port}`}
          tone={gateway.running ? 'ok' : 'err'}
        />
        <Stat label={tr("请求数")} value={fmtNum(gateway.requestCount)} sub={tr("本次启动以来")} />
        <Stat label={tr("运行时长")} value={fmtUptime(gateway.startedAt)} sub={gateway.startedAt ? trt`启动于 ${fmtDateTime(gateway.startedAt)}` : '—'} />
        <Stat label={tr("容器访问地址")} value={gateway.publicHost} sub={trt`容器里的基址 http://${gateway.publicHost}:${gateway.port}`} />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Panel className="xl:col-span-2">
          <PanelHead title={tr("协议端点")} />
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="border-b border-line text-[11px] text-ink-faint">
                  <th scope="col" className="px-5 py-2 font-medium">{tr("协议")}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{tr("端点")}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{tr("对接 CLI")}</th>
                  <th scope="col" className="px-5 py-2 font-medium">{tr("说明")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {gateway.endpoints.map((e) => (
                  <tr key={e.path}>
                    <td className="px-5 py-3">
                      <Badge tone="info" dot={false}>
                        {e.protocol}
                      </Badge>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-1">
                        <code className="font-mono text-[11.5px] text-ink-dim">{e.path}</code>
                        <CopyButton value={e.path} />
                      </div>
                    </td>
                    <td className="px-3 py-3 text-xs text-ink-dim">{tr(e.cli)}</td>
                    <td className="px-5 py-3 text-xs text-ink-faint">{tr(e.note)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel>
          <PanelHead title={tr("虚拟 Key")} />
          {managed.length ? (
            <ul className="divide-y divide-line">
              {managed.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-2 px-5 py-2.5">
                  <button
                    type="button"
                    onClick={() => navigate(`/containers/${c.id}`)}
                    className="min-w-0 text-left"
                  >
                    <p className="truncate text-[12px] text-ink hover:text-accent">{tr(c.name)}</p>
                    <p className="font-mono text-[10.5px] text-ink-faint">{c.virtualKey ?? '—'}</p>
                  </button>
                  <div className="flex items-center gap-1">
                    <Badge tone={c.cliStatus === 'ready' ? 'ok' : 'muted'} dot={false}>
                      {c.cliStatus === 'ready' ? tr("就绪") : tr("待配置")}
                    </Badge>
                    {c.virtualKey ? <CopyButton value={c.virtualKey} label={tr("复制虚拟 Key")} /> : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon={<Cable className="size-6" />}
              title={tr("还没有纳管节点")}
              desc={tr("纳管一个节点后，这里会显示它的虚拟 Key 与网关接入状态。")}
              action={<Button variant="secondary" onClick={() => navigate('/containers')}>{tr("去节点页纳管")}</Button>}
            />
          )}
        </Panel>
      </div>

      <Panel className="mt-4">
          <PanelHead
            title={tr("请求日志")}
            actions={<Badge tone="info" dot={false}><ScrollText className="size-3" /><span className="num">{requests.length}</span>{tr(" 条")}</Badge>}
          />
        {requests.length ? (
          <div className="max-h-[420px] overflow-auto">
            <table className="w-full text-left text-[12px]">
              <thead className="sticky top-0 bg-surface">
                <tr className="border-b border-line text-[10.5px] text-ink-faint">
                  <th scope="col" className="px-5 py-2 font-medium">{tr("时间")}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{tr("容器")}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{tr("协议")}</th>
                  <th scope="col" className="px-3 py-2 font-medium">{tr("模型")}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{tr("输入")}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{tr("输出")}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{tr("延迟")}</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">{tr("成本")}</th>
                  <th scope="col" className="px-5 py-2 text-right font-medium">{tr("状态")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {requests.map((r) => (
                  <tr key={r.id}>
                    <td className="num px-5 py-1.5 text-ink-faint">{fmtDateTime(r.ts)}</td>
                    <td className="max-w-[180px] truncate px-3 py-1.5 text-ink-dim">{r.containerName}</td>
                    <td className="px-3 py-1.5">
                      <span className={cn('font-mono text-[10.5px]', r.protocol === 'anthropic' ? 'text-accent' : 'text-ink-faint')}>
                        {r.protocol}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 font-mono text-[10.5px] text-ink">{r.model}</td>
                    <td className="num px-3 py-1.5 text-right text-ink-dim">{fmtTokens(r.inputTokens)}</td>
                    <td className="num px-3 py-1.5 text-right text-ink-dim">{fmtTokens(r.outputTokens)}</td>
                    <td className="num px-3 py-1.5 text-right text-ink-faint">{r.latencyMs}ms</td>
                    <td className="num px-3 py-1.5 text-right text-ink">
                      {r.priced === false ? <span className="text-ink-faint">{tr("未定价")}</span> : fmtCost(r.cost)}
                    </td>
                    <td className="px-5 py-1.5 text-right">
                      <Badge tone={r.status >= 400 ? 'err' : r.simulated ? 'warn' : 'ok'} dot={false}>
                        {r.status >= 400 ? r.status : r.simulated ? tr("模拟") : '200'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 px-5 py-12 text-center">
            <Cable className="size-6 text-ink-faint" />
            <p className="text-sm text-ink">{tr("还没有请求经过网关")}</p>
            <p className="max-w-md text-xs text-ink-faint text-pretty">{tr("\n              在容器里运行 CLI，或先到概览页发测试请求。\n            ")}</p>
            <Button className="mt-1" variant="primary" onClick={() => navigate('/')}>{tr("\n              去概览页发测试请求\n            ")}</Button>
          </div>
        )}
      </Panel>
    </>
  );
}
