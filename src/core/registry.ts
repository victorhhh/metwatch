// ---------------------------------------------------------------------------
// Managed registry — one view over every source of managed processes:
//   - MetWatch's own launcher (plain names)
//   - PM2 apps (`pm2:<app>`), when a PM2 daemon is reachable
//
// It implements LauncherHandle so the TUI, IPC server and CLI keep a single
// code path. Routing rules:
//   - names starting with `pm2:` go to PM2; everything else to the launcher
//   - start() only creates MetWatch processes (PM2 apps are created with PM2)
//   - startAll()/stopAll() only touch MetWatch processes — quitting MetWatch
//     must never stop someone's PM2 apps
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import type { LauncherHandle } from './launcher.ts';
import type { Pm2SourceHandle } from '../integrations/pm2/source.ts';
import { isPm2Name, type ManagedProcess } from '../types/managed-process.types.ts';

export interface RegistryHandle extends LauncherHandle {
  /** Zero-downtime reload for PM2 cluster apps; restart for everything else. */
  reload: (id: string) => void;
  /** Awaitable lifecycle actions with a human-readable result (IPC, CLI, MCP). */
  act: (kind: 'stop' | 'restart' | 'reload', id: string) => Promise<string>;
  pm2: Pm2SourceHandle | null;
}

export function createRegistry(launcher: LauncherHandle, pm2: Pm2SourceHandle | null): RegistryHandle {
  const report = (err: unknown): void => {
    bus.emit('app:error', { source: 'pm2', error: err instanceof Error ? err : new Error(String(err)) });
  };

  async function act(kind: 'stop' | 'restart' | 'reload', id: string): Promise<string> {
    if (isPm2Name(id)) {
      if (!pm2) throw new Error('The PM2 integration is disabled.');
      if (kind === 'stop') return pm2.stopApp(id);
      if (kind === 'restart') return pm2.restart(id);
      return pm2.reload(id);
    }
    if (!launcher.get(id)) throw new Error(`No managed process named "${id}".`);
    if (kind === 'stop') launcher.stop(id);
    else launcher.restart(id);
    return `${kind === 'stop' ? 'Stopping' : 'Restarting'} "${id}".`;
  }

  // Launcher already listens for its own names; PM2 names are handled here.
  const unsubs = [
    bus.on('managed:restart:requested', ({ id }) => { if (isPm2Name(id)) act('restart', id).catch(report); }),
    bus.on('managed:stop:requested',    ({ id }) => { if (isPm2Name(id)) act('stop', id).catch(report); }),
    bus.on('managed:reload:requested',  ({ id }) => { act('reload', id).catch(report); }),
  ];

  const getAll = (): ManagedProcess[] => [...launcher.getAll(), ...(pm2?.getAll() ?? [])];

  return {
    pm2,
    act,
    startAll: () => launcher.startAll(),
    stopAll: () => {
      for (const u of unsubs) u();
      launcher.stopAll();
    },
    getAll,
    get: (id) => (isPm2Name(id) ? pm2?.get(id) : launcher.get(id)),
    start: (def) => (isPm2Name(def.name)
      ? { ok: false, error: 'Names starting with "pm2:" are reserved for PM2 apps; create those with `pm2 start`.' }
      : launcher.start(def)),
    restart: (id) => { act('restart', id).catch(report); },
    stop: (id) => { act('stop', id).catch(report); },
    reload: (id) => { act('reload', id).catch(report); },
  };
}
