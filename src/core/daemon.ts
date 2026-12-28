// ---------------------------------------------------------------------------
// Daemon — headless host that keeps managed processes running without a TUI.
//
//   mw daemon start           → spawnDaemon(): detached `mw __daemon --cwd <dir>`
//     --web                   also serve the web dashboard (config: web.enabled)
//     --resurrect             also start the processes saved with `mw save`
//   mw start app.ts --detach  → ensureInstance() then an IPC `start`
//   mw daemon stop            → IPC `shutdown`
//
// The daemon polls nothing on its own: system metrics are only collected when
// a client asks for a snapshot, and runtime inspectors only for processes
// started with inspect. Errors go to a per-user log file in the temp dir.
// ---------------------------------------------------------------------------

import os from 'os';
import { appendFileSync, existsSync } from 'fs';
import { spawn } from 'child_process';
import { createPoller, type PollerHandle } from './poller.ts';
import type { WebServerHandle } from '../web/server.ts';

/** How often a daemon checks whether its Let's Encrypt certificate needs renewing. */
const RENEWAL_CHECK_MS = 24 * 60 * 60 * 1000;
import { join, resolve } from 'path';
import { bus } from './event-bus.ts';
import { loadConfig } from './config.ts';
import { createHost } from './host.ts';
import { getInstanceInfo } from './ipc-client.ts';
import { safeUserName, type InstanceInfo } from './ipc.ts';
import { disposeSharedPowerShell } from '../services/powershell.ts';
import { loadSavedProcesses, mergeDefs } from './saved.ts';

export interface DaemonOptions {
  /** Serve the web dashboard; undefined follows the config (web.enabled). */
  web?:       boolean;
  webPort?:   number;
  resurrect?: boolean;
  /** Serve the dashboard for remote sign-in (web.remote); undefined follows the config. */
  remote?:    boolean;
  listen?:    string;
}

/** `__daemon` arguments for these options. Exported for tests and startup entries. */
export function daemonArgs(cwd: string, opts: DaemonOptions = {}): string[] {
  const args = ['__daemon', '--cwd', cwd];
  if (opts.web) args.push('--web');
  if (opts.webPort !== undefined) args.push('--web-port', String(opts.webPort));
  if (opts.resurrect) args.push('--resurrect');
  if (opts.remote) args.push('--remote');
  if (opts.listen) args.push('--listen', opts.listen);
  return args;
}

/** Parse `__daemon` arguments. Exported for tests. */
export function parseDaemonArgs(argv: string[]): { cwd: string } & DaemonOptions {
  const at = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const port = at('--web-port');
  return {
    cwd: at('--cwd') ?? process.cwd(),
    ...(argv.includes('--web') ? { web: true } : {}),
    ...(port !== undefined && /^\d+$/.test(port) ? { webPort: Number(port) } : {}),
    ...(argv.includes('--resurrect') ? { resurrect: true } : {}),
    ...(argv.includes('--remote') ? { remote: true } : {}),
    ...(at('--listen') ? { listen: at('--listen')! } : {}),
  };
}

const START_TIMEOUT_MS = 8_000;

/** Absolute path of the CLI entry point (bin/mw.ts) when running from source. */
export function mwScriptPath(): string {
  return resolve(import.meta.dir, '../../bin/mw.ts');
}

/**
 * How to run MetWatch again (daemon, startup entries): the compiled binary on
 * its own, or Bun plus bin/mw.ts when running from source.
 */
export function selfCommand(): { exec: string; args: string[] } {
  const script = mwScriptPath();
  return existsSync(script) ? { exec: process.execPath, args: [script] } : { exec: process.execPath, args: [] };
}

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
export async function runDaemon(opts: { cwd: string; version: string } & DaemonOptions): Promise<void> {
  process.chdir(opts.cwd);
  const { config, warnings } = loadConfig();
  for (const w of warnings) log(`config: ${w}`);
  const saved = loadSavedProcesses();
  for (const w of saved.warnings) log(`saved processes: ${w}`);

  bus.on('app:error', ({ source, error }) => log(`error [${source}]: ${error.message}`));

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutting down');
    renewal?.stop();
    web?.stop();
    host.stop();
    disposeSharedPowerShell();
    // Give children a moment to receive SIGTERM before exiting.
    setTimeout(() => process.exit(0), 500);
  };

  let web: WebServerHandle | null = null;
  const host = await createHost({
    config,
    defs: opts.resurrect ? mergeDefs(config.managedProcesses, saved.defs) : config.managedProcesses,
    known: saved.defs,
    retentionDays: config.history.retentionDays,
    mode: 'daemon',
    version: opts.version,
    onShutdown: shutdown,
  });

  if (!host.ipc) {
    // Not a failure: startup entries (systemd, launchd) must not restart-loop
    // when a daemon is already running.
    log('another MetWatch instance already owns the IPC endpoint; exiting');
    host.stop();
    process.exit(0);
  }

  log(`started (pid ${process.pid}, cwd ${process.cwd()}${opts.resurrect ? `, restored ${saved.defs.length} saved process(es)` : ''})`);

  let renewal: PollerHandle | null = null;
  if (opts.web ?? config.web.enabled) {
    const port = opts.webPort ?? config.web.port;
    try {
      const { startWebServer } = await import('../web/server.ts');
      const { resolveRemoteAccess } = await import('../web/access.ts');
      const remote = await resolveRemoteAccess(config.web, {
        ...(opts.remote !== undefined ? { remote: opts.remote } : {}),
        ...(opts.listen !== undefined ? { listen: opts.listen } : {}),
        log: (message) => log(`web: ${message}`),
      });
      const start = (p: number) => startWebServer({ config, version: opts.version, port: p, host, allowExec: config.web.allowExec, ...(remote ? { remote } : {}) });
      const server = await start(port).catch(async (err: unknown) => {
        if (!(err instanceof Error && /in use|EADDRINUSE/i.test(err.message))) throw err;
        log(`web: port ${port} is in use; using a free port`);
        return start(0);
      });
      web = server;
      host.setWeb({ url: server.url, urls: server.urls, port: server.port, remote: server.remote, fingerprint: server.fingerprint });
      log(server.remote
        ? `web dashboard for remote sign-in on ${server.urls.join(', ')}${server.fingerprint ? ` (certificate SHA-256 ${server.fingerprint})` : ''}`
        : `web dashboard on 127.0.0.1:${server.port} (run \`mw web\` for the link)`);

      // A Let's Encrypt certificate lasts 90 days, so a long-lived daemon has
      // to renew it: check once a day and restart the listener only when a new
      // certificate actually arrived.
      if (remote && config.web.acme) {
        const acmeConfig = config.web.acme;
        renewal = createPoller({
          intervalMs: RENEWAL_CHECK_MS,
          initialDelayMs: RENEWAL_CHECK_MS,
          task: async () => {
            const { ensureCertificate } = await import('../web/auth/acme.ts');
            const current = web?.fingerprint ?? null;
            const next = await ensureCertificate(acmeConfig, { log: (m) => log(`web: ${m}`) });
            const { certFingerprint } = await import('../web/auth/certs.ts');
            if (certFingerprint(next.cert) === current) return;
            log('web: certificate renewed; restarting the dashboard listener');
            const listenPort = web?.port ?? port;
            web?.stop();
            web = await startWebServer({
              config, version: opts.version, port: listenPort, host, allowExec: config.web.allowExec,
              remote: { ...remote, tls: { cert: next.cert, key: next.key, fingerprint: certFingerprint(next.cert), source: 'acme', certPath: `acme:${acmeConfig.domains[0]}` } },
            });
            host.setWeb({ url: web.url, urls: web.urls, port: web.port, remote: web.remote, fingerprint: web.fingerprint });
          },
        });
        renewal.start();
      }
    } catch (err) {
      log(`web: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack ?? err.message}`));
  process.on('unhandledRejection', (reason) => log(`unhandledRejection: ${String(reason)}`));
}

/** Launch a detached daemon for `cwd` and wait until it answers. */
export async function spawnDaemon(cwd: string, opts: DaemonOptions = {}): Promise<InstanceInfo> {
  const self = selfCommand();
  const child = spawn(self.exec, [...self.args, ...daemonArgs(resolve(cwd), opts)], {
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
