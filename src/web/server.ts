// ---------------------------------------------------------------------------
// Web dashboard server (`mw web`, `mw daemon start --web`)
//
// Two access modes. The dashboard can restart, stop and start processes, so
// both are deny-by-default.
//
// Local (default)
//   - binds 127.0.0.1
//   - one random token per run, printed in the URL; the first visit swaps it
//     for an HttpOnly, SameSite=Strict cookie
//   - Host must be a loopback name on any port (blocks DNS rebinding, allows
//     SSH tunnels) and Origin, when sent, must match it
//
// Remote (web.remote / --remote)
//   - listens on the network (web.listen), over HTTPS (self-signed or given
//     certificate); plain HTTP only behind a reverse proxy on this machine
//   - login with users from `mw user add` (scrypt), sessions in HttpOnly,
//     SameSite=Strict, Secure cookies; API tokens (`Authorization: Bearer`)
//     for the remote terminal and central dashboards
//   - roles: admin (everything) and viewer (read only), enforced here
//   - failed logins are throttled per address and per username; logins and
//     every change are written to the audit log
//   - Origin must match the Host for cookie-authenticated requests
//
// Central view (local mode only): /s/<name>/api/* and /s/<name>/ws are proxied
// to servers saved with `mw remote add`, using their saved token, so the same
// app shows any of them. Remote mode never proxies: its viewers could otherwise
// use the owner's saved tokens.
//
// Both: strict Content-Security-Policy, JSON bodies only with
// application/json, API responses close their connection, and the app renders
// all data as text.
//
// The browser app (src/web/app) is bundled in memory with Bun.build when the
// server starts, so the published package needs no build step.
// ---------------------------------------------------------------------------

import os from 'os';
import { randomBytes } from 'crypto';
import { resolve } from 'path';
import type { Server, ServerWebSocket } from 'bun';
import { createHub, type HubHandle } from './hub.ts';
import type { ProcessAction, ServerMessage } from './protocol.ts';
import type { ResolvedConfig } from '../types/config.types.ts';
import { MAX_EVENTS_LIMIT, MAX_GREP_LENGTH, MAX_HISTORY_MINUTES } from '../core/ipc.ts';
import { parseManagedProcessDef } from '../core/config.ts';
import type { HostHandle } from '../core/host.ts';
import { COOKIE, allowedHost, allowedOrigin, cookieValue, hasSession, safeEqual, securityHeaders } from './security.ts';
import type { AccountStore, Principal } from './auth/accounts.ts';
import { SESSION_COOKIE, createLoginThrottle, createSessionStore } from './auth/sessions.ts';
import { audit } from './auth/audit.ts';
import type { TlsMaterial } from './auth/certs.ts';
import { findRemote, loadRemotes, requestJson, tlsOptions, request as remoteRequest, describeNetworkError, validRemoteName } from '../remote/client.ts';
import type { ServerEntry, ServerSummary } from './protocol.ts';
import { METRICS_CONTENT_TYPE, renderMetrics } from './metrics.ts';
import { EMBEDDED_APP } from './app-bundle.generated.ts';

const LIVE_TOPIC = 'live';
const ACTIONS: readonly ProcessAction[] = ['restart', 'stop', 'reload', 'remove'];

export interface RemoteAccess {
  listen: string;
  /** null = plain HTTP (only behind a reverse proxy) */
  tls: TlsMaterial | null;
  trustProxy: boolean;
  accounts: AccountStore;
}

export interface WebServerHandle {
  /** Local: link with the session token. Remote: the base URL (users sign in). */
  url:  string;
  /** Remote: an address for each network interface. */
  urls: string[];
  port: number;
  remote: boolean;
  fingerprint: string | null;
  stop: () => void;
}

// API responses close their connection: a new connection is nearly free, and
// it rules out requests stalling on a reused keep-alive connection (seen in
// browsers against Bun on Windows).
const json = (body: unknown, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close', ...extra },
  });

const LOCKED_PAGE = `<!doctype html><meta charset="utf-8"><title>MetWatch</title>
<body style="font:15px system-ui;display:grid;place-items:center;min-height:90vh;color:#52514e;background:#f9f9f7">
<div style="max-width:420px;text-align:center"><h1 style="font-size:20px;color:#0b0b0b">MetWatch dashboard</h1>
<p>This dashboard is locked. Open the link printed by <code>mw web</code> in your terminal.</p></div></body>`;

/** Paths a proxied dashboard may reach; sign-in and token endpoints stay off-limits. */
const PROXY_PATH = /^\/s\/([^/]+)(\/ws|\/api\/.+)$/;
const PROXY_BLOCKED = new Set(['/api/login', '/api/tokens', '/api/tokens/current', '/api/tls-certificate', '/api/logout']);

type SocketData = { user: string; upstream?: string; pipe?: WebSocket };

interface AppBundle {
  html: string;
  assets: Map<string, { body: Blob; type: string }>;
}

const ASSET_PREFIX = '/app/assets/';

export async function buildApp(): Promise<AppBundle> {
  // A compiled binary carries the built app; `bun run` builds it in memory.
  if (EMBEDDED_APP) {
    const assets = new Map<string, { body: Blob; type: string }>();
    for (const [path, asset] of Object.entries(EMBEDDED_APP.assets)) {
      assets.set(path, { body: new Blob([Buffer.from(asset.base64, 'base64')], { type: asset.type }), type: asset.type });
    }
    return { html: EMBEDDED_APP.html, assets };
  }
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'app/index.html')],
    target: 'browser',
    minify: true,
    publicPath: ASSET_PREFIX,
    define: { 'process.env.NODE_ENV': '"production"' },
    naming: { entry: '[name]-[hash].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' },
  });
  if (!result.success) {
    throw new Error(`Could not build the dashboard: ${result.logs.map(String).join('; ')}`);
  }
  let html = '';
  const assets = new Map<string, { body: Blob; type: string }>();
  for (const out of result.outputs) {
    const file = out.path.replace(/^\.?[\\/]/, '');
    if (file.endsWith('.html')) html = await out.text();
    else assets.set(file, { body: out, type: out.type });
  }
  return { html, assets };
}

const MAX_BODY_BYTES = 64 * 1024;

/**
 * JSON request body, size-limited. Requiring application/json also means a
 * cross-site form can't send it without a CORS preflight, which is refused.
 */
async function readJson(req: Request): Promise<{ value: unknown } | { error: string }> {
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return { error: 'Expected an application/json body.' };
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return { error: 'Request body too large.' };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: 'Invalid JSON.' };
  }
}

/** Requests a viewer may make; everything else needs an admin. Exported for tests. */
export function viewerAllowed(method: string, path: string): boolean {
  if (method === 'GET') return path !== '/api/alerts' && path !== '/api/configured';
  // Signing out and revoking one's own token are always allowed.
  return (method === 'POST' && path === '/api/logout') || (method === 'DELETE' && path === '/api/tokens/current');
}

/** Addresses to show for a server listening on `listen`. */
function displayHosts(listen: string): string[] {
  if (listen !== '0.0.0.0' && listen !== '::') return [listen];
  const hosts = new Set<string>([os.hostname().toLowerCase()]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list ?? []) {
      if (!addr.internal && addr.family === 'IPv4') hosts.add(addr.address);
    }
  }
  return [...hosts];
}

export async function startWebServer(opts: {
  config: ResolvedConfig;
  version: string;
  port: number;
  /** Serve this host in process (the daemon's own dashboard) instead of attaching over IPC. */
  host?: HostHandle;
  /** Allow starting arbitrary new commands from the dashboard. */
  allowExec?: boolean;
  /** Network access with login; omitted = local only. */
  remote?: RemoteAccess;
}): Promise<WebServerHandle> {
  const remote = opts.remote ?? null;
  if (remote && !remote.accounts.hasUsers()) {
    throw new Error('Remote access needs at least one user. Create an admin first: mw user add <name> --role admin');
  }
  const scheme = remote?.tls ? 'https' : 'http';
  const localToken = randomBytes(24).toString('base64url');
  const sessions = createSessionStore();
  const throttle = createLoginThrottle();
  const bundle = await buildApp();
  let server: Server<SocketData> | null = null;

  const hub: HubHandle = await createHub({
    config: opts.config,
    version: opts.version,
    broadcast: (msg: ServerMessage) => { server?.publish(LIVE_TOPIC, JSON.stringify(msg)); },
    ...(opts.host ? { host: opts.host } : {}),
    allowExec: opts.allowExec === true,
  });

  // ── Identity ──────────────────────────────────────────────────────────────
  const clientAddress = (req: Request, srv: Server<SocketData>): string => {
    if (remote?.trustProxy) {
      const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
      if (forwarded) return forwarded;
    }
    return srv.requestIP(req)?.address ?? 'unknown';
  };
  const isHttps = (req: Request): boolean =>
    scheme === 'https' || (remote?.trustProxy === true && req.headers.get('x-forwarded-proto') === 'https');

  /** Who is calling, or null. */
  function principal(req: Request): Principal | null {
    if (!remote) return hasSession(req, localToken) ? { user: 'local', role: 'admin', via: 'local' } : null;
    const auth = req.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) return remote.accounts.checkToken(auth.slice(7).trim());
    const sid = cookieValue(req, SESSION_COOKIE);
    if (!sid) return null;
    const user = sessions.get(sid);
    if (!user) return null;
    const role = remote.accounts.roleOf(user);
    if (!role) {
      sessions.destroyUser(user);
      return null;
    }
    return { user, role, via: 'session' };
  }

  /** Cross-site protection for browser (cookie) requests. */
  function sameOrigin(req: Request): boolean {
    if (!remote) return allowedHost(req) && allowedOrigin(req);
    const origin = req.headers.get('origin');
    if (origin === null || req.headers.get('authorization')?.startsWith('Bearer ')) return true;
    const host = req.headers.get('host');
    return host !== null && origin.toLowerCase() === `${isHttps(req) ? 'https' : 'http'}://${host.toLowerCase()}`;
  }

  const headersFor = (req: Request): Record<string, string> => {
    const h = securityHeaders(req, isHttps(req) ? 'wss' : 'ws');
    if (isHttps(req)) h['strict-transport-security'] = 'max-age=31536000';
    return h;
  };

  const sessionCookie = (req: Request, value: string, maxAge?: number): string =>
    `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/${isHttps(req) ? '; Secure' : ''}${maxAge !== undefined ? `; Max-Age=${maxAge}` : ''}`;

  const unauthorized = (): Response => json(
    remote ? { error: 'Sign in to continue.', login: true } : { error: 'Not authenticated. Open the link printed by `mw web`.' },
    401,
  );

  // ── Login (remote) ────────────────────────────────────────────────────────
  async function credentials(req: Request, srv: Server<SocketData>): Promise<{ who: Principal; address: string; body: Record<string, unknown> } | Response> {
    const address = clientAddress(req, srv);
    const body = await readJson(req);
    if ('error' in body) return json({ error: body.error }, 400);
    const value = (body.value ?? {}) as Record<string, unknown>;
    const username = typeof value['username'] === 'string' ? value['username'].slice(0, 64) : '';
    const password = typeof value['password'] === 'string' ? value['password'].slice(0, 512) : '';
    const wait = throttle.retryAfter(address, username);
    if (wait > 0) {
      audit({ user: username || null, address, action: 'login', ok: false, detail: 'throttled' });
      return json({ error: `Too many failed sign-in attempts. Try again in ${Math.ceil(wait / 60)} min.` }, 429, { 'retry-after': String(wait) });
    }
    const code = typeof value['code'] === 'string' ? value['code'].slice(0, 12) : undefined;
    const result = username && password
      ? remote!.accounts.signIn(username, password, code)
      : { principal: null, reason: 'credentials' as const };
    if (!result.principal) {
      throttle.failed(address, username);
      // A missing second factor is not a wrong password: the form asks for the
      // code instead of starting over, and the reply says nothing else.
      if (result.reason === 'totp-required') {
        audit({ user: username, address, action: 'login', ok: false, detail: 'two-factor code required' });
        return json({ error: 'Enter the code from your authenticator app.', totp: true }, 401);
      }
      const detail = result.reason === 'totp-invalid' ? 'wrong two-factor code' : 'wrong username or password';
      audit({ user: username || null, address, action: 'login', ok: false, detail });
      return json(result.reason === 'totp-invalid'
        ? { error: 'That code is not valid any more. Try the current one.', totp: true }
        : { error: 'Wrong username or password.' }, 401);
    }
    return { who: result.principal, address, body: value };
  }

  // ── Server ────────────────────────────────────────────────────────────────
  server = Bun.serve<SocketData>({
    hostname: remote ? remote.listen : '127.0.0.1',
    port: opts.port,
    development: false,
    ...(remote?.tls ? { tls: { cert: remote.tls.cert, key: remote.tls.key } } : {}),
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (!remote && !allowedHost(req)) return new Response('Forbidden', { status: 403 });
      const headers = headersFor(req);

      if (url.pathname === '/') {
        if (!remote) {
          // Exchange the one-time URL token for a session cookie.
          const given = url.searchParams.get('token');
          if (given !== null && safeEqual(given, localToken)) {
            return new Response(null, {
              status: 303,
              headers: { ...headers, location: '/app', 'set-cookie': `${COOKIE}=${encodeURIComponent(localToken)}; HttpOnly; SameSite=Strict; Path=/` },
            });
          }
          if (principal(req)) return new Response(null, { status: 303, headers: { ...headers, location: '/app' } });
          return new Response(LOCKED_PAGE, { status: 401, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
        }
        return new Response(null, { status: 303, headers: { ...headers, location: '/app' } });
      }

      // Static app shell and assets (no data; data paths below are guarded).
      if (url.pathname === '/app' || url.pathname === '/app/') {
        return new Response(bundle.html, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (url.pathname.startsWith(ASSET_PREFIX)) {
        const asset = bundle.assets.get(url.pathname.slice(ASSET_PREFIX.length));
        if (!asset) return new Response('Not found', { status: 404, headers });
        return new Response(asset.body, { headers: { ...headers, 'content-type': asset.type, 'cache-control': 'public, max-age=31536000, immutable' } });
      }

      if (remote && req.method === 'POST' && (url.pathname === '/api/login' || url.pathname === '/api/tokens')) {
        if (!sameOrigin(req)) return new Response('Forbidden', { status: 403 });
        const result = await credentials(req, srv);
        if (result instanceof Response) return result;
        const { who, address, body } = result;
        if (url.pathname === '/api/login') {
          const sid = sessions.create(who.user);
          audit({ user: who.user, address, action: 'login', ok: true });
          return json({ user: who.user, role: who.role }, 200, { 'set-cookie': sessionCookie(req, sid) });
        }
        // Token for a remote terminal or central dashboard, capped at the user's role.
        const label = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : `token from ${address}`;
        const requested = body['role'] === 'viewer' ? 'viewer' : undefined;
        const { token, record } = remote.accounts.createToken(who.user, label, requested);
        audit({ user: who.user, address, action: 'token.create', target: record.name, ok: true, detail: record.role });
        return json({ token, id: record.id, name: record.name, user: record.user, role: record.role });
      }

      if (remote && req.method === 'GET' && url.pathname === '/api/tls-certificate') {
        // Public by nature; lets `mw remote add` show and pin its fingerprint.
        return remote.tls
          ? new Response(remote.tls.cert, { headers: { 'content-type': 'application/x-pem-file', 'cache-control': 'no-store', connection: 'close' } })
          : json({ error: 'This server does not serve HTTPS itself.' }, 404);
      }

      const proxied = remote ? null : PROXY_PATH.exec(url.pathname);
      if (proxied) {
        if (!sameOrigin(req)) return new Response('Forbidden', { status: 403 });
        if (!principal(req)) return unauthorized();
        const [, name, rest] = proxied as unknown as [string, string, string];
        const target = validRemoteName(name) ? findRemote(name) : undefined;
        if (!target) return json({ error: `No saved server named "${name}".` }, 404);
        if (rest === '/ws') {
          if (srv.upgrade(req, { data: { user: 'local', upstream: target.name } })) return undefined;
          return new Response('WebSocket upgrade failed', { status: 400 });
        }
        if (PROXY_BLOCKED.has(rest)) return json({ error: 'Not available through the central dashboard.' }, 403);
        try {
          const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
          const upstream = await remoteRequest(target, `${rest}${url.search}`, {
            method: req.method,
            ...(body !== undefined ? { body, headers: { 'content-type': req.headers.get('content-type') ?? 'application/json' } } : {}),
          });
          return new Response(await upstream.text(), {
            status: upstream.status,
            headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store', connection: 'close' },
          });
        } catch (err) {
          return json({ error: describeNetworkError(target.url, err) }, 502);
        }
      }

      // Prometheus scrape endpoint; same authentication as the API.
      if (url.pathname === '/metrics') {
        const who = principal(req);
        if (!who) return new Response('Unauthorized\n', { status: 401, headers: { 'www-authenticate': 'Bearer', connection: 'close' } });
        // summary() first: it also wakes metric sampling when nobody is watching.
        const summary = await hub.summary();
        const state = await hub.init();
        const body = state.type === 'init'
          ? renderMetrics({ version: opts.version, hostname: state.host.hostname, system: state.system, processes: state.processes, summary })
          : '';
        return new Response(body, { headers: { 'content-type': METRICS_CONTENT_TYPE, 'cache-control': 'no-store', connection: 'close' } });
      }

      if (url.pathname === '/ws' || url.pathname.startsWith('/api/')) {
        if (!sameOrigin(req)) return new Response('Forbidden', { status: 403 });
        const who = principal(req);
        if (!who) return unauthorized();

        if (url.pathname === '/ws') {
          if (srv.upgrade(req, { data: { user: who.user } })) return undefined;
          return new Response('WebSocket upgrade failed', { status: 400 });
        }
        if (!(who.role === 'admin' || viewerAllowed(req.method, url.pathname))) {
          audit({ user: who.user, address: clientAddress(req, srv), action: `${req.method} ${url.pathname}`, ok: false, detail: 'viewer' });
          return json({ error: 'Your account can only view this dashboard.' }, 403);
        }
        try {
          const res = await api(req, url, who);
          if (remote && req.method !== 'GET' && url.pathname !== '/api/logout') {
            audit({
              user: who.user, address: clientAddress(req, srv), action: `${req.method} ${url.pathname}`,
              ok: res.status < 400, ...(who.via === 'token' ? { detail: `token ${who.tokenId}` } : {}),
            });
          }
          return res;
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 500);
        }
      }

      return new Response('Not found', { status: 404, headers });
    },
    websocket: {
      async open(ws: ServerWebSocket<SocketData>) {
        if (ws.data.upstream) return openProxy(ws);
        // The full snapshot goes first, so clients can rely on `init` before updates.
        ws.send(JSON.stringify(await hub.init()));
        ws.subscribe(LIVE_TOPIC);
        hub.clientConnected();
      },
      message() { /* clients only listen */ },
      close(ws: ServerWebSocket<SocketData>) {
        if (ws.data.upstream) {
          ws.data.pipe?.close();
          return;
        }
        ws.unsubscribe(LIVE_TOPIC);
        hub.clientDisconnected();
      },
    },
  });

  /** Relay a saved server's live stream to this browser. */
  function openProxy(ws: ServerWebSocket<SocketData>): void {
    const target = findRemote(ws.data.upstream!);
    if (!target) {
      ws.close(1011, 'unknown server');
      return;
    }
    const pipe = new WebSocket(`${target.url.replace(/^http/, 'ws')}/ws`, {
      headers: { authorization: `Bearer ${target.token}` },
      tls: tlsOptions(target),
    } as unknown as string[]);
    ws.data.pipe = pipe;
    pipe.onmessage = (e) => { if (ws.readyState === 1) ws.send(String(e.data)); };
    pipe.onclose = () => { if (ws.readyState === 1) ws.close(1011, 'server connection closed'); };
    pipe.onerror = () => { if (ws.readyState === 1) ws.close(1011, 'server unreachable'); };
  }

  async function serverList(): Promise<ServerEntry[]> {
    return Promise.all(loadRemotes().map(async (r): Promise<ServerEntry> => {
      const entry = { name: r.name, url: r.url, user: r.user, role: r.role };
      try {
        const summary = await requestJson<ServerSummary>(r, '/api/summary');
        return { ...entry, online: true, summary, error: null };
      } catch (err) {
        return { ...entry, online: false, summary: null, error: err instanceof Error ? err.message : String(err) };
      }
    }));
  }

  async function api(req: Request, url: URL, who: Principal): Promise<Response> {
    const int = (key: string, def: number, max: number): number => {
      const n = Number(url.searchParams.get(key) ?? def);
      return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : def;
    };

    if (req.method === 'GET' && url.pathname === '/api/me') {
      return json({ user: who.user, role: who.role, via: who.via, remote: remote !== null });
    }

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const sid = cookieValue(req, SESSION_COOKIE);
      if (sid) sessions.destroy(sid);
      return json({ ok: true }, 200, remote ? { 'set-cookie': sessionCookie(req, '', 0) } : {});
    }

    if (req.method === 'DELETE' && url.pathname === '/api/tokens/current') {
      if (!remote || who.via !== 'token' || !who.tokenId) return json({ error: 'Only an API token can revoke itself.' }, 400);
      remote.accounts.revokeToken(who.tokenId);
      return json({ ok: true, revoked: who.tokenId });
    }

    if (req.method === 'GET' && url.pathname === '/api/servers') {
      // Only the local owner's dashboard lists saved servers (and their tokens stay here).
      return remote ? json({ servers: [], central: false }) : json({ servers: await serverList(), central: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/state') return json(await hub.init());
    if (req.method === 'GET' && url.pathname === '/api/summary') return json(await hub.summary());

    if (req.method === 'GET' && url.pathname === '/api/history') {
      const name = url.searchParams.get('name');
      if (!name) return json({ error: 'name is required' }, 400);
      return json({ points: await hub.history(name, int('minutes', 60, MAX_HISTORY_MINUTES)) });
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      const proc = url.searchParams.get('process') ?? undefined;
      return json({ events: await hub.events({ limit: int('limit', 200, MAX_EVENTS_LIMIT), ...(proc ? { process: proc } : {}) }) });
    }

    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const name = url.searchParams.get('name') ?? 'all';
      const grep = url.searchParams.get('grep') ?? undefined;
      if (grep && grep.length > MAX_GREP_LENGTH) return json({ error: 'grep too long' }, 400);
      const since = int('since', 0, Number.MAX_SAFE_INTEGER);
      const until = int('until', 0, Number.MAX_SAFE_INTEGER);
      return json({ lines: await hub.logs({
        name, lines: int('lines', 500, 2_000), ...(grep ? { grep } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}),
      }) });
    }

    const action = url.pathname.match(/^\/api\/processes\/([^/]+)\/(restart|stop|reload|remove)$/);
    if (req.method === 'POST' && action) {
      const name = decodeURIComponent(action[1]!);
      const kind = action[2] as ProcessAction;
      if (!ACTIONS.includes(kind)) return json({ error: 'unknown action' }, 400);
      const result = await hub.act(kind, name);
      return json(result, result.ok ? 200 : 409);
    }

    if (req.method === 'GET' && url.pathname === '/api/configured') {
      return json({ processes: await hub.configured() });
    }

    const startConfigured = url.pathname.match(/^\/api\/configured\/([^/]+)\/start$/);
    if (req.method === 'POST' && startConfigured) {
      const result = await hub.startConfigured(decodeURIComponent(startConfigured[1]!));
      return json(result, result.ok ? 200 : 409);
    }

    if (req.method === 'POST' && url.pathname === '/api/processes') {
      if (!opts.allowExec) {
        return json({ error: 'Starting new commands from the dashboard is off. Run `mw web --allow-exec` to enable it.' }, 403);
      }
      const body = await readJson(req);
      if ('error' in body) return json({ error: body.error }, 400);
      const parsed = parseManagedProcessDef(body.value, 'process');
      if ('error' in parsed) return json({ error: parsed.error }, 400);
      const result = await hub.start(parsed.def);
      return json(result, result.ok ? 200 : 409);
    }

    if (req.method === 'GET' && url.pathname === '/api/alerts') return json(await hub.alerts());

    if (req.method === 'PUT' && url.pathname === '/api/alerts') {
      const body = await readJson(req);
      if ('error' in body) return json({ error: body.error }, 400);
      const result = await hub.setAlerts(body.value);
      return json(result, result.ok ? 200 : 400);
    }

    if (req.method === 'POST' && url.pathname === '/api/alerts/test') {
      return json({ results: await hub.testAlerts() });
    }

    return json({ error: 'not found' }, 404);
  }

  const port = server.port!;
  const urls = remote ? displayHosts(remote.listen).map(h => `${scheme}://${h.includes(':') ? `[${h}]` : h}:${port}/`) : [];
  return {
    url: remote ? urls[0]! : `http://127.0.0.1:${port}/?token=${localToken}`,
    urls,
    port,
    remote: remote !== null,
    fingerprint: remote?.tls?.fingerprint ?? null,
    stop() {
      hub.stop();
      server?.stop(true);
    },
  };
}
