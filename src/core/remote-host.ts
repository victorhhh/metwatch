// ---------------------------------------------------------------------------
// Remote host — lets the TUI attach to a running daemon.
//
// Exposes the same LauncherHandle / LogManagerHandle the UI already uses, but
// backed by IPC:
//   - managed process list: cached, refreshed on every lifecycle event and
//     on a slow timer (metrics reported by PM2 / Docker live in that list)
//   - log history: fetched once, then live lines arrive via `subscribe`
//   - events (managed:*, log:line, runtime metrics) are re-emitted on the
//     local bus, so widgets work unchanged
//   - restart / stop / start requests are forwarded to the daemon
// Quitting the attached TUI never stops the daemon's processes.
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import { createPoller } from './poller.ts';
import { createLogManager, type LogManagerHandle } from './log-manager.ts';
import { updateRuntimeMetrics } from './state-manager.ts';
import { openIpcStream, requestAll, requestOne, type IpcStream } from './ipc-client.ts';
import type { LauncherHandle } from './launcher.ts';
import type { ForwardedEvent } from './ipc.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';

export interface RemoteHostHandle {
  launcher:   LauncherHandle;
  logManager: LogManagerHandle;
  close:      () => void;
}

export async function connectRemoteHost(opts: { scrollback: number; endpoint?: string; refreshMs?: number }): Promise<RemoteHostHandle> {
  const { endpoint } = opts;
  let cache = new Map<string, ManagedProcess>();

  const refresh = async (): Promise<void> => {
    const res = await requestOne({ type: 'list' }, endpoint);
    if (res.type === 'list') cache = new Map(res.processes.map(p => [p.name, p]));
  };
  await refresh();

  // Containers and PM2 apps report their own CPU / memory inside the list, so
  // a lifecycle-only refresh would leave those numbers frozen.
  const listPoller = createPoller({
    intervalMs: opts.refreshMs ?? 5_000,
    initialDelayMs: opts.refreshMs ?? 5_000,
    task: async () => { try { await refresh(); } catch { /* keep the stale cache */ } },
  });
  listPoller.start();

  // Log history first, so the logs panel has context on mount.
  const logManager = createLogManager(opts.scrollback);
  for (const msg of await requestAll({ type: 'logs', name: 'all', lines: opts.scrollback, follow: false }, endpoint)) {
    if (msg.type === 'log') bus.emit('log:line', msg.line);
  }

  const forward = (request: 'restart' | 'stop' | 'reload' | 'remove', id: string): void => {
    void (async () => {
      try {
        const res = await requestOne({ type: request, name: id }, endpoint);
        if (request === 'remove' && res.type === 'ok') bus.emit('ui:notice', { text: res.message, tone: 'success' });
      } catch (err) {
        if (request === 'remove') bus.emit('ui:notice', { text: err instanceof Error ? err.message : String(err), tone: 'error' });
        bus.emit('app:error', { source: 'remote-host', error: err instanceof Error ? err : new Error(String(err)) });
      }
    })();
  };

  const unsubRestart = bus.on('managed:restart:requested', ({ id }) => forward('restart', id));
  const unsubStop    = bus.on('managed:stop:requested',    ({ id }) => forward('stop', id));
  const unsubReload  = bus.on('managed:reload:requested',  ({ id }) => forward('reload', id));
  const unsubRemove  = bus.on('managed:remove:requested',  ({ id }) => forward('remove', id));

  const onEvent = async (event: ForwardedEvent): Promise<void> => {
    switch (event.name) {
      case 'log:line':
        bus.emit('log:line', event.payload);
        return;
      case 'metrics:runtime:updated':
        updateRuntimeMetrics(event.payload);
        bus.emit('metrics:runtime:updated', event.payload);
        return;
      case 'monitor:event':
        bus.emit('monitor:event', event.payload);
        return;
      default:
        // Refresh first so listeners reading launcher.getAll() see the new state.
        try { await refresh(); } catch { /* keep stale cache */ }
        bus.emit(event.name, event.payload as never);
    }
  };

  let closing = false;
  let chain = Promise.resolve();
  const { connected, stream } = openIpcStream({ type: 'subscribe' }, (msg) => {
    if (msg.type !== 'event') return;
    // Keep event order even though some handlers are async.
    chain = chain.then(() => onEvent(msg.event));
  }, endpoint);
  await connected;
  const subscription: IpcStream = stream;
  void (async () => {
    await subscription.done;
    if (!closing) {
      bus.emit('app:error', { source: 'remote-host', error: new Error('Lost connection to the MetWatch daemon.') });
    }
  })();

  const launcher: LauncherHandle = {
    startAll: () => undefined,
    restart:  (id) => forward('restart', id),
    stop:     (id) => forward('stop', id),
    remove:   (id) => { forward('remove', id); return cache.has(id); },
    // The daemon keeps running its processes when the TUI quits.
    stopAll:  () => { listPoller.stop(); unsubRestart(); unsubStop(); unsubReload(); unsubRemove(); },
    getAll:   () => [...cache.values()].map(p => ({ ...p })),
    get:      (id) => { const p = cache.get(id); return p ? { ...p } : undefined; },
    start:    () => ({ ok: false, error: 'Use `mw start --detach` to add processes to the daemon.' }),
  };

  return {
    launcher,
    logManager,
    close(): void {
      closing = true;
      listPoller.stop();
      subscription.close();
      logManager.destroy();
      unsubRestart();
      unsubStop();
      unsubReload();
      unsubRemove();
    },
  };
}
