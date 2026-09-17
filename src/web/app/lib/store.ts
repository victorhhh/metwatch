// ---------------------------------------------------------------------------
// Live store — one WebSocket to the MetWatch web server, reduced into an
// immutable snapshot that components read with useSyncExternalStore.
// ---------------------------------------------------------------------------

import { useRef, useSyncExternalStore } from 'react';
import type {
  HostSummary, LogLine, MonitorEvent, ProcessInfo, RuntimeMetrics, ServerMessage, SystemSample, SystemState, WebProcess,
} from '../../protocol.ts';

export const MAX_LOGS = 2_000;
const MAX_EVENTS = 300;
const MAX_LIVE_POINTS = 450;

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'locked' | 'instance-lost';

export interface UsagePoint { at: number; cpu: number | null; memory: number | null }

export interface LiveState {
  status: ConnectionStatus;
  host: HostSummary | null;
  refreshMs: number;
  system: SystemState;
  systemHistory: SystemSample[];
  processes: WebProcess[];
  runtime: RuntimeMetrics[];
  top: ProcessInfo[];
  logs: LogLine[];
  events: MonitorEvent[];
  /** Live CPU/memory samples per managed process, collected since the page opened. */
  usage: Record<string, UsagePoint[]>;
}

let state: LiveState = {
  status: 'connecting',
  host: null,
  refreshMs: 2000,
  system: { cpu: null, memory: null, disk: null, network: null },
  systemHistory: [],
  processes: [],
  runtime: [],
  top: [],
  logs: [],
  events: [],
  usage: {},
};

const listeners = new Set<() => void>();
function set(next: Partial<LiveState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

function recordUsage(processes: WebProcess[]): Record<string, UsagePoint[]> {
  const at = Date.now();
  const usage = { ...state.usage };
  for (const p of processes) {
    const points = [...(usage[p.name] ?? []), { at, cpu: p.usage?.cpu ?? null, memory: p.usage?.memory ?? null }];
    usage[p.name] = points.length > MAX_LIVE_POINTS ? points.slice(-MAX_LIVE_POINTS) : points;
  }
  return usage;
}

function apply(msg: ServerMessage): void {
  switch (msg.type) {
    case 'init':
      set({
        status: 'live',
        host: msg.host,
        refreshMs: msg.refreshMs,
        system: msg.system,
        systemHistory: msg.systemHistory,
        processes: msg.processes,
        runtime: msg.runtime,
        top: msg.top,
        logs: msg.logs.slice(-MAX_LOGS),
        events: msg.events.slice(-MAX_EVENTS),
        usage: recordUsage(msg.processes),
      });
      return;
    case 'system': {
      const history = [...state.systemHistory, msg.sample];
      set({ system: msg.system, systemHistory: history.length > 900 ? history.slice(-900) : history });
      return;
    }
    case 'processes':
      set({ processes: msg.processes, usage: recordUsage(msg.processes) });
      return;
    case 'runtime':
      set({ runtime: msg.runtime });
      return;
    case 'top':
      set({ top: msg.top });
      return;
    case 'logs': {
      const logs = state.logs.concat(msg.lines);
      set({ logs: logs.length > MAX_LOGS ? logs.slice(-MAX_LOGS) : logs });
      return;
    }
    case 'event': {
      const events = [...state.events, msg.event];
      set({ events: events.length > MAX_EVENTS ? events.slice(-MAX_EVENTS) : events });
      return;
    }
    case 'connection':
      set({ status: msg.status === 'lost' ? 'instance-lost' : 'live' });
      return;
  }
}

let socket: WebSocket | null = null;
let retry = 0;

async function isLocked(): Promise<boolean> {
  try {
    const res = await fetch('/api/state', { credentials: 'same-origin' });
    return res.status === 401 || res.status === 403;
  } catch {
    return false;
  }
}

export function connect(): void {
  if (socket) return;
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  const ws = new WebSocket(url);
  socket = ws;
  ws.onopen = () => { retry = 0; };
  ws.onmessage = (e) => {
    try {
      apply(JSON.parse(String(e.data)) as ServerMessage);
    } catch {
      // ignore malformed frames
    }
  };
  ws.onclose = () => {
    socket = null;
    void (async () => {
      if (await isLocked()) {
        set({ status: 'locked' });
        return;
      }
      set({ status: state.host ? 'reconnecting' : 'connecting' });
      const delay = Math.min(10_000, 500 * 2 ** retry++);
      setTimeout(connect, delay);
    })();
  };
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  return false;
}

const subscribe = (cb: () => void): (() => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/**
 * Reads a slice of live state. Selectors may derive arrays (e.g. names):
 * a result shallow-equal to the previous one is reused, so React sees a
 * stable snapshot and doesn't re-render in a loop.
 */
export function useLive<T>(select: (s: LiveState) => T): T {
  const last = useRef<{ value: T } | null>(null);
  return useSyncExternalStore(subscribe, () => {
    const next = select(state);
    if (last.current && shallowEqual(last.current.value, next)) return last.current.value;
    last.current = { value: next };
    return next;
  });
}
