// Remote access: certificates, accounts, sessions, throttling, roles, and an
// HTTPS server exercised end to end with a pinned certificate.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { X509Certificate, createPrivateKey, scryptSync } from 'crypto';
import { generateSelfSignedCert, integer, certFingerprint } from '../src/web/auth/certs.ts';
import { createAccountStore, hashPassword, verifyPassword } from '../src/web/auth/accounts.ts';
import { createLoginThrottle, createSessionStore } from '../src/web/auth/sessions.ts';
import { formatAudit } from '../src/web/auth/audit.ts';
import { resolveRemoteAccess } from '../src/web/access.ts';
import { viewerAllowed, startWebServer, type WebServerHandle } from '../src/web/server.ts';
import { createHost, type HostHandle } from '../src/core/host.ts';
import { resolveConfig } from '../src/core/config.ts';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'mw-remote-'));

describe('self-signed certificate', () => {
  test('valid X.509 covering names and IPs, key matches', () => {
    const g = generateSelfSignedCert(['localhost', '127.0.0.1', 'srv.example', '2001:db8::1'], { days: 30 });
    const x = new X509Certificate(g.cert);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(x.checkPrivateKey(createPrivateKey(g.key))).toBe(true);
    expect(x.checkHost('srv.example')).toBe('srv.example');
    expect(x.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(x.checkIP('2001:db8::1')).toBe('2001:db8::1');
    expect(x.checkHost('other.example')).toBeUndefined();
    expect(certFingerprint(g.cert)).toBe(g.fingerprint);
    expect(g.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });
});

describe('accounts', () => {
  test('passwords are hashed with argon2id and verified', () => {
    const h = hashPassword('correct horse battery');
    expect(h).toStartWith('$argon2id$');
    expect(h).not.toContain('correct');
    expect(verifyPassword('correct horse battery', h)).toBe(true);
    expect(verifyPassword('wrong', h)).toBe(false);
    expect(verifyPassword('x', 'garbage')).toBe(false);
  });

  test('hashes from older versions keep working and are upgraded on sign-in', () => {
    const path = join(tmp(), 'accounts.json');
    // scrypt hash of "old-password-1", as written before argon2id.
    const salt = Buffer.from('0123456789abcdef');
    const legacy = `scrypt$16384$8$1$${salt.toString('base64url')}$${scryptSync('old-password-1', salt, 32, { N: 16384, r: 8, p: 1 }).toString('base64url')}`;
    writeFileSync(path, JSON.stringify({ version: 1, users: [{ name: 'ana', role: 'admin', password: legacy, createdAt: 1 }], tokens: [] }));
    const store = createAccountStore(path);
    expect(verifyPassword('old-password-1', legacy)).toBe(true);
    expect(store.login('ana', 'nope')).toBeNull();
    expect(store.login('ana', 'old-password-1')).toMatchObject({ user: 'ana', role: 'admin' });
    expect(JSON.parse(readFileSync(path, 'utf-8')).users[0].password).toStartWith('$argon2id$');
    expect(store.login('ana', 'old-password-1')).toMatchObject({ user: 'ana' });
  });

  test('users, roles and tokens', () => {
    const path = join(tmp(), 'accounts.json');
    const store = createAccountStore(path);
    expect(store.hasUsers()).toBe(false);
    store.addUser('Ana', 'a-long-password', 'admin');
    store.addUser('bob', 'another-password', 'viewer');
    expect(() => store.addUser('ana', 'x-long-password', 'admin')).toThrow('already exists');
    expect(() => store.addUser('carl', 'short', 'viewer')).toThrow('at least');
    expect(() => store.addUser('bad name!', 'long-enough-pw', 'viewer')).toThrow('Usernames');

    expect(store.login('ANA', 'a-long-password')).toEqual({ user: 'ana', role: 'admin', via: 'session' });
    expect(store.login('ana', 'nope')).toBeNull();
    expect(store.login('ghost', 'whatever-long')).toBeNull();

    const { token, record } = store.createToken('ana', 'laptop', 'viewer');
    expect(token).toStartWith('mwt_');
    expect(readFileSync(path, 'utf-8')).not.toContain(token);
    expect(store.checkToken(token)).toEqual({ user: 'ana', role: 'viewer', via: 'token', tokenId: record.id });
    expect(store.checkToken('mwt_forged')).toBeNull();

    // A viewer can't mint an admin token; demoting a user demotes their tokens.
    expect(store.createToken('bob', 'x', 'admin').record.role).toBe('viewer');
    const adminToken = store.createToken('ana', 'ci').token;
    store.setRole('ana', 'viewer');
    expect(store.checkToken(adminToken)?.role).toBe('viewer');

    // A second store (another process, e.g. `mw user`) sees changes; removal revokes tokens.
    createAccountStore(path).removeUser('ana');
    expect(store.checkToken(token)).toBeNull();
    expect(store.roleOf('ana')).toBeNull();
    expect(store.revokeToken('nope')).toBe(0);
  });
});

describe('sessions and throttling', () => {
  test('sessions expire when idle', () => {
    const clock = { t: 0 };
    const sessions = createSessionStore(() => clock.t);
    const id = sessions.create('ana');
    expect(sessions.get(id)).toBe('ana');
    clock.t += 11 * 60 * 60_000;
    expect(sessions.get(id)).toBe('ana');
    clock.t += 13 * 60 * 60_000;
    expect(sessions.get(id)).toBeNull();
    const other = sessions.create('bob');
    sessions.destroyUser('bob');
    expect(sessions.get(other)).toBeNull();
  });

  test('five failures lock the address and the username for a while', () => {
    const clock = { t: 0 };
    const throttle = createLoginThrottle(() => clock.t);
    for (let i = 0; i < 5; i++) {
      expect(throttle.retryAfter('1.1.1.1', 'ana')).toBe(0);
      throttle.failed('1.1.1.1', 'ana');
    }
    expect(throttle.retryAfter('1.1.1.1', 'bob')).toBeGreaterThan(0);
    expect(throttle.retryAfter('2.2.2.2', 'ANA')).toBeGreaterThan(0);
    expect(throttle.retryAfter('2.2.2.2', 'bob')).toBe(0);
    clock.t += 16 * 60_000;
    expect(throttle.retryAfter('1.1.1.1', 'ana')).toBe(0);
  });
});

describe('rules', () => {
  test('viewers can only read', () => {
    expect(viewerAllowed('GET', '/api/state')).toBe(true);
    expect(viewerAllowed('GET', '/api/logs')).toBe(true);
    expect(viewerAllowed('GET', '/api/alerts')).toBe(false);
    expect(viewerAllowed('GET', '/api/configured')).toBe(false);
    expect(viewerAllowed('POST', '/api/processes/api/restart')).toBe(false);
    expect(viewerAllowed('PUT', '/api/alerts')).toBe(false);
    expect(viewerAllowed('POST', '/api/logout')).toBe(true);
  });

  test('audit lines are single-line and never forge entries', () => {
    const line = formatAudit({ user: 'ana\nok user=root', address: '10.0.0.1', action: 'POST /api/x', target: 'a"b', ok: false }, new Date(0));
    expect(line.trimEnd().split('\n')).toHaveLength(1);
    expect(line).toStartWith('1970-01-01T00:00:00.000Z denied user=ana ok user=root');
  });

  test('remote access refuses unsafe or incomplete setups', async () => {
    const prev = process.env['METWATCH_HOME'];
    process.env['METWATCH_HOME'] = tmp();
    try {
      const web = resolveConfig({}).config.web;
      expect(await resolveRemoteAccess(web)).toBeNull();
      expect(resolveRemoteAccess(web, { remote: true })).rejects.toThrow('at least one user');
      expect(resolveRemoteAccess({ ...web, https: false }, { remote: true })).rejects.toThrow('reverse proxy');
      expect(resolveRemoteAccess(web, { remote: true, listen: 'my-host' })).rejects.toThrow('IP address');
    } finally {
      if (prev === undefined) delete process.env['METWATCH_HOME'];
      else process.env['METWATCH_HOME'] = prev;
    }
  });
});

describe('remote dashboard over HTTPS', () => {
  const home = tmp();
  const prevHome = process.env['METWATCH_HOME'];
  let host: HostHandle;
  let web: WebServerHandle;
  let base: string;
  let cert: string;
  let accounts: ReturnType<typeof createAccountStore>;

  beforeAll(async () => {
    process.env['METWATCH_HOME'] = home;
    const { config } = resolveConfig({ integrations: { pm2: false, docker: false } });
    host = await createHost({
      config, defs: [], mode: 'daemon', version: 'test', store: null,
      endpoint: process.platform === 'win32' ? `\\\\.\\pipe\\mw-remote-test-${process.pid}` : join(home, 'ipc.sock'),
    });
    accounts = createAccountStore(join(home, 'accounts.json'));
    accounts.addUser('ana', 'admin-password-1', 'admin');
    accounts.addUser('vic', 'viewer-password-1', 'viewer');
    const g = generateSelfSignedCert(['localhost', '127.0.0.1']);
    cert = g.cert;
    web = await startWebServer({
      config, version: 'test', port: 0, host,
      remote: { listen: '127.0.0.1', tls: { ...g, source: 'generated', certPath: 'mem' }, trustProxy: false, accounts },
    });
    base = `https://127.0.0.1:${web.port}`;
  }, 30_000);

  afterAll(() => {
    web?.stop();
    host?.stop();
    if (prevHome === undefined) delete process.env['METWATCH_HOME'];
    else process.env['METWATCH_HOME'] = prevHome;
  });

  const call = (path: string, init: RequestInit & { cookie?: string; bearer?: string; origin?: string } = {}) => {
    const headers: Record<string, string> = { accept: 'application/json', ...(init.headers as Record<string, string> ?? {}) };
    if (init.cookie) headers['cookie'] = init.cookie;
    if (init.bearer) headers['authorization'] = `Bearer ${init.bearer}`;
    if (init.origin) headers['origin'] = init.origin;
    return fetch(`${base}${path}`, { ...init, headers, tls: { ca: cert } } as RequestInit);
  };
  const login = (username: string, password: string, origin?: string) => call('/api/login', {
    method: 'POST', body: JSON.stringify({ username, password }), headers: { 'content-type': 'application/json' }, ...(origin ? { origin } : {}),
  });
  const cookieOf = (res: Response): string => (res.headers.get('set-cookie') ?? '').split(';')[0]!;

  test('the certificate verifies when pinned, and plain fetch is refused', async () => {
    expect(web.fingerprint).toBe(certFingerprint(cert));
    expect((await call('/api/tls-certificate')).status).toBe(200);
    await expect(fetch(`${base}/api/me`)).rejects.toThrow();
  });

  test('nothing is readable without signing in', async () => {
    const res = await call('/api/state');
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ login: true });
    expect((await call('/app')).status).toBe(200);
  });

  test('admin session: secure cookie, full access, cross-site requests refused', async () => {
    const res = await login('ana', 'admin-password-1');
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    const cookie = cookieOf(res);

    expect(await (await call('/api/me', { cookie })).json()).toEqual({ user: 'ana', role: 'admin', via: 'session', remote: true });
    expect((await call('/api/alerts', { cookie })).status).toBe(200);
    const summary = await (await call('/api/summary', { cookie })).json() as { processes: { total: number } };
    expect(summary.processes.total).toBe(0);
    expect((await call('/api/processes/none/restart', { method: 'POST', cookie })).status).toBe(409);
    expect((await call('/api/processes/none/restart', { method: 'POST', cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect((await call('/api/state', { cookie, origin: base })).status).toBe(200);

    const out = await call('/api/logout', { method: 'POST', cookie });
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await call('/api/me', { cookie })).status).toBe(401);
  });

  test('viewer can look but not change anything', async () => {
    const cookie = cookieOf(await login('vic', 'viewer-password-1'));
    expect((await call('/api/state', { cookie })).status).toBe(200);
    expect((await call('/api/logs?name=all', { cookie })).status).toBe(200);
    expect((await call('/api/alerts', { cookie })).status).toBe(403);
    expect((await call('/api/processes/x/stop', { method: 'POST', cookie })).status).toBe(403);
    expect((await call('/api/alerts', { method: 'PUT', cookie, body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(403);
    const audit = readFileSync(join(home, 'audit.log'), 'utf-8');
    expect(audit).toContain('denied user=vic');
    expect(audit).toContain('ok user=ana from=');
  });

  test('tokens from credentials work for API and WebSocket, capped by role', async () => {
    const res = await call('/api/tokens', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'vic', password: 'viewer-password-1', name: 'laptop', role: 'admin' }),
    });
    expect(res.status).toBe(200);
    const { token, role } = await res.json() as { token: string; role: string };
    expect(role).toBe('viewer');
    expect((await call('/api/summary', { bearer: token })).status).toBe(200);
    expect((await call('/api/processes/x/stop', { method: 'POST', bearer: token })).status).toBe(403);
    expect((await call('/api/summary', { bearer: 'mwt_forged' })).status).toBe(401);

    const first = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${web.port}/ws`, { headers: { authorization: `Bearer ${token}` }, tls: { ca: cert } } as unknown as string[]);
      const timer = setTimeout(() => resolve('timeout'), 5000);
      ws.onmessage = (e) => { clearTimeout(timer); resolve(JSON.parse(String(e.data)).type); ws.close(); };
      ws.onerror = () => { clearTimeout(timer); resolve('error'); };
    });
    expect(first).toBe('init');

    const refused = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${web.port}/ws`, { tls: { ca: cert } } as unknown as string[]);
      const timer = setTimeout(() => resolve('timeout'), 5000);
      ws.onmessage = () => { clearTimeout(timer); resolve('message'); };
      ws.onerror = () => { clearTimeout(timer); resolve('refused'); };
      ws.onclose = () => { clearTimeout(timer); resolve('refused'); };
    });
    expect(refused).toBe('refused');

    // A token can revoke itself (used by `mw remote remove`), and then stops working.
    expect((await call('/api/tokens/current', { method: 'DELETE', bearer: token })).status).toBe(200);
    expect((await call('/api/summary', { bearer: token })).status).toBe(401);
  });

  test('repeated wrong passwords lock sign-in for that user', async () => {
    for (let i = 0; i < 5; i++) expect((await login('ana', `wrong-${i}-password`)).status).toBe(401);
    const locked = await login('ana', 'admin-password-1');
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('remote client', () => {
  test('server addresses default to https and port 9615', async () => {
    const { normalizeServerUrl, validRemoteName } = await import('../src/remote/client.ts');
    expect(normalizeServerUrl('srv')).toBe('https://srv:9615');
    expect(normalizeServerUrl('10.0.0.5:9700')).toBe('https://10.0.0.5:9700');
    expect(normalizeServerUrl('https://metwatch.example.com/')).toBe('https://metwatch.example.com');
    expect(normalizeServerUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(() => normalizeServerUrl('ftp://x')).toThrow();
    expect(validRemoteName('prod-1')).toBe(true);
    expect(validRemoteName('../etc')).toBe(false);
  });

  test('saved servers round-trip privately; pinned certs skip hostname checks only when pinned', async () => {
    const { loadRemotes, saveRemotes, findRemote, tlsOptions } = await import('../src/remote/client.ts');
    const path = join(tmp(), 'remotes.json');
    const entry = { name: 'Prod', url: 'https://a:9615', token: 'mwt_x', user: 'ana', role: 'admin' as const, cert: 'PEM', fingerprint: 'AA', addedAt: 1 };
    saveRemotes([entry], path);
    expect(loadRemotes(path)).toEqual([entry]);
    expect(findRemote('prod', path)?.name).toBe('Prod');
    expect(tlsOptions({ cert: 'PEM' })).toMatchObject({ ca: 'PEM' });
    expect(tlsOptions({ cert: null })).toEqual({});
  });

  test('status changes become the managed events the TUI listens to', async () => {
    const { managedTransitions } = await import('../src/remote/tui-source.ts');
    const base = { name: 'api', command: 'node', args: [], autoRestart: true, pid: 1, status: 'running' as const, restarts: 0, startedAt: 1, exitCode: null };
    const names = (prev: typeof base | undefined, next: object) => managedTransitions(prev as never, { ...base, ...next } as never).map(t => t.name);
    expect(names(undefined, {})).toEqual(['managed:started']);
    expect(names(base, {})).toEqual([]);
    expect(names(base, { pid: 2, restarts: 1 })).toEqual(['managed:restarted']);
    expect(names(base, { status: 'crashed', pid: null, exitCode: 1 })).toEqual(['managed:crashed']);
    expect(names(base, { status: 'stopped', pid: null })).toEqual(['managed:stopped']);
    expect(names({ ...base, status: 'stopped' as never, pid: null as never }, { pid: 3 })).toEqual(['managed:started']);
  });
});

describe('linux data', () => {
  test('disk metrics skip snap images, container layers and virtual mounts', async () => {
    const { isRelevantMount } = await import('../src/services/disk.service.ts');
    expect(isRelevantMount({ type: 'ext4', mount: '/', size: 100 })).toBe(true);
    expect(isRelevantMount({ type: 'xfs', mount: '/data', size: 100 })).toBe(true);
    expect(isRelevantMount({ type: 'NTFS', mount: 'C:', size: 100 })).toBe(true);
    expect(isRelevantMount({ type: 'fuse.snapfuse', mount: '/snap/core22/1908', size: 100 })).toBe(false);
    expect(isRelevantMount({ type: 'squashfs', mount: '/snap/bare/5', size: 100 })).toBe(false);
    expect(isRelevantMount({ type: 'overlay', mount: '/var/lib/docker/overlay2/x/merged', size: 100 })).toBe(false);
    expect(isRelevantMount({ type: '9p', mount: '/usr/lib/wsl/drivers', size: 100 })).toBe(false);
    expect(isRelevantMount({ type: 'tmpfs', mount: '/run/user/1000', size: 100 })).toBe(false);
    expect(isRelevantMount({ type: 'ext4', mount: '/boot', size: 0 })).toBe(false);
  });
});

describe('prometheus metrics', () => {
  test('exposition has help/type lines, labels and no broken values', async () => {
    const { renderMetrics, METRICS_CONTENT_TYPE } = await import('../src/web/metrics.ts');
    const text = renderMetrics({
      version: '1.2.3',
      hostname: 'srv"1',
      now: 1_000_000,
      system: {
        cpu: { usage: 12.5, coreCount: 8 } as never,
        memory: { used: 1024, total: 4096 } as never,
        disk: { mounts: [{ mount: '/', used: 10, total: 100, percent: 10 }] } as never,
        network: { totalRxBytesPerSec: 500, totalTxBytesPerSec: 250 } as never,
      },
      processes: [
        { name: 'api', source: 'metwatch', status: 'running', restarts: 2, startedAt: 940_000, usage: { cpu: 1.5, memory: 2048 }, instances: 1, runtime: { heapUsedBytes: 512, eventLoopLagMs: 20 } } as never,
        { name: 'pm2:web', source: 'pm2', status: 'stopped', restarts: 0, startedAt: null, usage: null, instances: 4 } as never,
      ],
      summary: { alertsLastHour: 3 },
    });
    expect(METRICS_CONTENT_TYPE).toContain('version=0.0.4');
    expect(text).toContain('# TYPE metwatch_process_restarts_total counter');
    expect(text).toContain('metwatch_build_info{version="1.2.3",host="srv\\"1"} 1');
    expect(text).toContain('metwatch_cpu_usage_percent 12.5');
    expect(text).toContain('metwatch_disk_used_bytes{mount="/"} 10');
    expect(text).toContain('metwatch_process_up{process="api",source="metwatch"} 1');
    expect(text).toContain('metwatch_process_up{process="pm2:web",source="pm2"} 0');
    expect(text).toContain('metwatch_process_uptime_seconds{process="api",source="metwatch"} 60');
    expect(text).toContain('metwatch_process_event_loop_lag_seconds{process="api",source="metwatch"} 0.02');
    expect(text).toContain('metwatch_alerts_last_hour 3');
    // A stopped process has no usage: those series are skipped, never NaN.
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('metwatch_process_cpu_percent{process="pm2:web"');
    for (const l of text.trim().split('\n')) expect(l.startsWith('#') || /^[a-z_]+(\{.*\})? -?[\d.e+]+$/.test(l)).toBe(true);
  });
});

describe('certificate encoding', () => {
  test('integers use the shortest form, whatever a random serial starts with', () => {
    const hex = (...b: number[]): string => integer(Buffer.from(b)).toString('hex');
    expect(hex(0x00, 0x12, 0x34)).toBe('02021234');
    expect(hex(0x00, 0x00, 0x80)).toBe('02020080');
    expect(hex(0x81)).toBe('02020081');
    expect(hex(0x00)).toBe('020100');
  });
});
