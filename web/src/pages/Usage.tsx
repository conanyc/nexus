import { tr, trt } from '../lib/i18n.ts';
import React, { useEffect, useState } from 'react';
import { Download, Gauge, RefreshCw } from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import { Badge, Button, EmptyState, Panel, PanelHead, Skeleton, Stat } from '../components/ui.tsx';
import { HBarList, StackedBars } from '../components/charts.tsx';
import { api } from '../lib/api.ts';
import { CLI_LABEL, fmtBucket, fmtCost, fmtDateTime, fmtLatency, fmtNum, fmtTokens } from '../lib/format.ts';
import type { PageProps } from '../lib/page.ts';
import type { UsageBreakdownRow, UsagePoint, UsageRecord, UsageSummary } from '../lib/types.ts';
import { cn } from '../lib/cn.ts';

const RANGES = [
  { key: '24h', label: "24 小时" },
  { key: '7d', label: "7 天" },
  { key: '30d', label: "30 天" },
] as const;

type RangeKey = (typeof RANGES)[number]['key'];
type Dim = 'container' | 'model' | 'cli';

const DIMS: { key: Dim; label: string }[] = [
  { key: 'container', label: "按容器" },
  { key: 'model', label: "按模型" },
  { key: 'cli', label: "按 CLI" },
];

export function UsagePage({ navigate }: PageProps) {
  const [range, setRange] = useState<RangeKey>('7d');
  const [dim, setDim] = useState<Dim>('container');
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [series, setSeries] = useState<{ bucket: string; points: UsagePoint[] } | null>(null);
  const [breakdown, setBreakdown] = useState<UsageBreakdownRow[]>([]);
  const [records, setRecords] = useState<{ total: number; items: UsageRecord[] } | null>(null);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);

  const load = React.useCallback(
    async (r: RangeKey, d: Dim, off: number) => {
      setLoading(true);
      try {
        const [s, t, b, rec] = await Promise.all([
          api.get<UsageSummary>(`/api/usage/summary?range=${r}`),
          api.get<{ bucket: string; points: UsagePoint[] }>(`/api/usage/timeseries?range=${r}`),
          api.get<UsageBreakdownRow[]>(`/api/usage/breakdown?range=${r}&dim=${d}`),
          api.get<{ total: number; items: UsageRecord[] }>(`/api/usage/records?range=${r}&limit=25&offset=${off}`),
        ]);
        setSummary(s);
        setSeries(t);
        setBreakdown(b);
        setRecords(rec);
      } catch {
        /* Errors are reported centrally by the overview page; here we silently keep the old data */
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void load(range, dim, offset);
  }, [range, dim, offset, load]);

  // Refresh the current view when the gateway has new requests
  useEffect(() => {
    const timer = setInterval(() => void load(range, dim, offset), 20_000);
    return () => clearInterval(timer);
  }, [range, dim, offset, load]);

  const points = (series?.points ?? []).map((p) => ({
    label: fmtBucket(p.bucket, series?.bucket === 'hour'),
    a: p.input_tokens,
    b: p.output_tokens,
  }));
  const hasData = (series?.points ?? []).some((p) => p.input_tokens + p.output_tokens > 0);
  const totalTokens = (summary?.inputTokens ?? 0) + (summary?.outputTokens ?? 0);

  return (
    <>
      <PageHeader
        title={tr("用量")}
        actions={
          <>
            <div role="tablist" aria-label={tr("时间范围")} className="flex rounded-md border border-line bg-surface p-0.5">
              {RANGES.map((r) => (
                <button
                  key={r.key}
                  role="tab"
                  aria-selected={range === r.key}
                  type="button"
                  onClick={() => {
                    setRange(r.key);
                    setOffset(0);
                  }}
                  className={cn(
                    'rounded px-2.5 py-1.5 text-[12px] transition-colors duration-150',
                    range === r.key ? 'bg-surface-3 text-ink' : 'text-ink-dim hover:text-ink',
                  )}
                >
                  {tr(r.label)}
                </button>
              ))}
            </div>
            <Button onClick={() => void load(range, dim, offset)} disabled={loading}>
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />{tr("\n              刷新\n            ")}</Button>
            <a
              href={`/api/usage/export.csv?range=${range}`}
              download
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line bg-surface-2 px-3 text-[13px] font-medium text-ink transition-colors duration-150 hover:border-line-strong hover:bg-surface-3"
            >
              <Download className="size-3.5" />{tr("\n              导出 CSV\n            ")}</a>
          </>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label={tr("请求数")} value={fmtNum(summary?.requests ?? 0)} sub={trt`${summary?.containers ?? 0} 个容器参与`} />
        <Stat
          label={tr("Token 总量")}
          value={fmtTokens(totalTokens)}
          sub={trt`输入 ${fmtTokens(summary?.inputTokens ?? 0)} / 输出 ${fmtTokens(summary?.outputTokens ?? 0)}`}
        />
        <Stat label={tr("估算成本")} value={fmtCost(summary?.cost ?? 0)} />
        <Stat
          label={tr("平均延迟")}
          value={fmtLatency(summary?.avgLatency ?? 0, summary?.requests ?? 0)}
          sub={summary?.errors ? trt`${summary.errors} 次失败请求` : tr("无失败请求")}
          tone={summary?.errors ? 'warn' : undefined}
        />
      </div>

      <Panel className="mt-4">
        <PanelHead
          title={tr("Token 趋势")}
          actions={<Badge tone="muted" dot={false}>{range}</Badge>}
        />
        {loading && !series ? (
          <div className="px-5 py-4">
            <Skeleton className="h-44 w-full" />
          </div>
        ) : hasData ? (
          <div className="px-5 py-4">
            <StackedBars points={points} fmt={fmtTokens} height={196} />
          </div>
        ) : (
          <EmptyState
            icon={<Gauge className="size-6" />}
            title={tr("该时间段没有用量记录")}
            desc={tr("切换到更长的时间范围，或先发起一次请求。")}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setRange('30d');
                  setOffset(0);
                }}
              >{tr("\n                查看最近 30 天\n              ")}</Button>
            }
          />
        )}
      </Panel>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Panel>
          <PanelHead
            title={tr("成本归因")}
            actions={
              <div role="tablist" aria-label={tr("归因维度")} className="flex rounded-md border border-line bg-surface p-0.5">
                {DIMS.map((d) => (
                  <button
                    key={d.key}
                    role="tab"
                    aria-selected={dim === d.key}
                    type="button"
                    onClick={() => setDim(d.key)}
                    className={cn(
                      'rounded px-2 py-1 text-[11px] transition-colors duration-150',
                      dim === d.key ? 'bg-surface-3 text-ink' : 'text-ink-faint hover:text-ink',
                    )}
                  >
                    {tr(d.label)}
                  </button>
                ))}
              </div>
            }
          />
          <div className="px-5 py-4">
            <HBarList
              rows={breakdown.map((r) => ({
                key: dim === 'cli' ? (CLI_LABEL[r.key] ?? r.key) : r.key,
                value: r.cost,
                sub: trt`${fmtNum(r.requests)} 次 · ${fmtTokens(r.input_tokens + r.output_tokens)} Token`,
              }))}
              fmt={fmtCost}
              emptyLabel={tr("暂无数据")}
            />
          </div>
        </Panel>

        <Panel>
          <PanelHead title={tr("用量明细")} actions={<span className="num text-[11px] text-ink-faint">{trt`共 ${fmtNum(records?.total ?? 0)} 条`}</span>} />
          {records?.items.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-line text-[10.5px] text-ink-faint">
                    <th scope="col" className="px-5 py-2 font-medium">{tr("时间")}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{tr("容器")}</th>
                    <th scope="col" className="px-3 py-2 font-medium">{tr("模型")}</th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">Token</th>
                    <th scope="col" className="px-5 py-2 text-right font-medium">{tr("成本")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {records.items.map((r) => (
                    <tr key={r.id}>
                      <td className="num px-5 py-1.5 whitespace-nowrap text-ink-faint">{fmtDateTime(r.ts)}</td>
                      <td className="max-w-[140px] truncate px-3 py-1.5 text-ink-dim">{r.containerName}</td>
                      <td className="px-3 py-1.5 font-mono text-[10.5px] text-ink">{r.model}</td>
                      <td className="num px-3 py-1.5 text-right text-ink-dim">
                        {fmtTokens(r.inputTokens + r.outputTokens)}
                      </td>
                      <td className="num px-5 py-1.5 text-right text-ink">{fmtCost(r.estimatedCost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="flex items-center justify-between border-t border-line px-5 py-2">
                <span className="num text-[11px] text-ink-faint">
                  {offset + 1}–{Math.min(offset + 25, records.total)} / {records.total}
                </span>
                <div className="flex gap-1.5">
                  <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>{tr("\n                    上一页\n                  ")}</Button>
                  <Button
                    disabled={offset + 25 >= records.total}
                    onClick={() => setOffset(offset + 25)}
                  >{tr("\n                    下一页\n                  ")}</Button>
                </div>
              </div>
            </div>
          ) : (
            <EmptyState
              icon={<Gauge className="size-6" />}
              title={tr("暂无请求记录")}
              desc={tr("先到概览页发几个测试请求。")}
              action={<Button variant="secondary" onClick={() => navigate('/')}>{tr("去概览页发测试请求")}</Button>}
            />
          )}
        </Panel>
      </div>

      <p className="mt-3 text-[11px] text-ink-faint">{tr("成本为估算值，以账单为准。")}</p>
    </>
  );
}
