// ---------------------------------------------------------------------------
// CLI command: remote — watch other servers running MetWatch.
//
//   mw remote add <name> <address> [--user <name>] [--viewer] [--fingerprint <sha256>] [--yes]
//   mw remote list [--json]            servers with live status
//   mw remote open <name>              terminal dashboard of that server
//   mw remote remove <name>            forget it (and revoke its token)
//
// The server must run the web dashboard with remote access
// (`mw daemon start --web --remote`).
// ---------------------------------------------------------------------------

import os from 'os';
import { HELP_REMOTE } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { promptHidden, promptLine } from '../prompt.ts';
import {
  discoverCertificate, findRemote, loadRemotes, normalizeServerUrl, obtainToken, remotesPath, request, requestJson, saveRemotes,
  validRemoteName, type SavedRemote,
} from '../../remote/client.ts';
import type { ServerSummary } from '../../web/protocol.ts';

const sameFingerprint = (a: string, b: string): boolean =>
  a.replace(/[^0-9a-f]/gi, '').toLowerCase() === b.replace(/[^0-9a-f]/gi, '').toLowerCase();

export async function runRemote(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    user:        { type: 'string' },
    viewer:      { type: 'boolean' },
    fingerprint: { type: 'string' },
    yes:         { type: 'boolean', short: 'y' },
    json:        { type: 'boolean' },
  }, HELP_REMOTE);
  if (values.help) return void console.log(HELP_REMOTE);
  const json = values.json === true;
  const [action, name, address] = positionals;

  switch (action) {
    case 'add':
      return add(name, address, values, json);
    case 'list':
    case undefined:
      return list(json);
    case 'open': {
      if (!name) fail('missing server name', { json, code: EXIT_USAGE, help: HELP_REMOTE });
      if (!findRemote(name)) fail(`no saved server named "${name}" (see \`mw remote list\`)`, { json });
      if (!process.stdout.isTTY || !process.stdin.isTTY) fail('the terminal dashboard needs an interactive terminal; use `mw remote list --json` in scripts', { json });
      const { main } = await import('../../../index.ts');
      return main([], { remote: name });
    }
    case 'remove': {
      if (!name) fail('missing server name', { json, code: EXIT_USAGE, help: HELP_REMOTE });
      const saved = findRemote(name);
      if (!saved) fail(`no saved server named "${name}"`, { json });
      // Best effort: revoke the token on the server so it can't be reused.
      let revoked = false;
      try {
        revoked = (await request(saved, '/api/tokens/current', { method: 'DELETE' })).ok;
      } catch { /* unreachable server: forget it locally anyway */ }
      saveRemotes(loadRemotes().filter(r => r.name !== saved.name));
      if (json) return printJson({ removed: saved.name, tokenRevoked: revoked });
      console.log(`[MetWatch] Removed "${saved.name}".${revoked ? ' Its token was revoked on the server.' : ' The server was not reachable; revoke the token there with `mw token revoke`.'}`);
      return;
    }
    default:
      fail(`unknown remote action "${action}" (expected add, list, open or remove)`, { json, code: EXIT_USAGE, help: HELP_REMOTE });
  }
}

async function add(
  name: string | undefined,
  address: string | undefined,
  values: { user?: string; viewer?: boolean; fingerprint?: string; yes?: boolean },
  json: boolean,
): Promise<void> {
  if (!name || !address) fail('usage: mw remote add <name> <address>', { json, code: EXIT_USAGE, help: HELP_REMOTE });
  if (!validRemoteName(name)) fail('server names use letters, numbers, dots, dashes or underscores (up to 32)', { json, code: EXIT_USAGE });

  let url: string;
  try {
    url = normalizeServerUrl(address);
  } catch (err) {
    return fail(`invalid address: ${err instanceof Error ? err.message : String(err)}`, { json, code: EXIT_USAGE });
  }
  const interactive = Boolean(process.stdin.isTTY) && !json;

  // 1. Decide how to trust the server's certificate.
  let cert;
  try {
    cert = await discoverCertificate(url);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), { json });
  }
  if (url.startsWith('http://') && !json) {
    console.log('[MetWatch] Warning: plain HTTP — only use this behind a reverse proxy on a private network.');
  }
  if (cert.pem) {
    if (values.fingerprint) {
      if (!sameFingerprint(values.fingerprint, cert.fingerprint!)) {
        fail(`the server's certificate fingerprint is ${cert.fingerprint}, not the one given with --fingerprint. Not connecting.`, { json });
      }
    } else if (values.yes) {
      if (!json) console.log(`[MetWatch] Trusting certificate SHA-256 ${cert.fingerprint} (--yes).`);
    } else if (interactive) {
      console.log(`[MetWatch] ${url} uses a self-signed certificate.`);
      console.log(`[MetWatch] SHA-256 ${cert.fingerprint}`);
      console.log('[MetWatch] Compare it with `mw web cert` on the server.');
      const answer = (await promptLine('Trust this certificate? [y/N] ')).toLowerCase();
      if (answer !== 'y' && answer !== 'yes') fail('not trusted; nothing was saved');
    } else {
      fail(`${url} uses a self-signed certificate (SHA-256 ${cert.fingerprint}). Pass --fingerprint <sha256> (from \`mw web cert\` on the server) to trust it.`, { json });
    }
  }

  // 2. Sign in once to get a token for this computer.
  const username = values.user ?? (interactive ? await promptLine('Username: ') : '');
  if (!username) fail('--user is required when not interactive', { json, code: EXIT_USAGE });
  const password = await promptHidden(`Password for ${username}@${new URL(url).hostname}: `);
  let token;
  try {
    token = await obtainToken(
      { url, cert: cert.pem },
      { username, password, label: `mw remote on ${os.hostname()}`, ...(values.viewer ? { role: 'viewer' as const } : {}) },
    );
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), { json });
  }

  const entry: SavedRemote = {
    name, url, token: token.token, user: token.user, role: token.role,
    cert: cert.pem, fingerprint: cert.fingerprint, addedAt: Date.now(),
  };
  const others = loadRemotes().filter(r => r.name.toLowerCase() !== name.toLowerCase());
  saveRemotes([...others, entry]);

  if (json) return printJson({ name, url, user: entry.user, role: entry.role, fingerprint: entry.fingerprint, file: remotesPath() });
  console.log(`[MetWatch] Saved "${name}" (${url}) as ${entry.user}, ${entry.role === 'admin' ? 'admin' : 'viewer'}.`);
  console.log(`[MetWatch] Open it with: mw remote open ${name}   ·   status of all: mw remote list`);
}

async function list(json: boolean): Promise<void> {
  const remotes = loadRemotes();
  const rows = await Promise.all(remotes.map(async (r) => {
    try {
      const summary = await requestJson<ServerSummary>(r, '/api/summary');
      return { remote: r, summary, error: null as string | null };
    } catch (err) {
      return { remote: r, summary: null, error: err instanceof Error ? err.message : String(err) };
    }
  }));

  if (json) {
    return printJson(rows.map(({ remote: r, summary, error }) => ({
      name: r.name, url: r.url, user: r.user, role: r.role, online: summary !== null, ...(summary ? { summary } : { error }),
    })));
  }
  if (remotes.length === 0) {
    console.log('[MetWatch] No saved servers. Add one with: mw remote add <name> https://<server>:9615');
    return;
  }
  const pct = (v: number | null): string => (v === null ? '—' : `${Math.round(v)}%`);
  console.log('NAME          STATUS    CPU   MEM   DISK  PROCESSES              ALERTS  URL');
  for (const { remote: r, summary: s, error } of rows) {
    if (!s) {
      console.log(`${r.name.padEnd(14)}${'offline'.padEnd(10)}${''.padEnd(52)}${r.url}`);
      console.log(`              ${error}`);
      continue;
    }
    const procs = `${s.processes.running}/${s.processes.total} running${s.processes.crashed ? `, ${s.processes.crashed} crashed` : ''}`;
    console.log(`${r.name.padEnd(14)}${'online'.padEnd(10)}${pct(s.cpu).padEnd(6)}${pct(s.memory).padEnd(6)}${pct(s.disk).padEnd(6)}${procs.padEnd(23)}${String(s.alertsLastHour).padEnd(8)}${r.url}`);
  }
}
