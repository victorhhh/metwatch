// ---------------------------------------------------------------------------
// Reader for monitor.json, the history file written before the SQLite
// database (core/history-db.ts). Kept so an upgrade imports that data once.
// ---------------------------------------------------------------------------

import type { MonitorState } from './monitor.ts';
import type { HistoryPoint, MonitorEvent } from '../types/monitor.types.ts';

const VERSION = 1;
const EVENT_KINDS = new Set<MonitorEvent['kind']>(['started', 'stopped', 'crashed', 'restarted', 'removed', 'alert']);

type Tuple = [number, number | null, number | null];

const numOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));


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

