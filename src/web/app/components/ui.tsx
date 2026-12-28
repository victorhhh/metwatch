// ---------------------------------------------------------------------------
// UI primitives: cards, status pills, badges, meters, stat tiles, dialogs,
// toasts. Status is never color-only: every pill carries an icon and a label.
// ---------------------------------------------------------------------------

import { createPortal } from 'react-dom';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ManagedProcess } from '../../protocol.ts';
import { sourceLabel } from '../../../types/managed-process.types.ts';
import { IconAlert, IconCheck, IconSpin, IconSquare, IconX } from './icons.tsx';

export function Card({ title, sub, right, children, flush = false, className = '' }: {
  title?: React.ReactNode; sub?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; flush?: boolean; className?: string;
}): React.ReactElement {
  return (
    <section className={`card ${className}`}>
      {(title || right) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {sub && <span className="sub">{sub}</span>}
          {right && <div className="right">{right}</div>}
        </header>
      )}
      <div className={flush ? 'card-body flush' : 'card-body'}>{children}</div>
    </section>
  );
}

const STATUS: Record<ManagedProcess['status'], { label: string; tone: string; icon: React.ReactElement }> = {
  running:    { label: 'Running',    tone: 'good',     icon: <IconCheck size={13} /> },
  restarting: { label: 'Restarting', tone: 'warning',  icon: <IconSpin size={13} /> },
  crashed:    { label: 'Crashed',    tone: 'critical', icon: <IconX size={13} /> },
  stopped:    { label: 'Stopped',    tone: 'neutral',  icon: <IconSquare size={13} /> },
};

export function StatusPill({ status }: { status: ManagedProcess['status'] }): React.ReactElement {
  const s = STATUS[status];
  return <span className={`pill tone-${s.tone}`}>{s.icon}{s.label}</span>;
}

export function SourceBadge({ source }: { source: ManagedProcess['source'] }): React.ReactElement {
  const label = sourceLabel(source);
  return <span className="badge" title={`Managed by ${label}`}>{label}</span>;
}

export function Meter({ value, tone, label }: { value: number; tone: string; label: string }): React.ReactElement {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className={`meter tone-${tone}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label={label}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export function StatTile({ icon, label, value, unit, meta, children }: {
  icon: React.ReactNode; label: string; value: React.ReactNode; unit?: string; meta?: React.ReactNode; children?: React.ReactNode;
}): React.ReactElement {
  return (
    <section className="card stat">
      <div className="stat-label">{icon}{label}</div>
      <div className="stat-value">{value}{unit && <small>{unit}</small>}</div>
      {children}
      {meta && <div className="stat-meta">{meta}</div>}
    </section>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string;
}): React.ReactElement {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(o => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: React.ReactNode; title: string; children?: React.ReactNode }): React.ReactElement {
  return (
    <div className="empty">
      {icon}
      <h3>{title}</h3>
      {children}
    </div>
  );
}

// ── Confirm dialog ────────────────────────────────────────────────────────────

export function ConfirmDialog({ title, body, confirmLabel, danger, onConfirm, onCancel }: {
  title: string; body: React.ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => void; onCancel: () => void;
}): React.ReactElement {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  // In <body>: opened from a table cell, it would inherit the cell's styles.
  // React events still reach the row it was opened from, so they stop here.
  return createPortal(
    <div className="overlay" onClick={e => e.stopPropagation()} onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dlg-title">
        <h3 id="dlg-title">{title}</h3>
        <p>{body}</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="button" ref={confirmRef} className={danger ? 'btn danger solid' : 'btn primary'} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ── Toasts ────────────────────────────────────────────────────────────────────

interface Toast { id: number; ok: boolean; text: string }
const ToastContext = createContext<(ok: boolean, text: string) => void>(() => undefined);

export function ToastProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((ok: boolean, text: string) => {
    const id = Date.now() + Math.random();
    setToasts(t => [...t, { id, ok, text }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 4_500);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={`toast tone-${t.ok ? 'good' : 'critical'}`}>
            <span className="pill" style={{ padding: '0 6px' }}>{t.ok ? <IconCheck size={13} /> : <IconAlert size={13} />}</span>
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = (): ((ok: boolean, text: string) => void) => useContext(ToastContext);
