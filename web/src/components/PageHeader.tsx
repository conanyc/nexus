import React from 'react';

export function PageHeader({
  title,
  desc,
  actions,
  breadcrumb,
}: {
  title: string;
  desc?: string;
  actions?: React.ReactNode;
  breadcrumb?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 pb-5">
      <div className="min-w-0">
        {breadcrumb ? <div className="mb-1.5 text-xs text-ink-faint">{breadcrumb}</div> : null}
        <h1 className="text-lg font-semibold text-ink text-balance">{title}</h1>
        {desc ? <p className="mt-1 max-w-2xl text-[13px] text-ink-dim text-pretty">{desc}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </header>
  );
}
