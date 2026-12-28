// ---------------------------------------------------------------------------
// Event list — lifecycle events and alerts, newest first. Opening one shows
// what the process printed during that run (see utils/event-window.ts).
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import type { LogLine, MonitorEvent } from '../../protocol.ts';
import { eventWindow } from '../../../utils/event-window.ts';
import { fetchLogs } from '../lib/api.ts';
import { LogViewer } from './logs.tsx';
import { relative } from '../lib/format.ts';
import { href } from '../lib/router.ts';
import { IconAlert, IconCheck, IconChevronLeft, IconRestart, IconSquare, IconTrash, IconX } from './icons.tsx';

const KIND: Record<MonitorEvent['kind'], { label: string; tone: string; icon: React.ReactElement }> = {
  started:   { label: 'Started',   tone: 'good',     icon: <IconCheck size={14} /> },
  restarted: { label: 'Restarted', tone: 'accent',   icon: <IconRestart size={14} /> },
  stopped:   { label: 'Stopped',   tone: 'neutral',  icon: <IconSquare size={14} /> },
  crashed:   { label: 'Crashed',   tone: 'critical', icon: <IconX size={14} /> },
  removed:   { label: 'Removed',   tone: 'neutral',  icon: <IconTrash size={14} /> },
  alert:     { label: 'Alert',     tone: 'serious',  icon: <IconAlert size={14} /> },
};

const ALERT_LABEL: Record<NonNullable<MonitorEvent['alert']>, string> = {
  crash: 'Crash alert',
  'restart-loop': 'Crash loop alert',
  memory: 'Memory alert',
};

const keyOf = (e: MonitorEvent): string => `${e.at}|${e.process}|${e.kind}|${e.alert ?? ''}`;

const MAX_LINES = 400;

/** What the process printed during the run an event belongs to. */
function EventOutput({ event, context }: { event: MonitorEvent; context: MonitorEvent[] }): React.ReactElement {
  // Fixed when opened: events that arrive later must not reload or move it.
  const [window] = useState(() => eventWindow(context, event));
  const [lines, setLines] = useState<LogLine[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchLogs(event.process, MAX_LINES, window)
      .then(l => { if (!cancelled) setLines(l); })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [event.process, window]);

  const starting = event.kind === 'started' || event.kind === 'restarted';
  const what = starting
    ? 'First output after this start'
    : window.startKnown
      ? `Output of this run, started ${new Date(window.since).toLocaleString()}`
      : 'Output of the 10 minutes before this event';
  return (
    <div className="event-output">
      <div className="muted event-output-head">
        <span>{what}{lines !== null && lines.length >= MAX_LINES ? ` (last ${MAX_LINES} lines)` : ''}</span>
        <a href={href({ page: 'process', name: event.process })}>Open {event.process}</a>
      </div>
      {error !== null ? <div className="logs-empty">{error}</div>
        : lines === null ? <div className="logs-empty">Loading…</div>
          : lines.length === 0 ? <div className="logs-empty">No output is kept for this run.</div>
            : <LogViewer lines={lines} sources={[]} fixedSource={event.process} height="short" live={false} />}
    </div>
  );
}

export function EventList({ events, limit, showProcess = true, context = events }: {
  events: MonitorEvent[];
  limit?: number;
  showProcess?: boolean;
  /** Unfiltered events, to tell where each run began; defaults to `events`. */
  context?: MonitorEvent[];
}): React.ReactElement {
  const [open, setOpen] = useState<string | null>(null);
  const list = [...events].reverse().slice(0, limit ?? events.length);
  if (list.length === 0) return <div className="empty" style={{ padding: 24 }}><span className="muted">No events recorded yet.</span></div>;
  return (
    <ul className="events">
      {list.map((e) => {
        const k = KIND[e.kind];
        const key = keyOf(e);
        const isOpen = open === key;
        const label = e.alert ? ALERT_LABEL[e.alert] : k.label;
        return (
          <li key={key} className={isOpen ? 'event-item open' : 'event-item'}>
            <button type="button" className={`event tone-${k.tone}`} aria-expanded={isOpen} title={isOpen ? 'Hide output' : 'Show what it printed'} onClick={() => setOpen(isOpen ? null : key)}>
              <span className="icon">{k.icon}</span>
              <span>
                <span className="what">{label}{showProcess && <> · <span className="ink-2">{e.process}</span></>}</span>
                <span className="msg">{e.message}</span>
              </span>
              <time dateTime={new Date(e.at).toISOString()} title={new Date(e.at).toLocaleString()}>{relative(e.at)}</time>
              <span className="chevron" aria-hidden="true"><IconChevronLeft size={14} /></span>
            </button>
            {isOpen && <EventOutput event={e} context={context} />}
          </li>
        );
      })}
    </ul>
  );
}
