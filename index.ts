// ---------------------------------------------------------------------------
// Bootstrap — MetWatch entry point
//
// Initialization order:
//   1. Load config
//   2. Create launcher + log-manager + runtime-manager (if managed procs)
//   3. Wire launcher → runtime-manager (register inspector URLs from stderr)
//   4. Start metrics + process managers
//   5. Launcher starts all managed processes
//   6. Start IPC server (for `mw list | logs | stop` from other terminals)
//   7. Render ink/React app
//   8. Register signal handlers
//
// Teardown (quit):
//   1. Stop polling managers + runtime-manager + IPC server
//   2. Stop all managed processes
//   3. Unmount ink app
//   4. process.exit(0)
// ---------------------------------------------------------------------------

import os from 'os';
import { render } from 'ink';
import React from 'react';

import { loadConfig }            from './src/core/config.ts';
import { createMetricsManager }  from './src/core/metrics-manager.ts';
import { createProcessManager }  from './src/core/process-manager.ts';
import { createLauncher }        from './src/core/launcher.ts';
import { createLogManager }      from './src/core/log-manager.ts';
import { createRuntimeManager, extractInspectorUrl } from './src/core/runtime-manager.ts';
import { startIpcServer, type IpcServerHandle } from './src/core/ipc-server.ts';
import { removeRuntimeMetrics }  from './src/core/state-manager.ts';
import { bus }                   from './src/core/event-bus.ts';
import { disposeSharedPowerShell } from './src/services/powershell.ts';
import type { ManagedProcessDef } from './src/types/managed-process.types.ts';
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

export async function main(extraDefs: ManagedProcessDef[] = []): Promise<void> {
  const { config, warnings } = loadConfig();
  for (const w of warnings) {
    process.stderr.write(`[MetWatch] config: ${w}\n`);
  }

  // Merge managed process defs: config-defined + CLI-supplied
  const configDefs: ManagedProcessDef[] = config.managedProcesses;
  const cliNames   = new Set(extraDefs.map(d => d.name));
  const mergedDefs = [
    ...configDefs.filter(d => !cliNames.has(d.name)),
    ...extraDefs,
  ];

  const hasManaged = mergedDefs.length > 0;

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

  const launcher        = hasManaged ? createLauncher(mergedDefs)                    : null;
  const logManager      = hasManaged ? createLogManager(config.logScrollback)        : null;
  const runtimeManager  = mergedDefs.some(d => d.inspect) ? createRuntimeManager(config.refreshInterval) : null;

  // Wire launcher stderr → runtime-manager. Stays subscribed for the whole
  // session: every restart prints a new inspector URL.
  const unsubs: Array<() => void> = [];

  if (runtimeManager) {
    const inspectable = new Set(mergedDefs.filter(d => d.inspect).map(d => d.name));

    unsubs.push(bus.on('log:line', ({ id, stream, line }) => {
      if (stream !== 'stderr' || !inspectable.has(id)) return;
      const url = extractInspectorUrl(line);
      const pid = launcher?.get(id)?.pid;
      if (url && pid) runtimeManager.register(id, pid, url);
    }));

    const forget = ({ id }: { id: string }): void => {
      runtimeManager.unregister(id);
      removeRuntimeMetrics(id);
    };
    unsubs.push(bus.on('managed:stopped', forget));
    unsubs.push(bus.on('managed:crashed', forget));
  }

  const metricsManager = createMetricsManager({
    intervalMs: config.refreshInterval,
    isVisible: (panel) => panelVisibility[panel],
  });
  const processManager = createProcessManager(
    config,
    () => panelVisibility.processes,
    () => new Set((launcher?.getAll() ?? []).flatMap(p => (p.pid !== null ? [p.pid] : []))),
  );

  metricsManager.start();
  processManager.start();

  launcher?.startAll();

  let ipcServer: IpcServerHandle | null = null;
  let quitting = false;
  void (async () => {
    const server = await startIpcServer({ launcher, logManager });
    if (quitting) server?.close();
    else ipcServer = server;
  })();

  // ── Error handling ────────────────────────────────────────────────────────

  unsubs.push(bus.on('app:error', ({ source, error }) => {
    process.stderr.write(`[MetWatch] error [${source}]: ${error.message}\n`);
  }));

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`[MetWatch] unhandledRejection: ${msg}\n`);
  });

  // ── Teardown ──────────────────────────────────────────────────────────────

  function quit(): void {
    if (quitting) return;
    quitting = true;
    bus.emit('ui:quit', undefined);
    metricsManager.stop();
    processManager.stop();
    runtimeManager?.stop();
    ipcServer?.close();
    launcher?.stopAll();
    logManager?.destroy();
    for (const unsub of unsubs) unsub();
    disposeSharedPowerShell();
    unmount();
    clearTerminal();
    process.exit(0);
  }

  // ── Render ────────────────────────────────────────────────────────────────

  const PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  const host = {
    hostname: os.hostname(),
    platform: PLATFORM_NAMES[process.platform] ?? process.platform,
    bootTime: Date.now() - os.uptime() * 1000,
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
