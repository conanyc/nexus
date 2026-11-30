import { tr, trt } from '../lib/i18n.ts';
/**
 * Basic UI primitives. All interactive elements keep 32/36px heights, 8px border radius,
 * and 150ms color transitions, with no gradients/glows/stacked shadows.
 */
import React, { useId, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '../lib/cn.ts';

/* ----------------------------- Containers ----------------------------- */

export function Panel({
  children,
  className,
  as: Tag = 'section',
}: {
  children: React.ReactNode;
  className?: string;
  as?: 'section' | 'div' | 'article';
}) {
  return <Tag className={cn('rounded-lg border border-line bg-surface', className)}>{children}</Tag>;
}

export function PanelHead({
  title,
  desc,
  actions,
  className,
}: {
  title: React.ReactNode;
  desc?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-start justify-between gap-4 border-b border-line px-5 py-3.5', className)}>
      <div className="min-w-0">
        <h2 className="truncate text-[13px] font-medium text-ink">{title}</h2>
        {desc ? <p className="mt-0.5 text-xs text-ink-faint text-pretty">{desc}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/* ----------------------------- Buttons ----------------------------- */

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md';

const btnBase =
  'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors duration-150 disabled:pointer-events-none disabled:opacity-45';

const btnVariant: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink hover:bg-accent-hover',
  secondary: 'border border-line bg-surface-2 text-ink hover:bg-surface-3 hover:border-line-strong',
  ghost: 'text-ink-dim hover:bg-surface-2 hover:text-ink',
  danger: 'border border-err/35 bg-err/10 text-err hover:bg-err/15',
};

const btnSize: Record<Size, string> = {
  sm: 'h-8 px-3 text-[13px]',
  md: 'h-9 px-4 text-[13px]',
};

export function Button({
  variant = 'secondary',
  size = 'sm',
  className,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size }) {
  return (
    <button type="button" className={cn(btnBase, btnVariant[variant], btnSize[size], className)} {...rest}>
      {children}
    </button>
  );
}

export function IconButton({
  label,
  className,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        'inline-flex size-8 items-center justify-center rounded-md text-ink-dim transition-colors duration-150 hover:bg-surface-2 hover:text-ink disabled:opacity-45',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/* ----------------------------- Status Badges ----------------------------- */

export type Tone = 'ok' | 'warn' | 'err' | 'info' | 'muted' | 'accent';

const toneClass: Record<Tone, string> = {
  ok: 'border-ok/25 bg-ok/10 text-ok',
  warn: 'border-warn/25 bg-warn/10 text-warn',
  err: 'border-err/25 bg-err/10 text-err',
  info: 'border-accent/25 bg-accent/10 text-accent',
  accent: 'border-accent/25 bg-accent/10 text-accent',
  muted: 'border-line bg-surface-2 text-ink-faint',
};

export function Badge({
  tone = 'muted',
  children,
  dot = true,
  className,
}: {
  tone?: Tone;
  children: React.ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap',
        toneClass[tone],
        className,
      )}
    >
      {dot ? <span className="size-1.5 rounded-full bg-current" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/* ----------------------------- Number Display ----------------------------- */

export function Stat({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  tone?: 'default' | 'ok' | 'warn' | 'err';
}) {
  const valueTone =
    tone === 'ok' ? 'text-ok' : tone === 'warn' ? 'text-warn' : tone === 'err' ? 'text-err' : 'text-ink';
  return (
    <Panel className="px-5 py-4">
      <p className="text-xs text-ink-faint">{label}</p>
      <p className={cn('num mt-1.5 text-2xl font-semibold text-balance', valueTone)}>{value}</p>
      {sub ? <p className="num mt-1 text-xs text-ink-dim">{sub}</p> : null}
    </Panel>
  );
}

/* ----------------------------- Empty States ----------------------------- */

export function EmptyState({
  icon,
  title,
  desc,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  desc?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
      {icon ? <div className="text-ink-faint">{icon}</div> : null}
      <div>
        <p className="text-sm font-medium text-ink text-balance">{title}</p>
        {desc ? <p className="mx-auto mt-1 max-w-md text-xs text-ink-dim text-pretty">{desc}</p> : null}
      </div>
      {action}
    </div>
  );
}

/* ----------------------------- Skeletons ----------------------------- */

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton rounded-md', className)} aria-hidden="true" />;
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2 p-5" aria-busy="true" aria-live="polite">
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-9 w-full" />
      ))}
    </div>
  );
}

/* ----------------------------- Forms ----------------------------- */

export function Field({
  label,
  hint,
  error,
  children,
  htmlFor,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
  htmlFor?: string;
}) {
  // Auto-generate an id and inject it into the child control so the label is associated with the input/select (screen-reader accessible)
  const autoId = React.useId();
  const id = htmlFor || autoId;
  const child = React.isValidElement(children)
    ? React.cloneElement(children as React.ReactElement<{ id?: string; 'aria-describedby'?: string }>, {
        id: (children as React.ReactElement<{ id?: string }>).props.id ?? id,
      })
    : children;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium text-ink-dim">
        {label}
      </label>
      {child}
      {error ? (
        <p className="text-xs text-err" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-ink-faint text-pretty">{hint}</p>
      ) : null}
    </div>
  );
}

const inputClass =
  'w-full rounded-md border border-line bg-canvas px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint/70 transition-colors duration-150 hover:border-line-strong focus:border-accent focus:outline-none';

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cn(inputClass, props.className)} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cn(inputClass, 'font-mono leading-5', props.className)} />;
}

/** Draw the select arrow as an inline SVG background: keeps native select keyboard/screen-reader support while restoring the arrow removed by appearance-none */
const selectArrow =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23747d8a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")";

/**
 * Native select vertical layout must be self-contained: h-8 (32px) - top/bottom borders (2px) = 30px content area,
 * with line-height locked at 30px and vertical padding zeroed for the text to be perfectly centered.
 * Previously we reused inputClass's py-2, then callers squeezed it to 28px with h-7, leaving only 10px of content area,
 * so text like "Follow provider default" was clipped at the bottom.
 */
const selectClass =
  'h-8 w-full appearance-none rounded-md border border-line bg-canvas pr-8 pl-3 text-[13px] leading-[30px] text-ink transition-colors duration-150 hover:border-line-strong focus:border-accent focus:outline-none';

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cn(selectClass, props.className)}
      style={{
        backgroundImage: selectArrow,
        backgroundRepeat: 'no-repeat',
        backgroundPosition: 'right 10px center',
        backgroundSize: '12px 12px',
        ...props.style,
      }}
    />
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  id?: string;
}) {
  const auto = useId();
  const inputId = id ?? auto;
  return (
    <button
      type="button"
      id={inputId}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-150',
        checked ? 'border-accent/40 bg-accent/25' : 'border-line bg-surface-2',
      )}
    >
      <span
        className={cn(
          'block size-3.5 rounded-full transition-transform duration-150',
          checked ? 'translate-x-[18px] bg-accent' : 'translate-x-[3px] bg-ink-faint',
        )}
      />
    </button>
  );
}

/* ----------------------------- Copy ----------------------------- */

export function CopyButton({ value, label = tr("复制") }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton
      label={done ? tr("已复制") : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        } catch {
          setDone(false);
        }
      }}
    >
      {done ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
    </IconButton>
  );
}

/* ----------------------------- Code Blocks ----------------------------- */

export function CodeBlock({ code, title }: { code: string; title?: string }) {
  return (
    <div className="overflow-hidden rounded-md border border-line bg-canvas">
      {title ? (
        <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
          <span className="text-[11px] text-ink-faint">{title}</span>
          <CopyButton value={code} />
        </div>
      ) : null}
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[11.5px] leading-5 text-ink-dim">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/* ----------------------------- Key-Value Rows ----------------------------- */

export function KV({ k, v, mono }: { k: string; v: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5">
      <span className="shrink-0 text-xs text-ink-faint">{k}</span>
      <span className={cn('min-w-0 truncate text-right text-xs text-ink', mono && 'font-mono')}>{v}</span>
    </div>
  );
}
