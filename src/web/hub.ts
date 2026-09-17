// ---------------------------------------------------------------------------
// Web hub — the dashboard's data source.
//
// Same shape as the TUI attached to a daemon:
//   - managed processes, logs, lifecycle events, alerts → IPC to the running
//     MetWatch instance (connectRemoteHost), re-emitted on the local bus
//   - system metrics and the OS process list → polled in this process, and
//     only while at least one browser is connected
//
// Everything is pushed to browsers as ServerMessages; the server decides the
// transport. If the instance goes away the hub reports it and reconnects when
// it comes back.
// ---------------------------------------------------------------------------

import os from 'os';
import { bus } from '../core/event-bus.ts';
import { createMetricsManager } from '../core/metrics-manager.ts';
import { createProcessManager } from '../core/process-manager.ts';
import { connectRemoteHost, type RemoteHostHandle } from '../core/remote-host.ts';
import { getInstanceInfo, requestAll, requestOne } from '../core/ipc-client.ts';
import {
  getAllRuntimeMetrics, getCpuMetrics, getDiskMetrics, getMemoryMetrics, getNetworkMetrics, getProcesses,
} from '../core/state-manager.ts';
import type { InstanceInfo } from '../core/ipc.ts';
import type { ResolvedConfig } from '../types/config.types.ts';
import type {
  ActionResult, HistoryPoint, HostSummary, LogLine, MonitorEvent, ProcessAction, ServerMessage, SystemSample, SystemState, WebProcess,
} from './protocol.ts';

const SYSTEM_HISTORY = 900;       // ~30 min at 2s
const LOG_FLUSH_MS = 250;
const RECONNECT_MS = 3_000;
const INITIAL_LOGS = 1_000;
const INITIAL_EVENTS = 200;

export interface HubHandle {
  /** Called when a browser connects: full state to render immediately. */
  init: () => Promise<ServerMessage>;
  clientConnected: () => void;
  clientDisconnected: () => void;
  history: (name: string, minutes: number) => Promise<HistoryPoint[]>;
  events: (opts: { limit: number; process?: string }) => Promise<MonitorEvent[]>;
  logs: (opts: { name: string; lines: number; grep?: string }) => Promise<LogLine[]>;
  act: (action: ProcessAction, name: string) => Promise<ActionResult>;
  stop: () => void;
}

export async function createHub(opts: {
  config: ResolvedConfig;
  version: string;
  broadcast: (msg: ServerMessage) => void;
}): Promise<HubHandle> {
  const { config, broadcast } = opts;
  let clients = 0;
  let remote: RemoteHostHandle | null = null;
  let instance: InstanceInfo | null = null;
  let reconnectTimer: ReturnType<typeof setInterval> | null = null;
  const systemHistory: SystemSample[] = [];

  // ── Instance connection ───────────────────────────────────────────────────
  async function connect(): Promise<boolean> {
    instance = await getInstanceInfo();
    if (!instance) return false;
    try {
      remote = await connectRemoteHost({ scrollback: config.logScrollback });
      return true;
    } catch {
      remote = null;
      return false;
    }
  }

  function startReconnecting(): void {
    if (reconnectTimer) return;
    reconnectTimer = setInterval(() => {
      void (async () => {
        if (remote) return;
        if (await connect()) {
          if (reconnectTimer) clearInterval(reconnectTimer);
          reconnectTimer = null;
          broadcast({ type: 'connection', status: 'connected' });
          broadcast(await init());
        }
      })();
    }, RECONNECT_MS);
  }

  if (!(await connect())) {
    throw new Error('No running MetWatch instance to attach to.');
  }

  const managed = () => remote?.launcher.getAll() ?? [];

  // ── Local polling (only while someone is watching) ────────────────────────
  const watching = (): boolean => clients > 0;
  const metrics = createMetricsManager({ intervalMs: config.refreshInterval, isVisible: watching });
  const processes = createProcessManager(
    config,
    watching,
    () => new Set(managed().flatMap(p => p.pids && p.pids.length > 0 ? p.pids : p.pid !== null ? [p.pid] : [])),
  );

  function withUsage(): WebProcess[] {
    const byPid = new Map(getProcesses().map(p => [p.pid, p]));
    return managed().map((p) => {
      const pids = p.pids && p.pids.length > 0 ? p.pids : p.pid !== null ? [p.pid] : [];
      const seen = pids.map(pid => byPid.get(pid)).filter((x): x is NonNullable<typeof x> => x !== undefined);
      const usage = seen.length > 0
        ? { cpu: seen.reduce((n, x) => n + x.cpu, 0), memory: seen.reduce((n, x) => n + x.memory, 0) }
        : p.runtime?.memoryBytes !== undefined
          ? { cpu: p.runtime.cpuPercent ?? 0, memory: p.runtime.memoryBytes }
          : null;
      return { ...p, usage: p.status === 'running' ? usage : null };
    });
  }

  function systemState(): SystemState {
    return { cpu: getCpuMetrics(), memory: getMemoryMetrics(), disk: getDiskMetrics(), network: getNetworkMetrics() };
  }

  function topProcesses() {
    return [...getProcesses()].sort((a, b) => b.cpu - a.cpu).slice(0, 100);
  }

  // ── Bus → browsers ────────────────────────────────────────────────────────
  let pendingLogs: LogLine[] = [];
  let logTimer: ReturnType<typeof setTimeout> | null = null;

  const unsubs = [
    bus.on('metrics:cpu:updated', (cpu) => {
      const s = systemState();
      const sample: SystemSample = {
        at: cpu.timestamp,
        cpu: cpu.usage,
        memory: s.memory?.percent ?? null,
        rx: s.network?.totalRxBytesPerSec ?? null,
        tx: s.network?.totalTxBytesPerSec ?? null,
      };
      systemHistory.push(sample);
      if (systemHistory.length > SYSTEM_HISTORY) systemHistory.shift();
      broadcast({ type: 'system', system: s, sample });
    }),
    bus.on('processes:updated', () => {
      broadcast({ type: 'processes', processes: withUsage() });
      broadcast({ type: 'top', top: topProcesses() });
    }),
    bus.on('metrics:runtime:updated', () => broadcast({ type: 'runtime', runtime: getAllRuntimeMetrics() })),
    ...(['managed:started', 'managed:stopped', 'managed:crashed', 'managed:restarted'] as const).map(name =>
      bus.on(name, () => broadcast({ type: 'processes', processes: withUsage() }))),
    bus.on('monitor:event', (event) => broadcast({ type: 'event', event })),
    bus.on('log:line', (line) => {
      pendingLogs.push(line);
      if (logTimer) return;
      logTimer = setTimeout(() => {
        logTimer = null;
        const lines = pendingLogs;
        pendingLogs = [];
        broadcast({ type: 'logs', lines });
      }, LOG_FLUSH_MS);
    }),
    bus.on('app:error', ({ source, error }) => {
      if (source === 'remote-host' && /lost connection/i.test(error.message)) {
        remote?.close();
        remote = null;
        broadcast({ type: 'connection', status: 'lost' });
        startReconnecting();
      }
    }),
  ];

  metrics.start();
  processes.start();

  // ── Queries ───────────────────────────────────────────────────────────────
  async function hostSummary(): Promise<HostSummary> {
    const PLATFORM: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
    return {
      hostname: os.hostname(),
      platform: PLATFORM[process.platform] ?? process.platform,
      bootTime: Date.now() - os.uptime() * 1000,
      version: opts.version,
      instance: instance && { mode: instance.mode, pid: instance.pid, cwd: instance.cwd, startedAt: instance.startedAt },
      pm2: managed().some(p => p.source === 'pm2'),
    };
  }

  async function events(o: { limit: number; process?: string }): Promise<MonitorEvent[]> {
    const res = await requestOne({ type: 'events', limit: o.limit, ...(o.process ? { process: o.process } : {}) });
    return res.type === 'events' ? res.events : [];
  }

  async function init(): Promise<ServerMessage> {
    return {
      type: 'init',
      host: await hostSummary(),
      refreshMs: config.refreshInterval,
      system: systemState(),
      systemHistory: [...systemHistory],
      processes: withUsage(),
      runtime: getAllRuntimeMetrics(),
      top: topProcesses(),
      logs: remote?.logManager.getAllLines().slice(-INITIAL_LOGS) ?? [],
      events: remote ? await events({ limit: INITIAL_EVENTS }).catch(() => []) : [],
    };
  }

  return {
    init,
    clientConnected: () => {
      clients++;
      // First viewer: collect now instead of waiting for the next poll.
      if (clients === 1) broadcast({ type: 'processes', processes: withUsage() });
    },
    clientDisconnected: () => { clients = Math.max(0, clients - 1); },
    async history(name, minutes) {
      const res = await requestOne({ type: 'history', name, minutes });
      return res.type === 'history' ? res.points : [];
    },
    events,
    async logs({ name, lines, grep }) {
      const out: LogLine[] = [];
      for (const msg of await requestAll({ type: 'logs', name, lines, follow: false, ...(grep ? { grep } : {}) })) {
        if (msg.type === 'error') throw new Error(msg.message);
        if (msg.type === 'log') out.push(msg.line);
      }
      return out;
    },
    async act(action, name) {
      try {
        const res = await requestOne({ type: action, name });
        return { ok: true, message: res.type === 'ok' ? res.message : 'Done.' };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    stop() {
      if (reconnectTimer) clearInterval(reconnectTimer);
      if (logTimer) clearTimeout(logTimer);
      for (const u of unsubs) u();
      metrics.stop();
      processes.stop();
      remote?.close();
    },
  };
}
