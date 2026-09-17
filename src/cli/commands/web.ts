// ---------------------------------------------------------------------------
// CLI command: web — local web dashboard.
//
// Attaches to the running MetWatch instance (starting the daemon if needed),
// serves the dashboard on 127.0.0.1 and opens it with a one-time token.
// Ctrl+C stops the dashboard; managed processes keep running in the daemon.
// ---------------------------------------------------------------------------

import { spawn } from 'child_process';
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

export async function runWeb(argv: string[]): Promise<void> {
  const { values } = parseCommandArgs(argv, {
    port:      { type: 'string' },
    'no-open': { type: 'boolean' },
  }, HELP_WEB);
  if (values.help) return void console.log(HELP_WEB);

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port must be between 0 and 65535', { code: EXIT_USAGE });

  const { config } = loadConfig();
  try {
    const { info, spawned } = await ensureInstance(process.cwd());
    if (spawned) console.log(`[MetWatch] Started daemon (pid ${info.pid}) so processes keep running after the dashboard closes.`);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const { startWebServer } = await import('../../web/server.ts');
  let server;
  try {
    server = await startWebServer({ config, version: getVersion(), port });
  } catch (err) {
    const inUse = err instanceof Error && /in use|EADDRINUSE/i.test(err.message);
    if (!inUse || values.port !== undefined) fail(err instanceof Error ? err.message : String(err));
    server = await startWebServer({ config, version: getVersion(), port: 0 });
  }

  console.log('');
  console.log('  MetWatch dashboard');
  console.log(`  ${server.url}`);
  console.log('');
  console.log('  Local only (127.0.0.1). The link contains a one-time session token — do not share it.');
  console.log('  Press Ctrl+C to stop the dashboard; managed processes keep running.');
  console.log('');
  if (!values['no-open']) openBrowser(server.url);

  const shutdown = (): void => {
    server.stop();
    disposeSharedPowerShell();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
