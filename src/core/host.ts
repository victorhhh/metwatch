// ---------------------------------------------------------------------------
// Host — owns managed processes and serves them over IPC.
//
// One host exists per user at a time: either the TUI (`mw`, `mw start`) or the
// headless daemon (`mw daemon start`, `mw start --detach`). Everything a host
// needs lives here so both modes behave identically:
//   launcher + PM2 source → registry
//   log buffers · runtime inspector wiring · monitor (history, events, alerts)
//   IPC server
// ---------------------------------------------------------------------------

import os from 'os';
import { bus } from './event-bus.ts';
import { createLauncher } from './launcher.ts';
import { createLogManager, type LogManagerHandle } from './log-manager.ts';
import { createRuntimeManager, extractInspectorUrl, type RuntimeManagerHandle } from './runtime-manager.ts';
import { createRegistry, type RegistryHandle } from './registry.ts';
import { createMonitor, type MonitorHandle, type MonitorStore } from './monitor.ts';
import { createHistoryStore } from './history-db.ts';
import { mergeDefs } from './saved.ts';
import { startIpcServer, type IpcServerHandle } from './ipc-server.ts';
import { removeRuntimeMetrics } from './state-manager.ts';
import { collectSnapshot } from './snapshot.ts';
import { PROTOCOL_VERSION, type InstanceInfo, type IpcRequest, type IpcResponse } from './ipc.ts';
import { createRequestHandler, type RequestHandlerDeps } from './request-handler.ts';
import { createPm2Source } from '../integrations/pm2/source.ts';
import type { ResolvedConfig } from '../types/config.types.ts';
import type { ManagedProcessDef } from '../types/managed-process.types.ts';

export interface HostOptions {
  config:  ResolvedConfig;
  defs:    ManagedProcessDef[];
  mode:    InstanceInfo['mode'];
  version: string;
  /** Allow IPC `shutdown` (daemon only). */
  onShutdown?: () => void;
  endpoint?: string;
  /** Processes that can be started by name but don't start automatically (saved with `mw save`). */
  known?: ManagedProcessDef[];
  /** Where history and events persist. Default: the SQLite database in the data dir; null keeps them in memory. */
  store?: MonitorStore | null;
  /** Days of history to keep on disk (config history.retentionDays). */
  retentionDays?: number;
}

export interface WebInfo {
  url: string;
  urls: string[];
  port: number;
  remote: boolean;
  fingerprint: string | null;
}

export interface HostHandle {
  /** MetWatch processes + PM2 apps */
  launcher:       RegistryHandle;
  logManager:     LogManagerHandle;
  runtimeManager: RuntimeManagerHandle;
  monitor:        MonitorHandle;
  /** null when another instance already owns the IPC endpoint */
  ipc:            IpcServerHandle | null;
  /**
   * Answer a request in process, exactly as the IPC server would (for a web
   * dashboard running inside this host). Streaming requests end immediately.
   */
  request:        (req: IpcRequest) => Promise<IpcResponse[]>;
  /** Publish the web dashboard served by this host (shown by `mw web` and `mw daemon status`). */
  setWeb:         (web: WebInfo | null) => void;
  /** Stop IPC, monitoring and MetWatch's own processes (never PM2 apps). */
  stop:           () => void;
}

export async function createHost(opts: HostOptions): Promise<HostHandle> {
  const { config } = opts;
  const launcher       = createLauncher(opts.defs);
  const logManager     = createLogManager(config.logScrollback);
  const runtimeManager = createRuntimeManager(config.refreshInterval);
  const pm2 = config.integrations.pm2
    ? createPm2Source({
        // The dashboard shows live metrics; a headless daemon only needs them for history and alerts.
        pollMs: opts.mode === 'tui' ? 10_000 : 30_000,
        emitHistoryLines: Math.min(200, config.logScrollback),
      })
    : null;
  const registry  = createRegistry(launcher, pm2);
  const store     = opts.store === undefined
    ? createHistoryStore(opts.retentionDays !== undefined ? { retentionDays: opts.retentionDays } : {})
    : opts.store;
  const monitor   = createMonitor({ managed: registry, alerts: config.alerts, hostname: os.hostname(), ...(store ? { store } : {}) });
  const startedAt = Date.now();
  const unsubs: Array<() => void> = [];

  // Inspector URLs are printed on stderr at every (re)start of an inspected process.
  unsubs.push(bus.on('log:line', ({ id, stream, line }) => {
    if (stream !== 'stderr') return;
    const proc = launcher.get(id);
    if (!proc?.inspect || proc.pid === null) return;
    const url = extractInspectorUrl(line);
    if (url) runtimeManager.register(id, proc.pid, url);
  }));
  const forget = ({ id }: { id: string }): void => {
    runtimeManager.unregister(id);
    removeRuntimeMetrics(id);
  };
  unsubs.push(bus.on('managed:stopped', forget));
  unsubs.push(bus.on('managed:crashed', forget));

  monitor.start();
  launcher.startAll();
  // Connects if a PM2 daemon is reachable, otherwise keeps retrying quietly.
  await pm2?.start();

  let web: WebInfo | null = null;
  const configDir = process.cwd();
  const deps: RequestHandlerDeps = {
    registry,
    logManager,
    monitor,
    onShutdown: opts.onShutdown,
    info: () => ({
      mode: opts.mode,
      pid: process.pid,
      version: opts.version,
      protocol: PROTOCOL_VERSION,
      cwd: process.cwd(),
      startedAt,
      webPort: web?.port ?? null,
      webRemote: web?.remote ?? false,
    }),
    snapshot: (top) => collectSnapshot({ top, managed: registry.getAll() }),
    host: {
      configDir,
      configured: () => mergeDefs(opts.defs, opts.known ?? []),
      webLink: () => (web ? { url: web.url, urls: web.urls, remote: web.remote, fingerprint: web.fingerprint } : null),
    },
  };
  const ipc = await startIpcServer({ ...deps, endpoint: opts.endpoint });
  const handle = createRequestHandler(deps);

  async function request(req: IpcRequest): Promise<IpcResponse[]> {
    const out: IpcResponse[] = [];
    await new Promise<void>((done) => {
      handle(req, {
        send: (msg) => { out.push(msg); },
        end: done,
        stream: (unsubs) => { for (const u of unsubs) u(); done(); },
      }).catch((err: unknown) => {
        out.push({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        done();
      });
    });
    return out;
  }

  let stopped = false;
  return {
    launcher: registry,
    logManager,
    runtimeManager,
    monitor,
    ipc,
    request,
    setWeb: (next) => { web = next; },
    stop(): void {
      if (stopped) return;
      stopped = true;
      ipc?.close();
      monitor.stop();
      runtimeManager.stop();
      pm2?.stop();
      registry.stopAll();
      logManager.destroy();
      for (const u of unsubs) u();
    },
  };
}
