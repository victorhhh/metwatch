// ---------------------------------------------------------------------------
// Web hub — the dashboard's data source.
//
// Two ways to reach the MetWatch instance that owns the processes:
//   - remote (`mw web`): IPC to the running dashboard or daemon, like a TUI
//     attached to a daemon (connectRemoteHost re-emits its events on the
//     local bus). Reconnects if the instance goes away and comes back.
//   - in process (`mw daemon start --web`): the host itself. Its events are
//     already on this bus, and requests are answered without IPC — going
//     through IPC here would feed the daemon's own events back into its bus.
//
// System metrics and the OS process list are polled in this process, and
// only while at least one browser is connected. Everything is pushed to
// browsers as ServerMessages; the server decides the transport.
// ---------------------------------------------------------------------------

import os from 'os';
import { bus } from '../core/event-bus.ts';
import { createMetricsManager } from '../core/metrics-manager.ts';
import { createProcessManager } from '../core/process-manager.ts';
import { connectRemoteHost, type RemoteHostHandle } from '../core/remote-host.ts';
import { getInstanceInfo, requestAll } from '../core/ipc-client.ts';
import {
  getAllRuntimeMetrics, getCpuMetrics, getDiskMetrics, getMemoryMetrics, getNetworkMetrics, getProcesses,
} from '../core/state-manager.ts';
import type { HostHandle } from '../core/host.ts';
import type { AlertTestResult, ConfiguredProcess, InstanceInfo, IpcRequest, IpcResponse } from '../core/ipc.ts';
import type { AlertsConfig, ResolvedConfig } from '../types/config.types.ts';
import type { ManagedProcess, ManagedProcessDef } from '../types/managed-process.types.ts';
import type {
  ActionResult, HistoryPoint, HostSummary, LogLine, MonitorEvent, ProcessAction, ServerMessage, ServerSummary, SystemSample, SystemState, WebProcess,
} from './protocol.ts';

const SYSTEM_HISTORY = 900;       // ~30 min at 2s
const LOG_FLUSH_MS = 250;
const RECONNECT_MS = 3_000;
const INITIAL_LOGS = 1_000;
const INITIAL_EVENTS = 200;
/** How long a summary request keeps metrics sampling without a browser open. */
const SUMMARY_WATCH_MS = 90_000;
/** Longest a summary waits for the first reading after a quiet period. */
const SUMMARY_FIRST_SAMPLE_MS = 6_000;

export interface HubHandle {
  /** Called when a browser connects: full state to render immediately. */
  init: () => Promise<ServerMessage>;
  clientConnected: () => void;
  clientDisconnected: () => void;
  history: (name: string, minutes: number) => Promise<HistoryPoint[]>;
  events: (opts: { limit: number; process?: string }) => Promise<MonitorEvent[]>;
  logs: (opts: { name: string; lines: number; grep?: string; since?: number; until?: number }) => Promise<LogLine[]>;
  act: (action: ProcessAction, name: string) => Promise<ActionResult>;
  /** Compact health; keeps metrics sampling for a while so periodic polls get fresh numbers. */
  summary: () => Promise<ServerSummary>;
  configured: () => Promise<ConfiguredProcess[]>;
  startConfigured: (name: string) => Promise<ActionResult>;
  /** Start a new process from a definition (the server only allows it with --allow-exec). */
  start: (def: ManagedProcessDef) => Promise<ActionResult>;
  alerts: () => Promise<{ alerts: AlertsConfig; configFile: string }>;
  setAlerts: (alerts: unknown) => Promise<ActionResult>;
  testAlerts: () => Promise<AlertTestResult[]>;
  stop: () => void;
}

/** Where the hub gets processes, logs and answers from. */
interface Backend {
  managed: () => ManagedProcess[];
  logLines: () => LogLine[];
  request: (req: IpcRequest) => Promise<IpcResponse[]>;
  instance: () => InstanceInfo | null;
  close: () => void;
}

/** First reply of a request; throws on an error reply. */
async function one(backend: Backend, req: IpcRequest): Promise<IpcResponse> {
  const [first] = await backend.request(req);
  if (!first) throw new Error('The MetWatch instance did not reply.');
  if (first.type === 'error') throw new Error(first.message);
  return first;
}

const toResult = async (run: () => Promise<IpcResponse>): Promise<ActionResult> => {
  try {
    const res = await run();
    return { ok: true, message: res.type === 'ok' ? res.message : 'Done.' };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
};

export async function createHub(opts: {
  config: ResolvedConfig;
  version: string;
  broadcast: (msg: ServerMessage) => void;
  /** Serve this host in process instead of connecting over IPC. */
  host?: HostHandle;
  allowExec?: boolean;
}): Promise<HubHandle> {
  const { config, broadcast } = opts;
  let clients = 0;
  let reconnectTimer: ReturnType<typeof setInterval> | null = null;
  const systemHistory: SystemSample[] = [];

  // ── Backend ───────────────────────────────────────────────────────────────
  let backend: Backend | null = null;

  async function connectRemote(): Promise<Backend | null> {
    const instance = await getInstanceInfo();
    if (!instance) return null;
    let remote: RemoteHostHandle;
    try {
      remote = await connectRemoteHost({ scrollback: config.logScrollback });
    } catch {
      return null;
    }
    return {
      managed: () => remote.launcher.getAll(),
      logLines: () => remote.logManager.getAllLines(),
      request: (req) => requestAll(req),
      instance: () => instance,
      close: () => remote.close(),
    };
  }

  if (opts.host) {
    const host = opts.host;
    const [info] = await host.request({ type: 'info' });
    const instance = info?.type === 'info' ? info.info : null;
    backend = {
      managed: () => host.launcher.getAll(),
      logLines: () => host.logManager.getAllLines(),
      request: (req) => host.request(req),
      instance: () => instance,
      close: () => undefined,
    };
  } else {
    backend = await connectRemote();
    if (!backend) throw new Error('No running MetWatch instance to attach to.');
  }

  function startReconnecting(): void {
    if (reconnectTimer || opts.host) return;
    reconnectTimer = setInterval(() => {
      void (async () => {
        if (backend) return;
        const next = await connectRemote();
        if (!next) return;
        backend = next;
        if (reconnectTimer) clearInterval(reconnectTimer);
        reconnectTimer = null;
        broadcast({ type: 'connection', status: 'connected' });
        broadcast(await init());
      })();
    }, RECONNECT_MS);
  }

  const managed = (): ManagedProcess[] => backend?.managed() ?? [];
  const reachable = (): Backend => {
    if (!backend) throw new Error('The MetWatch instance is not reachable right now.');
    return backend;
  };

  // ── Local polling (only while someone is watching) ────────────────────────
  let summaryAt = 0;
  const watching = (): boolean => clients > 0 || Date.now() - summaryAt < SUMMARY_WATCH_MS;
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

  /**
   * Busiest by CPU plus the largest by memory, so both sort orders make sense
   * on the client, plus every managed process so clients can match them.
   */
  function topProcesses() {
    const all = getProcesses();
    const managedPids = new Set(managed().flatMap(p => p.pids && p.pids.length > 0 ? p.pids : p.pid !== null ? [p.pid] : []));
    const byCpu = [...all].sort((a, b) => b.cpu - a.cpu).slice(0, 100);
    const seen = new Set(byCpu.map(p => p.pid));
    const extra = [...all]
      .sort((a, b) => b.memory - a.memory)
      .filter((p, i) => !seen.has(p.pid) && (i < 50 || managedPids.has(p.pid)));
    return [...byCpu, ...extra];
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
    ...(['managed:started', 'managed:stopped', 'managed:crashed', 'managed:restarted', 'managed:removed'] as const).map(name =>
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
      if (!opts.host && source === 'remote-host' && /lost connection/i.test(error.message)) {
        backend?.close();
        backend = null;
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
    const instance = backend?.instance() ?? null;
    return {
      hostname: os.hostname(),
      platform: PLATFORM[process.platform] ?? process.platform,
      bootTime: Date.now() - os.uptime() * 1000,
      version: opts.version,
      instance: instance && { mode: instance.mode, pid: instance.pid, cwd: instance.cwd, startedAt: instance.startedAt },
      pm2: managed().some(p => p.source === 'pm2'),
      allowExec: opts.allowExec === true,
    };
  }

  async function events(o: { limit: number; process?: string }): Promise<MonitorEvent[]> {
    const res = await one(reachable(), { type: 'events', limit: o.limit, ...(o.process ? { process: o.process } : {}) });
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
      logs: backend?.logLines().slice(-INITIAL_LOGS) ?? [],
      events: backend ? await events({ limit: INITIAL_EVENTS }).catch(() => []) : [],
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
      const res = await one(reachable(), { type: 'history', name, minutes });
      return res.type === 'history' ? res.points : [];
    },
    events,
    async logs({ name, lines, grep, since, until }) {
      const out: LogLine[] = [];
      for (const msg of await reachable().request({ type: 'logs', name, lines, follow: false, ...(grep ? { grep } : {}), ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}) })) {
        if (msg.type === 'error') throw new Error(msg.message);
        if (msg.type === 'log') out.push(msg.line);
      }
      return out;
    },
    act: (action, name) => toResult(() => one(reachable(), { type: action, name })),
    async summary() {
      summaryAt = Date.now();
      if (!getCpuMetrics() || !getMemoryMetrics()) {
        // Sampling was idle: wait briefly for the first reading instead of answering blanks.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, SUMMARY_FIRST_SAMPLE_MS);
          const off = bus.on('metrics:cpu:updated', () => { if (getMemoryMetrics()) done(); });
          function done(): void { clearTimeout(timer); off(); resolve(); }
        });
      }
      const list = managed();
      const count = (status: ManagedProcess['status']): number => list.filter(p => p.status === status).length;
      const disk = getDiskMetrics();
      const hourAgo = Date.now() - 3_600_000;
      const recent = backend ? await events({ limit: 500 }).catch(() => []) : [];
      return {
        hostname: os.hostname(),
        platform: ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as Partial<Record<NodeJS.Platform, string>>)[process.platform] ?? process.platform,
        version: opts.version,
        uptimeSec: Math.round(os.uptime()),
        cpu: getCpuMetrics()?.usage ?? null,
        memory: getMemoryMetrics()?.percent ?? null,
        disk: disk && disk.mounts.length > 0 ? Math.max(...disk.mounts.map(m => m.percent)) : null,
        processes: { total: list.length, running: count('running'), stopped: count('stopped'), crashed: count('crashed'), restarting: count('restarting') },
        alertsLastHour: recent.filter(e => e.kind === 'alert' && e.at >= hourAgo).length,
        at: Date.now(),
      };
    },
    async configured() {
      const res = await one(reachable(), { type: 'configured' });
      return res.type === 'configured' ? res.processes : [];
    },
    startConfigured: (name) => toResult(() => one(reachable(), { type: 'startConfigured', name })),
    start: (def) => toResult(() => one(reachable(), { type: 'start', def })),
    async alerts() {
      const res = await one(reachable(), { type: 'alerts' });
      if (res.type !== 'alerts') throw new Error('Unexpected reply.');
      return { alerts: res.alerts, configFile: res.configFile };
    },
    setAlerts: (alerts) => toResult(() => one(reachable(), { type: 'setAlerts', alerts })),
    async testAlerts() {
      const res = await one(reachable(), { type: 'testAlerts' });
      return res.type === 'alertTest' ? res.results : [];
    },
    stop() {
      if (reconnectTimer) clearInterval(reconnectTimer);
      if (logTimer) clearTimeout(logTimer);
      for (const u of unsubs) u();
      metrics.stop();
      processes.stop();
      backend?.close();
    },
  };
}
