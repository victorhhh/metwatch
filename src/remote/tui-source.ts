// ---------------------------------------------------------------------------
// Remote TUI source — the terminal dashboard showing another server.
//
// Reads the same live stream the web dashboard uses (WebSocket with an API
// token) and turns it into what the TUI already understands:
//   system metrics      → state-manager + metrics:* events
//   OS process list     → processes:updated
//   managed processes   → a LauncherHandle cache + managed:* events on changes
//   logs, runtime, events → log:line, metrics:runtime:updated, monitor:event
// Actions (restart / stop / reload) go to the server's API; the server decides
// what the token's role allows. Widgets don't know the data is remote.
// ---------------------------------------------------------------------------

import { bus } from '../core/event-bus.ts';
import { createLogManager, type LogManagerHandle } from '../core/log-manager.ts';
import type { LauncherHandle } from '../core/launcher.ts';
import {
  updateCpuMetrics, updateDiskMetrics, updateMemoryMetrics, updateNetworkMetrics, updateProcesses, updateRuntimeMetrics,
} from '../core/state-manager.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';
import type { HostSummary, ServerMessage, SystemState, WebProcess } from '../web/protocol.ts';
import { describeNetworkError, request, tlsOptions, type SavedRemote } from './client.ts';

const CONNECT_TIMEOUT_MS = 10_000;
const MAX_RETRY_MS = 15_000;

export interface RemoteDashboardSource {
  launcher: LauncherHandle;
  logManager: LogManagerHandle;
  host: HostSummary;
  close: () => void;
}

/** Managed events implied by a status change. Exported for tests. */
export function managedTransitions(prev: ManagedProcess | undefined, next: ManagedProcess): Array<{ name: 'managed:started' | 'managed:stopped' | 'managed:crashed' | 'managed:restarted'; payload: never }> {
  const out: Array<{ name: 'managed:started' | 'managed:stopped' | 'managed:crashed' | 'managed:restarted'; payload: never }> = [];
  const emit = (name: typeof out[number]['name'], payload: object): void => { out.push({ name, payload: payload as never }); };
  if (!prev) {
    if (next.status === 'running') emit('managed:started', { id: next.name, pid: next.pid ?? 0 });
    return out;
  }
  if (prev.status === next.status && prev.pid === next.pid && prev.restarts === next.restarts) return out;
  switch (next.status) {
    case 'running':
      if (next.restarts > prev.restarts) emit('managed:restarted', { id: next.name, pid: next.pid ?? 0, restarts: next.restarts });
      else if (prev.status !== 'running' || prev.pid !== next.pid) emit('managed:started', { id: next.name, pid: next.pid ?? 0 });
      break;
    case 'crashed':
      if (prev.status !== 'crashed') emit('managed:crashed', { id: next.name, exitCode: next.exitCode, restarts: next.restarts });
      break;
    case 'stopped':
      if (prev.status !== 'stopped') emit('managed:stopped', { id: next.name });
      break;
    default:
      break;
  }
  return out;
}

const strip = ({ usage: _usage, ...p }: WebProcess): ManagedProcess => p;

export async function connectRemoteDashboard(remote: SavedRemote, opts: { scrollback: number }): Promise<RemoteDashboardSource> {
  const wsUrl = `${remote.url.replace(/^http/, 'ws')}/ws`;
  let cache = new Map<string, ManagedProcess>();
  let lastLogAt = 0;
  let socket: WebSocket | null = null;
  let closing = false;
  let retry = 0;
  let wasLive = false;
  const logManager = createLogManager(opts.scrollback);
  const notice = (text: string, tone: 'info' | 'success' | 'error'): void => bus.emit('ui:notice', { text, tone });

  function applySystem(system: SystemState): void {
    if (system.cpu) { updateCpuMetrics(system.cpu); bus.emit('metrics:cpu:updated', system.cpu); }
    if (system.memory) { updateMemoryMetrics(system.memory); bus.emit('metrics:memory:updated', system.memory); }
    if (system.disk) { updateDiskMetrics(system.disk); bus.emit('metrics:disk:updated', system.disk); }
    if (system.network) { updateNetworkMetrics(system.network); bus.emit('metrics:network:updated', system.network); }
  }

  function applyProcesses(list: WebProcess[]): void {
    const next = new Map(list.map(p => [p.name, strip(p)]));
    const previous = cache;
    cache = next;
    for (const p of next.values()) {
      for (const t of managedTransitions(previous.get(p.name), p)) bus.emit(t.name, t.payload);
    }
    for (const name of previous.keys()) {
      if (!next.has(name)) bus.emit('managed:removed', { id: name });
    }
  }

  function apply(msg: ServerMessage): HostSummary | null {
    switch (msg.type) {
      case 'init':
        applySystem(msg.system);
        applyProcesses(msg.processes);
        updateProcesses(msg.top);
        bus.emit('processes:updated', msg.top);
        for (const r of msg.runtime) { updateRuntimeMetrics(r); bus.emit('metrics:runtime:updated', r); }
        for (const line of msg.logs) {
          if (line.timestamp < lastLogAt) continue;
          bus.emit('log:line', line);
          lastLogAt = line.timestamp;
        }
        return msg.host;
      case 'system':
        applySystem(msg.system);
        return null;
      case 'processes':
        applyProcesses(msg.processes);
        return null;
      case 'top':
        updateProcesses(msg.top);
        bus.emit('processes:updated', msg.top);
        return null;
      case 'runtime':
        for (const r of msg.runtime) { updateRuntimeMetrics(r); bus.emit('metrics:runtime:updated', r); }
        return null;
      case 'logs':
        for (const line of msg.lines) {
          bus.emit('log:line', line);
          lastLogAt = Math.max(lastLogAt, line.timestamp);
        }
        return null;
      case 'event':
        bus.emit('monitor:event', msg.event);
        return null;
      case 'connection':
        notice(msg.status === 'lost' ? `The MetWatch daemon on ${remote.name} stopped.` : `${remote.name}: daemon is back.`, msg.status === 'lost' ? 'error' : 'success');
        return null;
    }
  }

  function open(onFirst?: (host: HostSummary) => void, onFail?: (err: Error) => void): void {
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${remote.token}` }, tls: tlsOptions(remote) } as unknown as string[]);
    socket = ws;
    let gotInit = false;
    ws.onmessage = (e) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(e.data)) as ServerMessage;
      } catch {
        return;
      }
      const host = apply(msg);
      if (host && !gotInit) {
        gotInit = true;
        retry = 0;
        if (wasLive) notice(`Reconnected to ${remote.name}.`, 'success');
        wasLive = true;
        onFirst?.(host);
      }
    };
    ws.onclose = () => {
      socket = null;
      if (closing) return;
      if (!gotInit && onFail) {
        onFail(new Error(`Could not open the live connection to ${remote.url}.`));
        return;
      }
      if (gotInit) notice(`Lost connection to ${remote.name}; reconnecting…`, 'error');
      const delay = Math.min(MAX_RETRY_MS, 1_000 * 2 ** retry++);
      setTimeout(() => { if (!closing) open(); }, delay);
    };
  }

  // Check the token first: a WebSocket refusal carries no reason.
  const me = await request(remote, '/api/me').catch((err: unknown) => { throw new Error(describeNetworkError(remote.url, err)); });
  if (me.status === 401) throw new Error(`${remote.url} rejected the saved token (revoked or user removed). Run \`mw remote add ${remote.name} ${remote.url}\` again.`);
  if (!me.ok) throw new Error(`${remote.url} answered ${me.status}.`);

  const host = await new Promise<HostSummary>((resolve, reject) => {
    const timer = setTimeout(() => {
      closing = true;
      socket?.close();
      reject(new Error(`${remote.url} did not send data within ${CONNECT_TIMEOUT_MS / 1000}s.`));
    }, CONNECT_TIMEOUT_MS);
    open(
      (h) => { clearTimeout(timer); resolve(h); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });

  // ── Actions → server API ────────────────────────────────────────────────
  const act = (action: 'restart' | 'stop' | 'reload' | 'remove', id: string): void => {
    void (async () => {
      try {
        const res = await request(remote, `/api/processes/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
        const body = await res.json().catch(() => ({})) as { message?: string; error?: string; ok?: boolean };
        if (!res.ok || body.ok === false) notice(body.error ?? body.message ?? `${remote.name} answered ${res.status}.`, 'error');
      } catch (err) {
        notice(describeNetworkError(remote.url, err), 'error');
      }
    })();
  };
  const unsubs = [
    bus.on('managed:restart:requested', ({ id }) => act('restart', id)),
    bus.on('managed:stop:requested', ({ id }) => act('stop', id)),
    bus.on('managed:reload:requested', ({ id }) => act('reload', id)),
    bus.on('managed:remove:requested', ({ id }) => act('remove', id)),
    // OS processes of another machine can't be killed from here.
    bus.on('process:kill:requested', ({ pid }) => bus.emit('process:kill:result', {
      pid, success: false, error: `killing OS processes isn't available for remote servers (${remote.name})`,
    })),
  ];

  const launcher: LauncherHandle = {
    startAll: () => undefined,
    restart: (id) => act('restart', id),
    stop: (id) => act('stop', id),
    remove: (id) => { act('remove', id); return cache.has(id); },
    stopAll: () => undefined,
    getAll: () => [...cache.values()].map(p => ({ ...p })),
    get: (id) => { const p = cache.get(id); return p ? { ...p } : undefined; },
    start: () => ({ ok: false, error: 'Start processes on the server, or from its web dashboard.' }),
  };

  return {
    launcher,
    logManager,
    host,
    close() {
      closing = true;
      socket?.close();
      for (const u of unsubs) u();
      logManager.destroy();
    },
  };
}
