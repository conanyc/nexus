import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import { cn } from '../lib/cn.ts';

type ToastTone = 'success' | 'error' | 'info' | 'warn';
interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
}

const ToastContext = createContext<{ push: (message: string, tone?: ToastTone) => void }>({
  push: () => {},
});

export function useToast() {
  return useContext(ToastContext);
}

const toneMeta: Record<ToastTone, { icon: React.ReactNode; className: string }> = {
  success: { icon: <CheckCircle2 className="size-4" />, className: 'border-ok/30 text-ok' },
  error: { icon: <XCircle className="size-4" />, className: 'border-err/30 text-err' },
  warn: { icon: <AlertTriangle className="size-4" />, className: 'border-warn/30 text-warn' },
  info: { icon: <Info className="size-4" />, className: 'border-accent/30 text-accent' },
};

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const push = useCallback((message: string, tone: ToastTone = 'info') => {
    const id = Date.now() + Math.random();
    setItems((prev) => [...prev, { id, tone, message }].slice(-4));
    setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== id)), 4200);
  }, []);

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 p-4"
        style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
        aria-live="polite"
        aria-atomic="false"
      >
        {items.map((t) => (
          <div
            key={t.id}
            className={cn(
              'pointer-events-auto flex w-full max-w-md items-start gap-2 rounded-md border bg-surface px-3.5 py-2.5 text-[13px] shadow-lg',
              toneMeta[t.tone].className,
            )}
          >
            <span className="mt-0.5 shrink-0">{toneMeta[t.tone].icon}</span>
            <span className="text-ink text-pretty">{t.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
