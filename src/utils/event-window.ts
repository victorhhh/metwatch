// ---------------------------------------------------------------------------
// Event window — which stretch of a process's output belongs to an event.
//
// Output has no marker between one run and the next, so a crash is hard to
// find in a long log. The events around it do say when each run began and
// ended; this turns them into a time window to ask the logs for:
//
//   crashed / stopped / alert   from the start of that run up to the event
//   started / restarted         from the start, for the first minute
//
// Pure: imported by the browser app too.
// ---------------------------------------------------------------------------

import type { MonitorEvent } from '../types/monitor.types.ts';

/** The last lines of a process can arrive just after its exit is recorded. */
const EXIT_GRACE_MS = 1_500;
const STARTUP_MS = 60_000;
/** Used when the start of the run isn't among the events. */
const FALLBACK_MS = 10 * 60_000;

export interface EventWindow {
  since: number;
  until: number;
  /** False when the start of the run is unknown and `since` is a guess. */
  startKnown: boolean;
}

const isStart = (e: MonitorEvent): boolean => e.kind === 'started' || e.kind === 'restarted';
const isEnd = (e: MonitorEvent): boolean => e.kind === 'crashed' || e.kind === 'stopped' || e.kind === 'removed';

/** `events` may mix processes and come in any order. */
export function eventWindow(events: readonly MonitorEvent[], event: MonitorEvent): EventWindow {
  const own = events.filter(e => e.process === event.process).sort((a, b) => a.at - b.at);

  if (isStart(event)) {
    const end = own.find(e => isEnd(e) && e.at > event.at);
    // `started` and `restarted` are recorded together, a moment apart.
    return { since: event.at - 50, until: Math.min(event.at + STARTUP_MS, end ? end.at + EXIT_GRACE_MS : Number.MAX_SAFE_INTEGER), startKnown: true };
  }

  const start = own.findLast(e => e.kind === 'started' && e.at <= event.at) ?? own.findLast(e => isStart(e) && e.at <= event.at);
  // Never reach into the next run, however soon it started.
  const next = own.find(e => isStart(e) && e.at > event.at);
  const until = Math.min(event.at + EXIT_GRACE_MS, next ? next.at - 1 : Number.MAX_SAFE_INTEGER);
  return start
    ? { since: start.at - 50, until, startKnown: true }
    : { since: event.at - FALLBACK_MS, until, startKnown: false };
}
