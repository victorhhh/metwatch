// ---------------------------------------------------------------------------
// Bootstrap — MetWatch TUI entry point
//
// Initialization order:
//   1. Load config
//   2. Get managed processes from a host:
//        - a running daemon  → attach over IPC (connectRemoteHost); CLI-supplied
//                              defs are sent to the daemon with `start`
//        - otherwise         → become the host (createHost: launcher, logs,
//                              runtime inspectors, IPC server)
//   3. Start metrics + process polling for the dashboard
//   4. Render ink/React app
//   5. Register signal handlers
//
// Teardown (quit):
//   1. Stop polling managers
//   2. Own host: stop IPC + managed processes. Attached: just disconnect.
//   3. Unmount ink app
//   4. process.exit(0)
// ---------------------------------------------------------------------------

import { loadSavedProcesses } from './src/core/saved.ts';
import os from 'os';
import { render } from 'ink';
import React from 'react';

import { loadConfig }            from './src/core/config.ts';
import { createMetricsManager }  from './src/core/metrics-manager.ts';
import { createProcessManager }  from './src/core/process-manager.ts';
import { createHost }            from './src/core/host.ts';
import { connectRemoteHost }     from './src/core/remote-host.ts';
import { getInstanceInfo, requestOne } from './src/core/ipc-client.ts';
import { bus }                   from './src/core/event-bus.ts';
import type { LauncherHandle }   from './src/core/launcher.ts';
import type { LogManagerHandle } from './src/core/log-manager.ts';
import { disposeSharedPowerShell } from './src/services/powershell.ts';
import type { ManagedProcessDef } from './src/types/managed-process.types.ts';
import { getVersion } from './src/utils/version.ts';
import { App } from './src/ui/App.tsx';

/** Clear terminal screen, reset cursor and text attributes. */
function clearTerminal(): void {
  // \x1b[2J   = clear entire screen
  // \x1b[H    = move cursor to home position (0,0)
  // \x1b[?25h = show cursor (restore if hidden)
  // \x1b[0m   = reset all text attributes
  process.stdout.write('\x1b[2J\x1b[H\x1b[?25h\x1b[0m');
}

// ── Main ────────────────────────────────────────────────────────────────────

export interface MainOptions {
  /** Show a saved remote server (mw remote open <name>) instead of this machine. */
  remote?: string;
}

export async function main(extraDefs: ManagedProcessDef[] = [], opts: MainOptions = {}): Promise<void> {
  const { config, warnings } = loadConfig();
  for (const w of warnings) {
    process.stderr.write(`[MetWatch] config: ${w}\n`);
  }

  // Shared panel visibility — mutated by App.tsx, read by managers to skip hidden panels
  const panelVisibility = {
    cpu:       config.panels.cpu       !== false,
    memory:    config.panels.memory    !== false,
    disk:      config.panels.disk      !== false,
    network:   config.panels.network   !== false,
    runtime:   config.panels.runtime   !== false,
    processes: config.panels.processes !== false,
    logs:      config.panels.logs      !== false,
  };

  // ── Host: a remote server, a local daemon, or own the managed processes ───
  let source: { launcher: LauncherHandle; logManager: LogManagerHandle; close: () => void };
  let remoteHost: { hostname: string; platform: string; bootTime: number; remote: string } | null = null;
  const running = opts.remote ? null : await getInstanceInfo();

  if (opts.remote) {
    const { findRemote } = await import('./src/remote/client.ts');
    const { connectRemoteDashboard } = await import('./src/remote/tui-source.ts');
    const saved = findRemote(opts.remote);
    if (!saved) {
      process.stderr.write(`[MetWatch] No saved server named "${opts.remote}". Add it with: mw remote add ${opts.remote} https://<server>:9615\n`);
      process.exit(1);
    }
    try {
      const remote = await connectRemoteDashboard(saved, { scrollback: config.logScrollback });
      source = { launcher: remote.launcher, logManager: remote.logManager, close: remote.close };
      remoteHost = { hostname: remote.host.hostname, platform: remote.host.platform, bootTime: remote.host.bootTime, remote: saved.name };
    } catch (err) {
      process.stderr.write(`[MetWatch] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  } else if (running?.mode === 'daemon') {
    for (const def of extraDefs) {
      try {
        await requestOne({ type: 'start', def });
      } catch (err) {
        process.stderr.write(`[MetWatch] could not start "${def.name}" in the daemon: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    const remote = await connectRemoteHost({ scrollback: config.logScrollback });
    source = { launcher: remote.launcher, logManager: remote.logManager, close: remote.close };
  } else {
    // Merge managed process defs: config-defined + CLI-supplied (CLI wins by name)
    const cliNames   = new Set(extraDefs.map(d => d.name));
    const mergedDefs = [...config.managedProcesses.filter(d => !cliNames.has(d.name)), ...extraDefs];
    const host = await createHost({
      config, defs: mergedDefs, known: loadSavedProcesses().defs, mode: 'tui', version: getVersion(),
      retentionDays: config.history.retentionDays,
    });
    source = { launcher: host.launcher, logManager: host.logManager, close: host.stop };
  }
  const { launcher, logManager } = source;

  const metricsManager = createMetricsManager({
    intervalMs: config.refreshInterval,
    isVisible: (panel) => panelVisibility[panel],
  });
  const processManager = createProcessManager(
    config,
    () => panelVisibility.processes,
    // Every instance of cluster apps, so none drops out of the list when the machine is busy.
    () => new Set(launcher.getAll().flatMap(p => (p.pids && p.pids.length > 0 ? p.pids : p.pid !== null ? [p.pid] : []))),
  );

  // A remote server collects its own metrics; polling here would mix in this machine's.
  if (!opts.remote) {
    metricsManager.start();
    processManager.start();
  }

  // ── Error handling ────────────────────────────────────────────────────────

  const unsubError = bus.on('app:error', ({ source: where, error }) => {
    process.stderr.write(`[MetWatch] error [${where}]: ${error.message}\n`);
  });

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`[MetWatch] unhandledRejection: ${msg}\n`);
  });

  // ── Teardown ──────────────────────────────────────────────────────────────

  let quitting = false;
  function quit(): void {
    if (quitting) return;
    quitting = true;
    bus.emit('ui:quit', undefined);
    metricsManager.stop();
    processManager.stop();
    source.close();
    unsubError();
    disposeSharedPowerShell();
    unmount();
    clearTerminal();
    process.exit(0);
  }

  // ── Render ────────────────────────────────────────────────────────────────

  const PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  const host = remoteHost ?? {
    hostname: os.hostname(),
    platform: PLATFORM_NAMES[process.platform] ?? process.platform,
    bootTime: Date.now() - os.uptime() * 1000,
    attached: running?.mode === 'daemon',
  };

  const { unmount } = render(
    React.createElement(App, { config, launcher, logManager, host, onQuit: quit, panelVisibility }),
    { exitOnCtrlC: false }
  );

  // ── Signal handling ───────────────────────────────────────────────────────

  process.on('SIGTERM', quit);
  process.on('uncaughtException', (err) => {
    unmount();
    clearTerminal();
    console.error('[MetWatch] Uncaught exception:', err);
    process.exit(1);
  });
}

// Only auto-run when executed directly (`bun run index.ts`). The CLI commands
// import `main` from this module and must not trigger a second boot.
if (import.meta.main) {
  await main();
}
