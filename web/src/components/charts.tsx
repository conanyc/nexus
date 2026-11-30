import { tr, trt } from '../lib/i18n.ts';
/**
 * Hand-written SVG charts: no chart library, staying consistent with the design system and zero bundle size.
 * All rendered statically (no animations); data is readable via title/aria-label.
 */
import React from 'react';
import { cn } from '../lib/cn.ts';

export interface SeriesPoint {
  label: string;
  a: number;
  b: number;
}

/** Stacked bars: a = input tokens, b = output tokens. Pure div implementation, fixed bar width, does not stretch with the container */
export function StackedBars({
  points,
  height = 168,
  fmt,
  aLabel = tr("输入"),
  bLabel = tr("输出"),
  className,
}: {
  points: SeriesPoint[];
  height?: number;
  fmt: (n: number) => string;
  aLabel?: string;
  bLabel?: string;
  className?: string;
}) {
  const max = Math.max(1, ...points.map((p) => p.a + p.b));
  const labelStep = points.length > 18 ? Math.ceil(points.length / 12) : 1;
  const grid = [0, 0.5, 1];

  return (
    <div className={cn('w-full', className)}>
      <div className="flex gap-2">
        <div
          className="num flex w-11 shrink-0 flex-col justify-between text-right text-[10px] leading-none text-ink-faint"
          style={{ height }}
          aria-hidden="true"
        >
          {[...grid].reverse().map((g) => (
            <span key={g}>{fmt(max * g)}</span>
          ))}
        </div>
        <div className="relative min-w-0 flex-1" style={{ height }} role="img" aria-label={trt`Token 趋势，峰值 ${fmt(max)}，共 ${points.length} 个时间点`}>
          {grid.map((g) => (
            <div
              key={g}
              className="absolute inset-x-0 border-t border-dashed border-line"
              style={{ top: `${g * 100}%` }}
              aria-hidden="true"
            />
          ))}
          <div className="absolute inset-0 flex items-end gap-px">
            {points.map((p, i) => {
              const total = p.a + p.b;
              const pct = (total / max) * 100;
              const bPct = total ? (p.b / total) * 100 : 0;
              return (
                <div
                  key={`${p.label}-${i}`}
                  className="flex h-full flex-1 items-end justify-center"
                  title={`${p.label}｜${aLabel} ${fmt(p.a)} · ${bLabel} ${fmt(p.b)}`}
                >
                  {total > 0 ? (
                    <div
                      className="flex w-full max-w-3 flex-col justify-end"
                      style={{ height: `${Math.max(pct, 1.5)}%` }}
                    >
                      {p.b > 0 ? (
                        <div
                          className={cn('w-full bg-accent/55', p.a > 0 ? '' : 'rounded-t-sm')}
                          style={{ height: `${bPct}%` }}
                        />
                      ) : null}
                      {p.a > 0 ? (
                        <div className={cn('w-full flex-1 bg-accent/85', p.b > 0 ? '' : 'rounded-t-sm')} />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <div className="mt-2 flex gap-2">
        <div className="w-11 shrink-0" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 justify-between">
          {points.map((p, i) => (
            <span key={`${p.label}-x-${i}`} className={cn('num flex-1 text-center text-[10px] text-ink-faint', i % labelStep !== 0 && 'invisible')}>
              {p.label}
            </span>
          ))}
        </div>
      </div>
      <div className="mt-3 flex items-center gap-4 pl-13 text-[11px] text-ink-faint">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-sm bg-accent/85" aria-hidden="true" />
          {aLabel}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-sm bg-accent/55" aria-hidden="true" />
          {bLabel}
        </span>
      </div>
    </div>
  );
}

/** Single-value line chart (for cost or latency trends) */
export function Sparkline({
  values,
  height = 40,
  tone = 'ok',
}: {
  values: number[];
  height?: number;
  tone?: 'ok' | 'accent';
}) {
  const max = Math.max(1, ...values);
  const color = tone === 'ok' ? 'var(--color-ok)' : 'var(--color-accent)';
  const pts = values
    .map((v, i) => {
      const x = values.length === 1 ? 0 : (i / (values.length - 1)) * 100;
      const y = height - (v / max) * (height - 4) - 2;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
  return (
    <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }} aria-hidden="true">
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Horizontal proportion bars: for breakdown by container/model */
export function HBarList({
  rows,
  fmt,
  emptyLabel = tr("暂无数据"),
}: {
  rows: { key: string; value: number; sub?: string }[];
  fmt: (n: number) => string;
  emptyLabel?: string;
}) {
  if (!rows.length) return <p className="py-6 text-center text-xs text-ink-faint">{emptyLabel}</p>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-3">
      {rows.map((r) => (
        <li key={r.key}>
          <div className="flex items-baseline justify-between gap-3">
            <span className="truncate text-xs text-ink">{r.key}</span>
            <span className="num shrink-0 text-xs text-ink-dim">{fmt(r.value)}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full rounded-full bg-accent/70"
              style={{ width: `${Math.max(2, (r.value / max) * 100)}%` }}
            />
          </div>
          {r.sub ? <p className="mt-1 text-[10px] text-ink-faint">{r.sub}</p> : null}
        </li>
      ))}
    </ul>
  );
}
