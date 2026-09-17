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
import { createMonitor, type MonitorHandle } from './monitor.ts';
import { startIpcServer, type IpcServerHandle } from './ipc-server.ts';
import { removeRuntimeMetrics } from './state-manager.ts';
import { collectSnapshot } from './snapshot.ts';
import { PROTOCOL_VERSION, type InstanceInfo } from './ipc.ts';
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
}

export interface HostHandle {
  /** MetWatch processes + PM2 apps */
  launcher:       RegistryHandle;
  logManager:     LogManagerHandle;
  runtimeManager: RuntimeManagerHandle;
  monitor:        MonitorHandle;
  /** null when another instance already owns the IPC endpoint */
  ipc:            IpcServerHandle | null;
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
  const monitor   = createMonitor({ managed: registry, alerts: config.alerts, hostname: os.hostname() });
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

  const ipc = await startIpcServer({
    registry,
    logManager,
    monitor,
    endpoint: opts.endpoint,
    onShutdown: opts.onShutdown,
    info: () => ({
      mode: opts.mode,
      pid: process.pid,
      version: opts.version,
      protocol: PROTOCOL_VERSION,
      cwd: process.cwd(),
      startedAt,
    }),
    snapshot: (top) => collectSnapshot({ top, managed: registry.getAll() }),
  });

  let stopped = false;
  return {
    launcher: registry,
    logManager,
    runtimeManager,
    monitor,
    ipc,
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
