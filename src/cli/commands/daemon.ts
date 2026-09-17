// ---------------------------------------------------------------------------
// CLI command: daemon start | stop | status
// ---------------------------------------------------------------------------

import { resolve } from 'path';
import { HELP_DAEMON } from '../help.ts';
import { EXIT_USAGE, fail, formatSeconds, parseCommandArgs, printJson } from '../output.ts';
import { getInstanceInfo, requestOne } from '../../core/ipc-client.ts';
import { daemonLogPath, spawnDaemon } from '../../core/daemon.ts';

export async function runDaemonCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    cwd:  { type: 'string' },
    json: { type: 'boolean' },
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
      try {
        const info = await spawnDaemon(resolve(values.cwd ?? process.cwd()));
        if (json) return printJson({ running: true, started: true, instance: info, log: daemonLogPath() });
        console.log(`[MetWatch] Daemon started (pid ${info.pid}) in ${info.cwd}`);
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
      return;
    }

    default:
      fail(`unknown daemon action "${action}" (expected start, stop or status)`, { json, code: EXIT_USAGE, help: HELP_DAEMON });
  }
}
