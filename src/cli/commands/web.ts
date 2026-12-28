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
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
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

function printRemote(urls: string[], fingerprint: string | null, ownServer: boolean): void {
  console.log('');
  console.log('  MetWatch dashboard — remote access');
  for (const u of urls) console.log(`  ${u}`);
  console.log('');
  console.log('  Sign in with a MetWatch user (manage them with `mw user`).');
  if (fingerprint) {
    console.log('  Self-signed certificate? Browsers warn the first time; check that it matches:');
    console.log(`  SHA-256 ${fingerprint}`);
  }
  console.log('  Remote terminal: mw remote add <name> ' + (urls[0] ?? 'https://<server>:9615'));
  console.log(ownServer
    ? '  Press Ctrl+C to stop the dashboard; managed processes keep running.'
    : '  Served by the daemon: it stays available until `mw daemon stop`.');
  console.log('');
}

async function runCert(regenerate: boolean, json: boolean): Promise<void> {
  const { loadConfig: load } = await import('../../core/config.ts');
  const { loadTls } = await import('../../web/auth/certs.ts');
  const { X509Certificate } = await import('crypto');
  const { config } = load();
  if (config.web.tls && regenerate) fail('web.tls points to your own certificate; --regenerate only replaces the self-signed one.', { json });
  try {
    const tls = loadTls(config.web.tls, { regenerate });
    const x = new X509Certificate(tls.cert);
    const info = {
      source: tls.source === 'configured' ? 'configured' : 'self-signed',
      file: tls.certPath,
      fingerprint: tls.fingerprint,
      validTo: x.validTo,
      names: (x.subjectAltName ?? '').split(', ').map(n => n.replace(/^(DNS|IP Address):/, '')).filter(Boolean),
    };
    if (json) return printJson(info);
    console.log(`[MetWatch] ${info.source === 'configured' ? 'Configured' : tls.source === 'generated' ? 'New self-signed' : 'Self-signed'} certificate: ${info.file}`);
    console.log(`[MetWatch] SHA-256 ${info.fingerprint}`);
    console.log(`[MetWatch] Valid until ${info.validTo}`);
    console.log(`[MetWatch] Names: ${info.names.join(', ')}`);
    if (regenerate) console.log('[MetWatch] Restart the dashboard (or daemon) to use it; remote terminals must accept the new fingerprint.');
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
}

export async function runWeb(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    port:         { type: 'string' },
    'no-open':    { type: 'boolean' },
    'allow-exec': { type: 'boolean' },
    remote:       { type: 'boolean' },
    listen:       { type: 'string' },
    regenerate:   { type: 'boolean' },
    json:         { type: 'boolean' },
  }, HELP_WEB);
  if (values.help) return void console.log(HELP_WEB);
  if (positionals[0] === 'cert') return runCert(values.regenerate === true, values.json === true);
  if (positionals.length > 0) fail(`unknown web action "${positionals[0]}"`, { code: EXIT_USAGE, help: HELP_WEB });

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port must be between 0 and 65535', { code: EXIT_USAGE });

  const { config } = loadConfig();
  try {
    const { info, spawned } = await ensureInstance(process.cwd());
    if (spawned) console.log(`[MetWatch] Started daemon (pid ${info.pid}) so processes keep running after the dashboard closes.`);
    // The daemon already serves the dashboard: hand out its link.
    if (info.webPort && values.port === undefined && !values['allow-exec'] && !values.remote) {
      const res = await requestOne({ type: 'webLink' });
      if (res.type === 'webLink' && res.url) {
        if (res.remote) printRemote(res.urls ?? [res.url], res.fingerprint ?? null, false);
        else printLink(res.url, false);
        if (!values['no-open']) openBrowser(res.remote ? `https://localhost:${info.webPort}/` : res.url);
        return;
      }
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const { startWebServer } = await import('../../web/server.ts');
  const { resolveRemoteAccess } = await import('../../web/access.ts');
  let remote;
  try {
    remote = await resolveRemoteAccess(config.web, {
      ...(values.remote ? { remote: true } : {}),
      ...(values.listen ? { listen: values.listen } : {}),
      // Getting a certificate from Let's Encrypt takes a few seconds; say so.
      log: (message) => console.log(`[MetWatch] ${message}`),
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const start = (p: number) => startWebServer({
    config, version: getVersion(), port: p, allowExec: values['allow-exec'] === true, ...(remote ? { remote } : {}),
  });
  let server;
  try {
    server = await start(port);
  } catch (err) {
    const inUse = err instanceof Error && /in use|EADDRINUSE/i.test(err.message);
    if (!inUse || values.port !== undefined) fail(err instanceof Error ? err.message : String(err));
    server = await start(0);
  }

  if (server.remote) printRemote(server.urls, server.fingerprint, true);
  else printLink(server.url, true);
  if (!values['no-open']) openBrowser(server.remote ? `${server.fingerprint ? 'https' : 'http'}://localhost:${server.port}/` : server.url);

  const shutdown = (): void => {
    server.stop();
    disposeSharedPowerShell();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
