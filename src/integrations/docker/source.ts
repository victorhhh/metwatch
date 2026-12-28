// ---------------------------------------------------------------------------
// Docker source — containers as MetWatch managed processes (`docker:<name>`).
//
// Automatic like the PM2 source: if no engine answers it retries quietly, so
// starting Docker later just works.
//
// Keeping it cheap:
//   - one container list per poll; an inspect only when a container is new or
//     changed state (it is the expensive call and holds the environment)
//   - stats are fetched for running containers, a few at a time, and CPU comes
//     from the delta between polls (a one-shot /stats read has no usable delta)
//   - logs are followed per running container from the moment it is seen
//
// MetWatch never creates or removes containers; `docker:all` and the managed
// panel only stop/restart what the user already runs.
// ---------------------------------------------------------------------------

import { bus } from '../../core/event-bus.ts';
import { createPoller, type PollerHandle } from '../../core/poller.ts';
import type { LogLine } from '../../core/log-manager.ts';
import type { ManagedSourceHandle } from '../../core/managed-source.ts';
import { DOCKER_PREFIX, type ManagedProcess } from '../../types/managed-process.types.ts';
import { createDockerClient, type DockerClient } from './client.ts';
import type { DockerStream } from './http.ts';
import {
  parseContainer, parseCounters, parseDetails, parseLogText, toManagedProcess, usageBetween,
  type DockerContainer, type DockerDetails, type DockerUsage,
} from './model.ts';

export interface DockerSourceOptions {
  /** Refresh interval for the container list and stats. */
  pollMs: number;
  /** Retry interval while no engine is reachable. Default 15s. */
  retryMs?: number;
  /** Collect per-container CPU/memory. Default: true. */
  stats?: boolean;
  /** Skip stats when more than this many containers run (they cost one call each). Default 40. */
  maxStats?: number;
  /** Emit the tail of each container's logs on the bus when it is first seen. */
  emitHistoryLines?: number;
  /** Follow container logs live. Default: true. */
  followLogs?: boolean;
  socketPath?: string;
  /** Injected client (tests). */
  client?: DockerClient;
}

export type DockerSourceHandle = ManagedSourceHandle;

/** Parallel calls to the engine; enough to be quick, few enough to stay polite. */
const STATS_CONCURRENCY = 4;

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  });
  await Promise.all(workers);
  return out;
}

interface Entry {
  container: DockerContainer;
  details:   DockerDetails | null;
  process:   ManagedProcess;
}

/** A live `/stats` stream: the engine pushes one sample per second. */
interface StatsFeed {
  stream: DockerStream;
  usage:  DockerUsage | null;
}

export function createDockerSource(opts: DockerSourceOptions): DockerSourceHandle {
  const client = opts.client ?? createDockerClient(opts.socketPath);
  const retryMs = opts.retryMs ?? 15_000;
  const wantStats = opts.stats !== false;
  const maxStats = opts.maxStats ?? 40;
  const wantLogs = opts.followLogs !== false;

  let running = false;
  let connected = false;
  let version: string | null = null;
  let entries = new Map<string, Entry>();          // by managed name (docker:<name>)
  const follows = new Map<string, { stream: DockerStream; startedAt: number | null }>(); // by container id
  const stats = new Map<string, StatsFeed>();      // by container id
  const seen = new Set<string>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let poller: PollerHandle | null = null;

  const nameOf = (c: DockerContainer): string => `${DOCKER_PREFIX}${c.name}`;

  // ── Logs ──────────────────────────────────────────────────────────────────
  function follow(entry: Entry): void {
    if (!wantLogs || !running) return;
    const { container } = entry;
    const current = follows.get(container.id);
    const startedAt = entry.details?.startedAt ?? null;
    // A restart makes the old follow stream stale: reopen from the new start.
    if (current) {
      if (current.startedAt === startedAt) return;
      current.stream.close();
      follows.delete(container.id);
    }
    const id = nameOf(container);
    // From now on, never from the container's start: a container running for
    // days would replay tens of thousands of lines into the buffer. The tail
    // comes from history() / emitHistoryLines instead.
    const since = Math.floor(Date.now() / 1000);
    const stream = client.followLogs(container.id, since, ({ stream: which, text }) => {
      for (const { line, timestamp } of parseLogText(text, Date.now())) {
        bus.emit('log:line', { id, stream: which, line, timestamp });
      }
    });
    follows.set(container.id, { stream, startedAt });
  }

  function unfollow(containerId: string): void {
    follows.get(containerId)?.stream.close();
    follows.delete(containerId);
  }

  // ── Stats ─────────────────────────────────────────────────────────────────
  /**
   * Keep a `/stats` stream open per running container, like `docker stats`.
   * A one-shot read costs ~0.5s per container and carries no CPU delta, which
   * would make every poll take seconds on a busy engine.
   */
  function watchStats(containerId: string): void {
    if (!wantStats || stats.has(containerId) || !running) return;
    const feed: StatsFeed = {
      usage: null,
      stream: client.followStats(containerId, (sample) => {
        // In a stream the engine's own precpu_stats is the previous second.
        feed.usage = usageBetween(null, parseCounters(sample));
      }),
    };
    stats.set(containerId, feed);
  }

  function unwatchStats(containerId: string): void {
    stats.get(containerId)?.stream.close();
    stats.delete(containerId);
  }

  async function history(id: string, lines: number): Promise<LogLine[]> {
    const targets = id === `${DOCKER_PREFIX}all`
      ? [...entries.values()]
      : [...entries.values()].filter(e => nameOf(e.container) === id);
    const out: LogLine[] = [];
    for (const entry of targets) {
      const name = nameOf(entry.container);
      try {
        for (const frame of await client.logs(entry.container.id, lines)) {
          for (const { line, timestamp } of parseLogText(frame.text, entry.container.created ?? Date.now())) {
            out.push({ id: name, stream: frame.stream, line, timestamp });
          }
        }
      } catch {
        // A container can disappear between the list and the log read.
      }
    }
    return out.sort((a, b) => a.timestamp - b.timestamp).slice(-lines);
  }

  // ── Refresh ───────────────────────────────────────────────────────────────
  let inFlight: Promise<void> | null = null;

  async function doRefresh(): Promise<void> {
    const raw = await client.list(true);
    const containers = raw.map(parseContainer).filter((c): c is DockerContainer => c !== null);
    const previous = entries;
    const next = new Map<string, Entry>();

    // Inspect only what is new or changed: it is the slow call.
    const inspectTargets = containers.filter(c => {
      const old = previous.get(`${DOCKER_PREFIX}${c.name}`);
      return !old || old.container.id !== c.id || old.container.state !== c.state || old.details === null;
    });
    const details = new Map<string, DockerDetails | null>();
    await mapLimited(inspectTargets, STATS_CONCURRENCY, async (c) => {
      try {
        details.set(c.id, parseDetails(await client.inspect(c.id)));
      } catch {
        details.set(c.id, null);
      }
    });

    const live = containers.filter(c => c.state === 'running');
    // Above the cap the stats streams would cost more than they are worth.
    const withStats = live.length <= maxStats;

    for (const container of containers) {
      const name = `${DOCKER_PREFIX}${container.name}`;
      const old = previous.get(name);
      const detail = details.has(container.id) ? details.get(container.id)! : old?.details ?? null;
      if (container.state === 'running' && withStats) watchStats(container.id);
      else unwatchStats(container.id);
      next.set(name, {
        container,
        details: detail,
        process: toManagedProcess(container, detail, stats.get(container.id)?.usage ?? null),
      });
    }

    entries = next;
    emitTransitions(previous, next);

    if (opts.emitHistoryLines) {
      for (const [name, entry] of next) {
        if (seen.has(name)) continue;
        seen.add(name);
        for (const line of await history(name, opts.emitHistoryLines)) bus.emit('log:line', line);
      }
    }

    for (const entry of next.values()) {
      if (entry.container.state === 'running') follow(entry);
      else unfollow(entry.container.id);
    }
    const ids = new Set([...next.values()].map(e => e.container.id));
    for (const id of [...follows.keys()]) if (!ids.has(id)) unfollow(id);
    for (const id of [...stats.keys()]) if (!ids.has(id)) unwatchStats(id);
  }

  /** Lifecycle events, derived by comparing two polls. */
  function emitTransitions(before: Map<string, Entry>, after: Map<string, Entry>): void {
    for (const [name, entry] of after) {
      const old = before.get(name);
      const now = entry.process;
      const was = old?.process;
      if (!was) {
        if (now.status === 'running' && now.pid !== null) bus.emit('managed:started', { id: name, pid: now.pid });
        continue;
      }
      if (now.status === 'running' && (was.status !== 'running' || old.container.id !== entry.container.id)) {
        if (now.restarts > was.restarts || was.status === 'restarting') {
          bus.emit('managed:restarted', { id: name, pid: now.pid ?? 0, restarts: now.restarts });
        } else {
          bus.emit('managed:started', { id: name, pid: now.pid ?? 0 });
        }
      } else if (was.status === 'running' && now.status !== 'running') {
        if (now.status === 'crashed') bus.emit('managed:crashed', { id: name, exitCode: now.exitCode, restarts: now.restarts });
        else if (now.status === 'stopped') bus.emit('managed:stopped', { id: name });
      } else if (was.status === 'running' && now.restarts > was.restarts) {
        bus.emit('managed:restarted', { id: name, pid: now.pid ?? 0, restarts: now.restarts });
      }
    }
    for (const [name, entry] of before) {
      // A removed container is gone, not crashed.
      if (!after.has(name) && entry.process.status === 'running') bus.emit('managed:stopped', { id: name });
    }
  }

  function refresh(): Promise<void> {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        await doRefresh();
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────
  function disconnect(): void {
    const gone = [...entries.values()].filter(e => e.process.status === 'running').map(e => e.process.name);
    connected = false;
    poller?.stop();
    poller = null;
    for (const id of [...follows.keys()]) unfollow(id);
    for (const id of [...stats.keys()]) unwatchStats(id);
    entries = new Map();
    for (const id of gone) bus.emit('managed:stopped', { id });
    scheduleRetry();
  }

  function scheduleRetry(): void {
    if (!running || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void tryConnect();
    }, retryMs);
    retryTimer.unref?.();
  }

  async function tryConnect(): Promise<void> {
    if (!running || connected) return;
    try {
      if (!(await client.ping())) throw new Error('no engine');
      connected = true;
      version = await client.version().catch(() => null);
      await refresh();
      poller = createPoller({
        intervalMs: opts.pollMs,
        initialDelayMs: opts.pollMs,
        task: async () => {
          try {
            await refresh();
          } catch {
            // The engine went away (Docker Desktop stopped): drop everything and retry.
            if (connected) disconnect();
          }
        },
      });
      poller.start();
    } catch {
      connected = false;
      scheduleRetry();
    }
  }

  // ── Actions ───────────────────────────────────────────────────────────────
  function requireEntry(id: string): Entry {
    if (!connected) throw new Error('Docker is not running (no engine reachable).');
    const entry = entries.get(id);
    if (!entry) throw new Error(`No container named "${id.slice(DOCKER_PREFIX.length)}".`);
    return entry;
  }

  async function act(id: string, kind: 'stop' | 'restart'): Promise<string> {
    const entry = requireEntry(id);
    if (kind === 'stop') await client.stop(entry.container.id);
    else await client.restart(entry.container.id);
    await refresh().catch(() => undefined);
    return `${kind === 'stop' ? 'Stopping' : 'Restarting'} container "${entry.container.name}".`;
  }

  return {
    prefix: DOCKER_PREFIX,
    label: 'Docker',
    async start() {
      if (running) return;
      running = true;
      await tryConnect();
    },
    stop() {
      running = false;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      poller?.stop();
      poller = null;
      for (const id of [...follows.keys()]) unfollow(id);
      for (const id of [...stats.keys()]) unwatchStats(id);
      connected = false;
    },
    connected: () => connected,
    version: () => version,
    getAll: () => [...entries.values()].map(e => ({ ...e.process })),
    get: (id) => { const e = entries.get(id); return e ? { ...e.process } : undefined; },
    history,
    refresh,
    restart: (id) => act(id, 'restart'),
    stopApp: (id) => act(id, 'stop'),
    async reload(id) {
      const entry = requireEntry(id);
      await act(id, 'restart');
      return `Containers have no zero-downtime reload; restarted "${entry.container.name}".`;
    },
  };
}
