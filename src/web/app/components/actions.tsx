// ---------------------------------------------------------------------------
// Process actions (restart / reload / stop) with confirmation and feedback.
// ---------------------------------------------------------------------------

import React, { useState } from 'react';
import type { ProcessAction, WebProcess } from '../../protocol.ts';
import { runAction } from '../lib/api.ts';
import { displayName } from '../lib/format.ts';
import { IconPlay, IconReload, IconRestart, IconStop, IconTrash } from './icons.tsx';
import { ConfirmDialog, useToast } from './ui.tsx';
import { useLive } from '../lib/store.ts';
import { href } from '../lib/router.ts';

const COPY: Record<ProcessAction, { title: string; verb: string; body: (p: WebProcess) => string }> = {
  restart: { title: 'Restart process', verb: 'Restart', body: p => `${displayName(p)} will be stopped and started again. Open connections will be dropped.` },
  reload: {
    title: 'Reload process',
    verb: 'Reload',
    body: p => p.execMode === 'cluster'
      ? `${displayName(p)} will reload one instance at a time, without downtime.`
      : `${displayName(p)} is not in cluster mode, so reloading restarts it.`,
  },
  stop: { title: 'Stop process', verb: 'Stop', body: p => `${displayName(p)} will be stopped and won't restart automatically.` },
  remove: { title: 'Remove process', verb: 'Remove', body: p => `${displayName(p)} will be stopped and taken off MetWatch's list, including the list saved with "mw save". Its files are not touched.` },
};

export function ProcessActions({ process: p, compact = false }: { process: WebProcess; compact?: boolean }): React.ReactElement | null {
  const [pending, setPending] = useState<ProcessAction | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const viewer = useLive(s => s.me?.role === 'viewer');

  const run = async (action: ProcessAction): Promise<void> => {
    setPending(null);
    setBusy(true);
    const res = await runAction(p.name, action);
    setBusy(false);
    toast(res.ok, res.message);
    if (res.ok && action === 'remove' && !compact) location.hash = href({ page: 'processes' });
  };

  // Viewers can't change anything (the server refuses it too).
  if (viewer) return null;
  // Only PM2 has a zero-downtime reload; containers and MetWatch processes restart.
  const canReload = p.source === 'pm2';
  const stopped = p.status === 'stopped';
  // PM2 and Docker delete what they created; MetWatch only removes its own.
  const canRemove = (p.source ?? 'metwatch') === 'metwatch';
  const size = compact ? 'btn sm' : 'btn';
  const icon = compact ? ' icon' : '';
  const stop = (e: React.MouseEvent): void => e.stopPropagation();

  return (
    <span className={compact ? 'row-actions' : ''} style={compact ? undefined : { display: 'inline-flex', gap: 8 }} onClick={stop}>
      <button type="button" className={`${size}${icon}`} disabled={busy} onClick={() => (stopped ? void run('restart') : setPending('restart'))} title={stopped ? 'Start' : 'Restart'} aria-label={`${stopped ? 'Start' : 'Restart'} ${p.name}`}>
        {stopped ? <IconPlay size={14} /> : <IconRestart size={14} />}{!compact && (stopped ? 'Start' : 'Restart')}
      </button>
      {canReload && (
        <button type="button" className={`${size}${icon}`} disabled={busy || stopped} onClick={() => setPending('reload')} title="Reload (zero downtime)" aria-label={`Reload ${p.name}`}>
          <IconReload size={14} />{!compact && 'Reload'}
        </button>
      )}
      <button type="button" className={`${size}${icon} danger`} disabled={busy || stopped} onClick={() => setPending('stop')} title="Stop" aria-label={`Stop ${p.name}`}>
        <IconStop size={14} />{!compact && 'Stop'}
      </button>
      {canRemove && (
        <button type="button" className={`${size}${icon} danger`} disabled={busy} onClick={() => setPending('remove')} title="Remove from MetWatch" aria-label={`Remove ${p.name}`}>
          <IconTrash size={14} />{!compact && 'Remove'}
        </button>
      )}
      {pending && (
        <ConfirmDialog
          title={COPY[pending].title}
          body={COPY[pending].body(p)}
          confirmLabel={COPY[pending].verb}
          danger={pending === 'stop' || pending === 'remove'}
          onCancel={() => setPending(null)}
          onConfirm={() => void run(pending)}
        />
      )}
    </span>
  );
}
