// ---------------------------------------------------------------------------
// CLI command: web — local web dashboard.
//
// Attaches to the running MetWatch instance (starting the daemon if needed),
// serves the dashboard on 127.0.0.1 and opens it with a one-time token.
// Ctrl+C stops the dashboard; managed processes keep running in the daemon.
// ---------------------------------------------------------------------------

import os from 'os';
import { spawn } from 'child_process';
import { requestOne } from '../../core/ipc-client.ts';
import { HELP_WEB } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs } from '../output.ts';
import { loadConfig } from '../../core/config.ts';
import { ensureInstance } from '../../core/daemon.ts';
import { disposeSharedPowerShell } from '../../services/powershell.ts';
import { getVersion } from '../../utils/version.ts';

const DEFAULT_PORT = 9615;

function openBrowser(url: string): void {
  // The token is base64url, so the URL contains no shell metacharacters.
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Printing the URL is enough.
  }
}

function printLink(url: string, ownServer: boolean): void {
  const port = new URL(url).port;
  console.log('');
  console.log('  MetWatch dashboard');
  console.log(`  ${url}`);
  console.log('');
  console.log('  Local only (127.0.0.1). The link contains a private session token — do not share it.');
  if (process.env['SSH_CONNECTION']) {
    console.log(`  Over SSH? On your computer run:  ssh -N -L ${port}:127.0.0.1:${port} ${os.userInfo().username}@<this server>`);
    console.log('  then open the link above there.');
  }
  console.log(ownServer
    ? '  Press Ctrl+C to stop the dashboard; managed processes keep running.'
    : '  Served by the daemon: it stays available until `mw daemon stop`.');
  console.log('');
}

export async function runWeb(argv: string[]): Promise<void> {
  const { values } = parseCommandArgs(argv, {
    port:         { type: 'string' },
    'no-open':    { type: 'boolean' },
    'allow-exec': { type: 'boolean' },
  }, HELP_WEB);
  if (values.help) return void console.log(HELP_WEB);

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port must be between 0 and 65535', { code: EXIT_USAGE });

  const { config } = loadConfig();
  try {
    const { info, spawned } = await ensureInstance(process.cwd());
    if (spawned) console.log(`[MetWatch] Started daemon (pid ${info.pid}) so processes keep running after the dashboard closes.`);
    // The daemon already serves the dashboard: hand out its link.
    if (info.webPort && values.port === undefined && !values['allow-exec']) {
      const res = await requestOne({ type: 'webLink' });
      if (res.type === 'webLink' && res.url) {
        printLink(res.url, false);
        if (!values['no-open']) openBrowser(res.url);
        return;
      }
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const { startWebServer } = await import('../../web/server.ts');
  let server;
  try {
    server = await startWebServer({ config, version: getVersion(), port, allowExec: values['allow-exec'] === true });
  } catch (err) {
    const inUse = err instanceof Error && /in use|EADDRINUSE/i.test(err.message);
    if (!inUse || values.port !== undefined) fail(err instanceof Error ? err.message : String(err));
    server = await startWebServer({ config, version: getVersion(), port: 0, allowExec: values['allow-exec'] === true });
  }

  printLink(server.url, true);
  if (!values['no-open']) openBrowser(server.url);

  const shutdown = (): void => {
    server.stop();
    disposeSharedPowerShell();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
