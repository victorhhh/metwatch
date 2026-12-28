// ---------------------------------------------------------------------------
// Managed registry — one view over every source of managed processes:
//   - MetWatch's own launcher (plain names)
//   - PM2 apps (`pm2:<app>`), when a PM2 daemon is reachable
//   - Docker containers (`docker:<name>`), when the engine is reachable
//
// It implements LauncherHandle so the TUI, IPC server and CLI keep a single
// code path. Routing rules:
//   - a name carrying a source prefix goes to that source; everything else to
//     the launcher
//   - start() only creates MetWatch processes (PM2 apps and containers are
//     created with their own tools)
//   - startAll()/stopAll() only touch MetWatch processes — quitting MetWatch
//     must never stop someone's PM2 apps or containers
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import type { LauncherHandle } from './launcher.ts';
import type { ManagedSourceHandle } from './managed-source.ts';
import { DOCKER_PREFIX, PM2_PREFIX, baseName, externalPrefix, type ManagedProcess } from '../types/managed-process.types.ts';

export interface RegistryHandle extends LauncherHandle {
  /** Zero-downtime reload for PM2 cluster apps; restart for everything else. */
  reload: (id: string) => void;
  /** Awaitable lifecycle actions with a human-readable result (IPC, CLI, MCP). */
  act: (kind: 'stop' | 'restart' | 'reload' | 'remove', id: string) => Promise<string>;
  /** External sources, in routing order. */
  sources: ManagedSourceHandle[];
  /** The source owning a name, or null for MetWatch's own processes. */
  sourceFor: (id: string) => ManagedSourceHandle | null;
  pm2: ManagedSourceHandle | null;
  docker: ManagedSourceHandle | null;
}

export function createRegistry(launcher: LauncherHandle, sources: Array<ManagedSourceHandle | null>): RegistryHandle {
  const list = sources.filter((s): s is ManagedSourceHandle => s !== null);
  const byPrefix = new Map(list.map(s => [s.prefix, s]));
  const find = (prefix: string): ManagedSourceHandle | null => byPrefix.get(prefix) ?? null;

  const report = (err: unknown): void => {
    bus.emit('app:error', { source: 'pm2', error: err instanceof Error ? err : new Error(String(err)) });
  };

  const sourceFor = (id: string): ManagedSourceHandle | null => {
    const prefix = externalPrefix(id);
    return prefix ? find(prefix) : null;
  };

  async function act(kind: 'stop' | 'restart' | 'reload' | 'remove', id: string): Promise<string> {
    const prefix = externalPrefix(id);
    if (prefix) {
      const source = find(prefix);
      if (!source) throw new Error(`The "${prefix.slice(0, -1)}" integration is disabled.`);
      if (kind === 'remove') {
        // MetWatch never deletes what another tool created.
        const own = prefix === PM2_PREFIX ? `pm2 delete ${baseName(id)}` : `docker rm ${baseName(id)}`;
        throw new Error(`"${id}" belongs to ${source.label}, so MetWatch doesn't remove it. Use \`${own}\`.`);
      }
      if (kind === 'stop') return source.stopApp(id);
      if (kind === 'restart') return source.restart(id);
      return source.reload(id);
    }
    const current = launcher.get(id);
    if (!current) throw new Error(`No managed process named "${id}".`);
    if (kind === 'remove') {
      launcher.remove(id);
      return `Removed "${id}".`;
    }
    if (kind === 'stop') launcher.stop(id);
    else launcher.restart(id);
    return `${kind === 'stop' ? 'Stopping' : current.status === 'stopped' ? 'Starting' : 'Restarting'} "${id}".`;
  }

  // Launcher already listens for its own names; external names are handled here.
  const unsubs = [
    bus.on('managed:restart:requested', ({ id }) => { if (externalPrefix(id)) act('restart', id).catch(report); }),
    bus.on('managed:stop:requested',    ({ id }) => { if (externalPrefix(id)) act('stop', id).catch(report); }),
    bus.on('managed:reload:requested',  ({ id }) => { act('reload', id).catch(report); }),
  ];

  const getAll = (): ManagedProcess[] => [...launcher.getAll(), ...list.flatMap(s => s.getAll())];

  return {
    sources: list,
    sourceFor,
    pm2: find(PM2_PREFIX),
    docker: find(DOCKER_PREFIX),
    act,
    startAll: () => launcher.startAll(),
    stopAll: () => {
      for (const u of unsubs) u();
      launcher.stopAll();
    },
    getAll,
    get: (id) => (sourceFor(id)?.get(id) ?? (externalPrefix(id) ? undefined : launcher.get(id))),
    start: (def) => {
      const prefix = externalPrefix(def.name);
      if (prefix === PM2_PREFIX) return { ok: false, error: 'Names starting with "pm2:" are reserved for PM2 apps; create those with `pm2 start`.' };
      if (prefix === DOCKER_PREFIX) return { ok: false, error: 'Names starting with "docker:" are reserved for containers; create those with `docker run`.' };
      return launcher.start(def);
    },
    restart: (id) => { act('restart', id).catch(report); },
    stop: (id) => { act('stop', id).catch(report); },
    remove: (id) => (externalPrefix(id) ? false : launcher.remove(id)),
    reload: (id) => { act('reload', id).catch(report); },
  };
}
