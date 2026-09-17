// ---------------------------------------------------------------------------
// CLI command: daemon start | stop | status
// ---------------------------------------------------------------------------

import { resolve } from 'path';
import { HELP_DAEMON } from '../help.ts';
import { EXIT_USAGE, fail, formatSeconds, parseCommandArgs, printJson } from '../output.ts';
import { getInstanceInfo, requestOne } from '../../core/ipc-client.ts';
import { daemonLogPath, spawnDaemon } from '../../core/daemon.ts';
import type { InstanceInfo } from '../../core/ipc.ts';

/** The web server starts right after the daemon answers; give it a moment to report its port. */
async function waitForWeb(info: InstanceInfo, expected: boolean): Promise<InstanceInfo> {
  if (!expected) return info;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const current = await getInstanceInfo();
    if (current?.webPort) return current;
    await new Promise(r => setTimeout(r, 150));
  }
  return info;
}

export async function runDaemonCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    cwd:       { type: 'string' },
    json:      { type: 'boolean' },
    web:       { type: 'boolean' },
    port:      { type: 'string' },
    resurrect: { type: 'boolean' },
    remote:    { type: 'boolean' },
    listen:    { type: 'string' },
  }, HELP_DAEMON);
  if (values.help) return void console.log(HELP_DAEMON);

  const json = values.json === true;
  const [action] = positionals;
  const running = await getInstanceInfo();

  switch (action) {
    case 'start': {
      if (running) {
        const msg = running.mode === 'daemon'
          ? `a daemon is already running (pid ${running.pid})`
          : `a MetWatch dashboard (pid ${running.pid}) owns the managed processes; quit it first`;
        if (running.mode === 'daemon' && json) return printJson({ running: true, started: false, instance: running });
        fail(msg, { json });
      }
      const port = values.port === undefined ? undefined : Number(values.port);
      if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port <= 65535)) {
        fail('--port must be between 0 and 65535', { json, code: EXIT_USAGE });
      }
      try {
        const info = await spawnDaemon(resolve(values.cwd ?? process.cwd()), {
          ...(values.web ? { web: true } : {}),
          ...(port !== undefined ? { webPort: port } : {}),
          ...(values.resurrect ? { resurrect: true } : {}),
          ...(values.remote ? { remote: true } : {}),
          ...(values.listen ? { listen: values.listen } : {}),
        });
        const withWeb = await waitForWeb(info, values.web === true);
        if (json) return printJson({ running: true, started: true, instance: withWeb, log: daemonLogPath() });
        console.log(`[MetWatch] Daemon started (pid ${info.pid}) in ${info.cwd}`);
        if (withWeb.webPort) console.log(withWeb.webRemote
          ? `[MetWatch] Web dashboard for remote sign-in on port ${withWeb.webPort} — addresses with \`mw web\``
          : `[MetWatch] Web dashboard on 127.0.0.1:${withWeb.webPort} — open it with \`mw web\``);
        else if (values.web) console.log(`[MetWatch] The web dashboard did not start; see ${daemonLogPath()}`);
        console.log(`[MetWatch] Log: ${daemonLogPath()}`);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err), { json });
      }
      return;
    }

    case 'stop': {
      if (!running) {
        if (json) return printJson({ running: false, stopped: false });
        console.log('[MetWatch] No daemon is running.');
        return;
      }
      if (running.mode !== 'daemon') fail(`the running instance is a dashboard (pid ${running.pid}); quit it with q`, { json });
      try {
        await requestOne({ type: 'shutdown' });
        if (json) return printJson({ running: false, stopped: true, pid: running.pid });
        console.log(`[MetWatch] Daemon (pid ${running.pid}) is shutting down and stopping its processes.`);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err), { json });
      }
      return;
    }

    case 'status':
    case undefined: {
      if (json) return printJson({ running: running !== null, instance: running, log: daemonLogPath() });
      if (!running) {
        console.log('[MetWatch] No instance is running.');
        return;
      }
      console.log(`[MetWatch] ${running.mode} running · pid ${running.pid} · v${running.version} · up ${formatSeconds((Date.now() - running.startedAt) / 1000)} · cwd ${running.cwd}`);
      if (running.webPort) console.log(running.webRemote
        ? `[MetWatch] Web dashboard for remote sign-in on port ${running.webPort} — addresses with \`mw web\``
        : `[MetWatch] Web dashboard on 127.0.0.1:${running.webPort} — open it with \`mw web\``);
      return;
    }

    default:
      fail(`unknown daemon action "${action}" (expected start, stop or status)`, { json, code: EXIT_USAGE, help: HELP_DAEMON });
  }
}
