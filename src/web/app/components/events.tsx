// ---------------------------------------------------------------------------
// Event list — lifecycle events and alerts, newest first.
// ---------------------------------------------------------------------------

import React from 'react';
import type { MonitorEvent } from '../../protocol.ts';
import { relative } from '../lib/format.ts';
import { href } from '../lib/router.ts';
import { IconAlert, IconCheck, IconRestart, IconSquare, IconX } from './icons.tsx';

const KIND: Record<MonitorEvent['kind'], { label: string; tone: string; icon: React.ReactElement }> = {
  started:   { label: 'Started',   tone: 'good',     icon: <IconCheck size={14} /> },
  restarted: { label: 'Restarted', tone: 'accent',   icon: <IconRestart size={14} /> },
  stopped:   { label: 'Stopped',   tone: 'neutral',  icon: <IconSquare size={14} /> },
  crashed:   { label: 'Crashed',   tone: 'critical', icon: <IconX size={14} /> },
  alert:     { label: 'Alert',     tone: 'serious',  icon: <IconAlert size={14} /> },
};

const ALERT_LABEL: Record<NonNullable<MonitorEvent['alert']>, string> = {
  crash: 'Crash alert',
  'restart-loop': 'Crash loop alert',
  memory: 'Memory alert',
};

export function EventList({ events, limit, showProcess = true }: { events: MonitorEvent[]; limit?: number; showProcess?: boolean }): React.ReactElement {
  const list = [...events].reverse().slice(0, limit ?? events.length);
  if (list.length === 0) return <div className="empty" style={{ padding: 24 }}><span className="muted">No events recorded yet.</span></div>;
  return (
    <ul className="events">
      {list.map((e, i) => {
        const k = KIND[e.kind];
        return (
          <li key={`${e.at}-${i}`} className={`event tone-${k.tone}`}>
            <span className="icon">{k.icon}</span>
            <div>
              <div className="what">
                {e.alert ? ALERT_LABEL[e.alert] : k.label}
                {showProcess && <> · <a href={href({ page: 'process', name: e.process })} className="ink-2">{e.process}</a></>}
              </div>
              <div className="msg">{e.message}</div>
            </div>
            <time dateTime={new Date(e.at).toISOString()} title={new Date(e.at).toLocaleString()}>{relative(e.at)}</time>
          </li>
        );
      })}
    </ul>
  );
}
