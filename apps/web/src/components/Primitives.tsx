import { type ReactNode, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { CheckCircle2, AlertTriangle, Info, X } from 'lucide-react';

export interface ToastItem {
  id: string;
  tone: 'success' | 'warning' | 'info';
  message: string;
}

export function AnimatedNumber({
  value,
  formatter = (n) => n.toFixed(1),
  className = '',
}: {
  value: number;
  formatter?: (n: number) => string;
  className?: string;
}) {
  const [display, setDisplay] = useState(value);

  useEffect(() => {
    const start = display;
    const diff = value - start;
    if (Math.abs(diff) < 0.01) {
      setDisplay(value);
      return;
    }
    let rafId = 0;
    const duration = 340;
    const t0 = performance.now();

    const step = (now: number) => {
      const progress = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplay(start + diff * eased);
      if (progress < 1) {
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return <span className={`font-mono-tabular ${className}`}>{formatter(display)}</span>;
}

export function GlassCard({
  children,
  className = '',
  interactive = false,
}: {
  children: ReactNode;
  className?: string;
  interactive?: boolean;
}) {
  return (
    <div
      className={`glass-panel rounded-2xl p-5 ${interactive ? 'glass-panel-hover' : ''} ${className}`}
    >
      {children}
    </div>
  );
}

export function StatusPill({
  tone,
  children,
  pulse = false,
}: {
  tone: 'emerald' | 'amber' | 'violet' | 'cyan' | 'rose' | 'slate';
  children: ReactNode;
  pulse?: boolean;
}) {
  const palette: Record<typeof tone, string> = {
    emerald: 'bg-emerald-500/12 text-emerald-300 border-emerald-400/25',
    amber: 'bg-amber-500/12 text-amber-300 border-amber-400/25',
    violet: 'bg-violet-500/14 text-violet-300 border-violet-400/28',
    cyan: 'bg-cyan-500/12 text-cyan-300 border-cyan-400/25',
    rose: 'bg-rose-500/14 text-rose-300 border-rose-400/28',
    slate: 'bg-white/6 text-slate-300 border-white/12',
  };
  const dotColor: Record<typeof tone, string> = {
    emerald: 'bg-emerald-400',
    amber: 'bg-amber-400',
    violet: 'bg-violet-400',
    cyan: 'bg-cyan-400',
    rose: 'bg-rose-400',
    slate: 'bg-slate-400',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${palette[tone]}`}
    >
      <span className="relative flex h-2 w-2">
        {pulse && (
          <span
            className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${dotColor[tone]}`}
          />
        )}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${dotColor[tone]}`} />
      </span>
      {children}
    </span>
  );
}

export function ModalDialog({
  open,
  onClose,
  title,
  subtitle,
  children,
  maxWidthClass = 'max-w-xl',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  maxWidthClass?: string;
}) {
  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 10 }}
            transition={{ type: 'spring', stiffness: 400, damping: 30 }}
            className={`relative z-10 w-full ${maxWidthClass} max-h-[90vh] overflow-y-auto glass-panel rounded-2xl border border-white/12 p-6 shadow-2xl`}
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-lg font-semibold text-white">{title}</h3>
                {subtitle && <p className="mt-0.5 text-sm text-slate-400">{subtitle}</p>}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-white/8 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {children}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

export function ToastViewport({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}) {
  return (
    <div className="fixed right-4 bottom-4 z-50 flex flex-col gap-2.5 max-w-sm w-full pointer-events-none">
      <AnimatePresence>
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            initial={{ opacity: 0, y: 16, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, x: 24 }}
            className="pointer-events-auto glass-panel flex items-center gap-3 rounded-xl border border-white/15 px-4 py-3 text-sm shadow-xl"
          >
            {t.tone === 'success' && <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />}
            {t.tone === 'warning' && <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />}
            {t.tone === 'info' && <Info className="h-4 w-4 shrink-0 text-cyan-400" />}
            <span className="flex-1 text-slate-100">{t.message}</span>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              className="text-slate-400 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
