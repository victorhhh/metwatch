// ---------------------------------------------------------------------------
// Live store — one WebSocket to the MetWatch web server, reduced into an
// immutable snapshot that components read with useSyncExternalStore.
// ---------------------------------------------------------------------------

import { useRef, useSyncExternalStore } from 'react';
import { currentServer, serverPath } from './context.ts';
import type {
  HostSummary, LogLine, Me, MonitorEvent, ProcessInfo, RuntimeMetrics, ServerMessage, SystemSample, SystemState, WebProcess,
} from '../../protocol.ts';

export const MAX_LOGS = 2_000;
const MAX_EVENTS = 300;
const MAX_LIVE_POINTS = 450;

/** locked: local dashboard without its link; login: remote dashboard, sign in required. */
export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'locked' | 'login' | 'instance-lost';

export interface UsagePoint { at: number; cpu: number | null; memory: number | null }

export interface LiveState {
  status: ConnectionStatus;
  me: Me | null;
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
  me: null,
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

/** Why the socket closed: signed out / never signed in, or just unreachable. */
async function authState(): Promise<'ok' | 'locked' | 'login'> {
  try {
    const res = await fetch(serverPath('/api/me'), { credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (res.ok) {
      set({ me: await res.json() as Me });
      return 'ok';
    }
    if (res.status !== 401 && res.status !== 403) return 'ok';
    const body = await res.json().catch(() => ({})) as { login?: boolean };
    return body.login ? 'login' : 'locked';
  } catch {
    return 'ok';
  }
}

export interface SignInProblem {
  message: string;
  /** The server is waiting for a two-factor code (the form then asks for it). */
  totp: boolean;
}

export async function signIn(username: string, password: string, code?: string): Promise<SignInProblem | null> {
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ username, password, ...(code ? { code } : {}) }),
    });
    const body = await res.json().catch(() => ({})) as { error?: string; totp?: boolean };
    if (!res.ok) return { message: body.error ?? `Sign-in failed (${res.status}).`, totp: body.totp === true };
  } catch {
    return { message: 'MetWatch is not reachable.', totp: false };
  }
  set({ status: 'connecting' });
  await authState();
  connect();
  return null;
}

export async function signOut(): Promise<void> {
  try {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' } });
  } catch { /* the session expires anyway */ }
  signedOut = true;
  socket?.close();
  set({ status: 'login', me: null, host: null });
}

let signedOut = false;

const INITIAL: LiveState = { ...state };
let connectedTo: string | null = currentServer();
let switching = false;

/** Show another server: drop what we have and connect to it. */
function switchServer(next: string | null): void {
  connectedTo = next;
  switching = true;
  socket?.close();
  socket = null;
  retry = 0;
  set({ ...INITIAL, status: 'connecting' });
  switching = false;
  connect();
}

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    const next = currentServer();
    if (next !== connectedTo) switchServer(next);
  });
}

export function connect(): void {
  if (socket) return;
  const target = connectedTo;
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${serverPath('/ws', target)}`;
  const ws = new WebSocket(url);
  socket = ws;
  signedOut = false;
  ws.onopen = () => {
    retry = 0;
    void authState();
  };
  ws.onmessage = (e) => {
    if (target !== connectedTo) return;
    try {
      apply(JSON.parse(String(e.data)) as ServerMessage);
    } catch {
      // ignore malformed frames
    }
  };
  ws.onclose = () => {
    // A socket for a server we switched away from: ignore.
    if (switching || target !== connectedTo) return;
    socket = null;
    void (async () => {
      if (signedOut) return;
      const auth = await authState();
      if (auth !== 'ok') {
        set({ status: auth });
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
