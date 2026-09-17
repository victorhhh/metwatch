// ---------------------------------------------------------------------------
// Daemon — headless host that keeps managed processes running without a TUI.
//
//   mw daemon start           → spawnDaemon(): detached `mw __daemon --cwd <dir>`
//   mw start app.ts --detach  → ensureInstance() then an IPC `start`
//   mw daemon stop            → IPC `shutdown`
//
// The daemon polls nothing on its own: system metrics are only collected when
// a client asks for a snapshot, and runtime inspectors only for processes
// started with inspect. Errors go to a per-user log file in the temp dir.
// ---------------------------------------------------------------------------

import os from 'os';
import { appendFileSync } from 'fs';
import { spawn } from 'child_process';
import { join, resolve } from 'path';
import { bus } from './event-bus.ts';
import { loadConfig } from './config.ts';
import { createHost } from './host.ts';
import { getInstanceInfo } from './ipc-client.ts';
import { safeUserName, type InstanceInfo } from './ipc.ts';
import { disposeSharedPowerShell } from '../services/powershell.ts';

const START_TIMEOUT_MS = 8_000;

export function daemonLogPath(): string {
  return join(os.tmpdir(), `metwatch-${safeUserName()}-daemon.log`);
}

function log(message: string): void {
  try {
    appendFileSync(daemonLogPath(), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // nowhere else to report
  }
}

/** Body of the `mw __daemon` process. */
export async function runDaemon(opts: { cwd: string; version: string }): Promise<void> {
  process.chdir(opts.cwd);
  const { config, warnings } = loadConfig();
  for (const w of warnings) log(`config: ${w}`);

  bus.on('app:error', ({ source, error }) => log(`error [${source}]: ${error.message}`));

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutting down');
    host.stop();
    disposeSharedPowerShell();
    // Give children a moment to receive SIGTERM before exiting.
    setTimeout(() => process.exit(0), 500);
  };

  const host = await createHost({
    config,
    defs: config.managedProcesses,
    mode: 'daemon',
    version: opts.version,
    onShutdown: shutdown,
  });

  if (!host.ipc) {
    log('another MetWatch instance already owns the IPC endpoint; exiting');
    host.stop();
    process.exit(1);
  }

  log(`started (pid ${process.pid}, cwd ${process.cwd()})`);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack ?? err.message}`));
  process.on('unhandledRejection', (reason) => log(`unhandledRejection: ${String(reason)}`));
}

/** Launch a detached daemon for `cwd` and wait until it answers. */
export async function spawnDaemon(cwd: string): Promise<InstanceInfo> {
  const binPath = resolve(import.meta.dir, '../../bin/mw.ts');
  const child = spawn(process.execPath, [binPath, '__daemon', '--cwd', resolve(cwd)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const info = await getInstanceInfo();
    if (info) return info;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`The MetWatch daemon did not start within ${START_TIMEOUT_MS / 1000}s. See ${daemonLogPath()}`);
}

/** Return the running instance, starting a daemon in `cwd` if there is none. */
export async function ensureInstance(cwd: string): Promise<{ info: InstanceInfo; spawned: boolean }> {
  const info = await getInstanceInfo();
  if (info) return { info, spawned: false };
  return { info: await spawnDaemon(cwd), spawned: true };
}
