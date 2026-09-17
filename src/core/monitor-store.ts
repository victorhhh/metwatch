// ---------------------------------------------------------------------------
// Monitor store — keeps history and events in <data dir>/monitor.json so they
// survive restarts of the dashboard or daemon.
//
// Points are stored as [at, cpu, memory] tuples (a day of history for one
// process is ~50 KB). Anything malformed is dropped on load instead of failing,
// and writes are atomic.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { dataDir, writeFileAtomic } from '../utils/paths.ts';
import type { MonitorState, MonitorStore } from './monitor.ts';
import type { HistoryPoint, MonitorEvent } from '../types/monitor.types.ts';

const VERSION = 1;
const EVENT_KINDS = new Set<MonitorEvent['kind']>(['started', 'stopped', 'crashed', 'restarted', 'alert']);

type Tuple = [number, number | null, number | null];

const numOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));

export function monitorStorePath(): string {
  return join(dataDir(), 'monitor.json');
}

/** Encode state for disk. Exported for tests. */
export function encodeMonitorState(state: MonitorState): string {
  const history: Record<string, Tuple[]> = {};
  for (const [name, points] of Object.entries(state.history)) {
    history[name] = points.map(p => [p.at, p.cpu, p.memory]);
  }
  return JSON.stringify({ version: VERSION, history, events: state.events });
}

/** Decode and validate state from disk; null when unusable. Exported for tests. */
export function decodeMonitorState(text: string): MonitorState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const { version, history, events } = raw as Record<string, unknown>;
  if (version !== VERSION) return null;

  const out: MonitorState = { history: {}, events: [] };
  if (typeof history === 'object' && history !== null) {
    for (const [name, points] of Object.entries(history)) {
      if (!Array.isArray(points)) continue;
      const kept: HistoryPoint[] = [];
      for (const p of points) {
        if (Array.isArray(p) && typeof p[0] === 'number' && numOrNull(p[1]) && numOrNull(p[2])) {
          kept.push({ at: p[0], cpu: p[1], memory: p[2] });
        }
      }
      if (kept.length > 0) out.history[name] = kept;
    }
  }
  if (Array.isArray(events)) {
    for (const e of events) {
      if (typeof e !== 'object' || e === null) continue;
      const { at, kind, process, message, alert } = e as Record<string, unknown>;
      if (typeof at !== 'number' || typeof process !== 'string' || typeof message !== 'string') continue;
      if (!EVENT_KINDS.has(kind as MonitorEvent['kind'])) continue;
      const event: MonitorEvent = { at, kind: kind as MonitorEvent['kind'], process, message };
      if (typeof alert === 'string') event.alert = alert as MonitorEvent['alert'];
      out.events.push(event);
    }
  }
  return out;
}

export function createFileMonitorStore(path: string = monitorStorePath()): MonitorStore {
  return {
    load: () => (existsSync(path) ? decodeMonitorState(readFileSync(path, 'utf-8')) : null),
    save: (state) => writeFileAtomic(path, encodeMonitorState(state)),
  };
}
