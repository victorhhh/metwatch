// ---------------------------------------------------------------------------
// PM2 source — PM2 apps as MetWatch managed processes (`pm2:<app>`).
//
// Automatic: if no PM2 daemon is reachable it retries quietly every
// retryMs, so starting PM2 later just works.
//
// Keeping PM2 cheap to watch:
//   - live state and logs come from PM2's event bus (pub.sock)
//   - the full process list (getMonitorData, ~400ms of PM2 work on Windows)
//     is fetched on connect, after lifecycle events (coalesced) and every
//     pollMs for metrics
//   - actions go through RPC per instance, sequentially, so a cluster reload
//     rolls one instance at a time like `pm2 reload`
//
// Lifecycle events and log lines are emitted on the MetWatch bus with the
// `pm2:` id, so logs buffers, the TUI, IPC subscribers and alerts treat PM2
// apps exactly like MetWatch's own processes.
// ---------------------------------------------------------------------------

import { open, stat } from 'fs/promises';
import { bus } from '../../core/event-bus.ts';
import { createPoller, type PollerHandle } from '../../core/poller.ts';
import type { LogLine } from '../../core/log-manager.ts';
import type { ManagedSourceHandle } from '../../core/managed-source.ts';
import { PM2_PREFIX, type ManagedProcess } from '../../types/managed-process.types.ts';
import { connectPm2Bus, connectPm2Rpc, pm2Endpoints, type Pm2Bus, type Pm2Rpc } from './client.ts';
import os from 'os';
import { parseInstance, parseLogTail, toManagedProcesses, type Pm2Instance } from './model.ts';

const TAIL_BYTES = 256 * 1024;

export interface Pm2SourceOptions {
  /** Periodic full refresh for metrics. */
  pollMs: number;
  /** Retry interval while no PM2 daemon is reachable. */
  retryMs?: number;
  /** Emit the tail of each app's log files on the bus when it is first seen. */
  emitHistoryLines?: number;
  endpoints?: { rpc: string; pub: string };
}

export interface Pm2SourceHandle extends ManagedSourceHandle {
  start:     () => Promise<void>;
  stop:      () => void;
  connected: () => boolean;
  version:   () => string | null;
  getAll:    () => ManagedProcess[];
  get:       (id: string) => ManagedProcess | undefined;
  /** Log file tail for `pm2:<app>` or `pm2:all`, oldest first. */
  history:   (id: string, lines: number) => Promise<LogLine[]>;
  restart:   (id: string) => Promise<string>;
  stopApp:   (id: string) => Promise<string>;
  reload:    (id: string) => Promise<string>;
  refresh:   () => Promise<void>;
}

async function readTail(path: string, maxLines: number): Promise<Array<{ line: string; timestamp: number }>> {
  let handle;
  try {
    const info = await stat(path);
    const start = Math.max(0, info.size - TAIL_BYTES);
    handle = await open(path, 'r');
    const buf = Buffer.alloc(info.size - start);
    await handle.read(buf, 0, buf.length, start);
    return parseLogTail(buf.toString('utf8'), info.mtimeMs, start > 0).slice(-maxLines);
  } catch {
    return [];
  } finally {
    await handle?.close();
  }
}

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | null => (typeof v === 'object' && v !== null ? (v as Rec) : null);

/** How long to wait for PM2's second exit event after a "stopping" one. */
const STOPPING_SETTLE_MS = 3_000;

export function createPm2Source(opts: Pm2SourceOptions): Pm2SourceHandle {
  const endpoints = opts.endpoints ?? pm2Endpoints();
  const retryMs = opts.retryMs ?? 15_000;

  let rpc: Pm2Rpc | null = null;
  let events: Pm2Bus | null = null;
  let version: string | null = null;
  let instances: Pm2Instance[] = [];
  let apps = new Map<string, ManagedProcess>();
  const seen = new Set<string>();
  let running = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let poller: PollerHandle | null = null;
  // Instances PM2 is stopping on request (stop / restart / reload), by "<id>#<pm_id>".
  const stopping = new Map<string, ReturnType<typeof setTimeout>>();

  // ── Refresh (coalesced) ───────────────────────────────────────────────────
  let inFlight: Promise<void> | null = null;
  let dirty = false;

  async function doRefresh(): Promise<void> {
    if (!rpc) return;
    const list = await rpc.getMonitorData();
    instances = list.map(parseInstance).filter((i): i is Pm2Instance => i !== null);
    apps = new Map(toManagedProcesses(instances, os.cpus().length).map(p => [p.name, p]));

    if (opts.emitHistoryLines) {
      for (const name of apps.keys()) {
        if (seen.has(name)) continue;
        seen.add(name);
        for (const line of await history(name, opts.emitHistoryLines)) bus.emit('log:line', line);
      }
    }
  }

  function refresh(): Promise<void> {
    if (inFlight) {
      dirty = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        do {
          dirty = false;
          await doRefresh();
        } while (dirty);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  // ── Bus events → MetWatch events ──────────────────────────────────────────
  async function onPm2Event(topic: string, payload: unknown): Promise<void> {
    const data = asRec(payload);
    const proc = asRec(data?.['process']);
    const appName = typeof proc?.['name'] === 'string' ? proc['name'] : null;
    if (!appName) return;
    const id = `${PM2_PREFIX}${appName}`;

    if (topic === 'log:out' || topic === 'log:err') {
      const text = typeof data?.['data'] === 'string' ? data['data'] : '';
      const at = typeof data?.['at'] === 'number' ? data['at'] : Date.now();
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) bus.emit('log:line', { id, stream: topic === 'log:err' ? 'stderr' : 'stdout', line, timestamp: at });
      }
      return;
    }
    if (topic !== 'process:event') return;

    const event = typeof data?.['event'] === 'string' ? data['event'] : '';
    const exitCode = typeof proc?.['exit_code'] === 'number' ? proc['exit_code'] : null;

    // A requested stop or restart sends 'exit' twice: first with status
    // "stopping", then "stopped". On Windows both carry exit code 1, like a
    // crash, so only an exit without a preceding "stopping" is a crash.
    let requested = false;
    if (event === 'exit') {
      const key = `${id}#${typeof proc?.['pm_id'] === 'number' ? proc['pm_id'] : ''}`;
      if (proc?.['status'] === 'stopping') {
        clearTimeout(stopping.get(key));
        // If the second exit never comes, settle it as a requested exit.
        stopping.set(key, setTimeout(() => { stopping.delete(key); void onRequestedExit(id); }, STOPPING_SETTLE_MS));
        return;
      }
      const timer = stopping.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        stopping.delete(key);
        requested = true;
      }
    }

    const before = apps.get(id);
    try {
      await refresh();
    } catch {
      return;
    }
    const after = apps.get(id);

    switch (event) {
      case 'online':
        if (after?.pid) {
          if (before && before.restarts < after.restarts) bus.emit('managed:restarted', { id, pid: after.pid, restarts: after.restarts });
          else bus.emit('managed:started', { id, pid: after.pid });
        }
        return;
      case 'exit':
        // A non-zero exit is a crash; signals, code 0 and requested exits are stops/restarts.
        if (!requested && exitCode !== null && exitCode !== 0) {
          bus.emit('managed:crashed', { id, exitCode, restarts: after?.restarts ?? before?.restarts ?? 0 });
        } else if (!after || after.status === 'stopped') {
          bus.emit('managed:stopped', { id });
        }
        return;
      case 'restart overlimit':
      case 'errored':
        bus.emit('managed:crashed', { id, exitCode, restarts: after?.restarts ?? 0 });
        return;
      case 'stop':
      case 'delete':
        bus.emit('managed:stopped', { id });
        return;
    }
  }

  function clearStopping(): void {
    for (const timer of stopping.values()) clearTimeout(timer);
    stopping.clear();
  }

  async function onRequestedExit(id: string): Promise<void> {
    try {
      await refresh();
    } catch {
      return;
    }
    const app = apps.get(id);
    if (!app || app.status === 'stopped') bus.emit('managed:stopped', { id });
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────
  function disconnect(): void {
    const gone = [...apps.keys()];
    rpc?.close();
    events?.close();
    rpc = null;
    events = null;
    poller?.stop();
    poller = null;
    apps = new Map();
    instances = [];
    clearStopping();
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
    if (!running || rpc) return;
    try {
      const r = await connectPm2Rpc(endpoints.rpc);
      if (!running) { r.close(); return; }
      rpc = r;
      r.onClose(() => { if (rpc === r) disconnect(); });
      try {
        version = await r.getVersion();
      } catch {
        version = null;
      }
      try {
        const b = await connectPm2Bus((topic, payload) => { void onPm2Event(topic, payload); }, endpoints.pub);
        events = b;
        b.onClose(() => { if (events === b && rpc) disconnect(); });
      } catch {
        // Without the bus we still get state by polling.
      }
      await refresh();
      for (const app of apps.values()) {
        if (app.pid) bus.emit('managed:started', { id: app.name, pid: app.pid });
      }
      poller = createPoller({ intervalMs: opts.pollMs, initialDelayMs: opts.pollMs, task: refresh });
      poller.start();
    } catch {
      rpc = null;
      scheduleRetry();
    }
  }

  // ── Queries & actions ─────────────────────────────────────────────────────
  async function history(id: string, lines: number): Promise<LogLine[]> {
    const targets = id === `${PM2_PREFIX}all` ? instances : instances.filter(i => `${PM2_PREFIX}${i.name}` === id);
    const files = new Map<string, { id: string; stream: 'stdout' | 'stderr' }>();
    for (const i of targets) {
      if (i.outLog && i.outLog !== '/dev/null' && i.outLog !== 'NULL') files.set(i.outLog, { id: `${PM2_PREFIX}${i.name}`, stream: 'stdout' });
      if (i.errLog && i.errLog !== '/dev/null' && i.errLog !== 'NULL') files.set(i.errLog, { id: `${PM2_PREFIX}${i.name}`, stream: 'stderr' });
    }
    const all: LogLine[] = [];
    for (const [path, meta] of files) {
      for (const l of await readTail(path, lines)) all.push({ ...meta, line: l.line, timestamp: l.timestamp });
    }
    // Stable sort keeps file order for lines sharing the fallback timestamp.
    return all.sort((a, b) => a.timestamp - b.timestamp).slice(-lines);
  }

  function requireApp(id: string): ManagedProcess {
    const app = apps.get(id);
    if (!rpc) throw new Error('PM2 is not running (no daemon reachable).');
    if (!app) throw new Error(`No PM2 app named "${id.slice(PM2_PREFIX.length)}".`);
    return app;
  }

  async function perInstance(id: string, fn: (pmId: number) => Promise<unknown>): Promise<ManagedProcess> {
    const app = requireApp(id);
    for (const pmId of app.pmIds ?? []) await fn(pmId);
    // Reflect the new state in replies (registry.get) before returning.
    await refresh().catch(() => undefined);
    return apps.get(id) ?? app;
  }

  return {
    prefix: PM2_PREFIX,
    label: 'PM2',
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
      clearStopping();
      rpc?.close();
      events?.close();
      rpc = null;
      events = null;
    },
    connected: () => rpc !== null,
    version: () => version,
    getAll: () => [...apps.values()].map(p => ({ ...p })),
    get: (id) => { const p = apps.get(id); return p ? { ...p } : undefined; },
    history,
    refresh,
    async restart(id) {
      const app = await perInstance(id, pmId => rpc!.restartProcessId(pmId));
      return `Restarting "${id}" (${app.instances ?? 1} instance(s)).`;
    },
    async stopApp(id) {
      const app = await perInstance(id, pmId => rpc!.stopProcessId(pmId));
      return `Stopping "${id}" (${app.instances ?? 1} instance(s)).`;
    },
    async reload(id) {
      const app = requireApp(id);
      await perInstance(id, pmId => (app.execMode === 'cluster' ? rpc!.reloadProcessId(pmId) : rpc!.restartProcessId(pmId)));
      return app.execMode === 'cluster'
        ? `Reloading "${id}" one instance at a time.`
        : `"${id}" runs in fork mode; restarted instead of reloaded.`;
    },
  };
}
