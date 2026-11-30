import { tr, trt } from '../lib/i18n.ts';
import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { Button, IconButton } from './ui.tsx';
import { cn } from '../lib/cn.ts';

/**
 * Modal dialog: uses the native <dialog>, which provides focus trapping, Esc-to-close, and an inert backdrop.
 */
export function Dialog({
  open,
  onClose,
  title,
  desc,
  children,
  footer,
  width = 'max-w-lg',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  desc?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className={cn(
        'z-50 w-[calc(100vw-2rem)] rounded-lg border border-line bg-surface p-0 text-ink',
        width,
      )}
      aria-labelledby="dialog-title"
    >
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-3.5">
        <div>
          <h2 id="dialog-title" className="text-sm font-medium text-ink text-balance">
            {title}
          </h2>
          {desc ? <p className="mt-0.5 text-xs text-ink-faint text-pretty">{desc}</p> : null}
        </div>
        <IconButton label={tr("关闭")} onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
      {footer ? <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div> : null}
    </dialog>
  );
}

/** Destructive-action confirmation (AlertDialog semantics) */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  desc,
  confirmLabel = tr("确认"),
  danger = true,
  busy = false,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  desc: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>{tr("\n            取消\n          ")}</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} disabled={busy}>
            {busy ? tr("处理中…") : confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-[13px] leading-6 text-ink-dim text-pretty">{desc}</p>
    </Dialog>
  );
}
