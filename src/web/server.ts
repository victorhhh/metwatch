// ---------------------------------------------------------------------------
// Web dashboard server (`mw web`)
//
// Local only, by design: it can restart and stop processes.
//   - binds 127.0.0.1
//   - one random session token per run, printed in the URL; the first visit
//     swaps it for an HttpOnly, SameSite=Strict cookie and strips it from the URL
//   - every API call and the WebSocket require that cookie
//   - Host must be a loopback name on any port (blocks DNS rebinding, allows
//     SSH tunnels) and Origin, when sent, must match it (blocks cross-site requests)
//   - strict Content-Security-Policy; the app renders all data as text
//
// The browser app (src/web/app) is bundled in memory with Bun.build when the
// server starts (tens of milliseconds), so the published package needs no
// build step and asset URLs don't depend on the working directory.
// ---------------------------------------------------------------------------

import { randomBytes } from 'crypto';
import { resolve } from 'path';
import type { ServerWebSocket } from 'bun';
import { createHub, type HubHandle } from './hub.ts';
import type { ProcessAction, ServerMessage } from './protocol.ts';
import type { ResolvedConfig } from '../types/config.types.ts';
import { MAX_EVENTS_LIMIT, MAX_GREP_LENGTH, MAX_HISTORY_MINUTES } from '../core/ipc.ts';
import { parseManagedProcessDef } from '../core/config.ts';
import type { HostHandle } from '../core/host.ts';
import { COOKIE, allowedHost, allowedOrigin, hasSession, safeEqual, securityHeaders } from './security.ts';
const LIVE_TOPIC = 'live';
const ACTIONS: readonly ProcessAction[] = ['restart', 'stop', 'reload'];

export interface WebServerHandle {
  url:  string;
  port: number;
  stop: () => void;
}

// API responses close their connection: on localhost a new connection is
// nearly free, and it rules out requests stalling on a reused keep-alive
// connection (seen in browsers against Bun on Windows).
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' },
  });

const LOCKED_PAGE = `<!doctype html><meta charset="utf-8"><title>MetWatch</title>
<body style="font:15px system-ui;display:grid;place-items:center;min-height:90vh;color:#52514e;background:#f9f9f7">
<div style="max-width:420px;text-align:center"><h1 style="font-size:20px;color:#0b0b0b">MetWatch dashboard</h1>
<p>This dashboard is locked. Open the link printed by <code>mw web</code> in your terminal.</p></div></body>`;

interface AppBundle {
  html: string;
  assets: Map<string, { body: Blob; type: string }>;
}

const ASSET_PREFIX = '/app/assets/';

export async function buildApp(): Promise<AppBundle> {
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

export async function startWebServer(opts: {
  config: ResolvedConfig;
  version: string;
  port: number;
  /** Serve this host in process (the daemon's own dashboard) instead of attaching over IPC. */
  host?: HostHandle;
  /** Allow starting arbitrary new commands from the dashboard. */
  allowExec?: boolean;
}): Promise<WebServerHandle> {
  const token = randomBytes(24).toString('base64url');
  const bundle = await buildApp();
  let server: ReturnType<typeof Bun.serve> | null = null;

  const hub: HubHandle = await createHub({
    config: opts.config,
    version: opts.version,
    broadcast: (msg: ServerMessage) => { server?.publish(LIVE_TOPIC, JSON.stringify(msg)); },
    ...(opts.host ? { host: opts.host } : {}),
    allowExec: opts.allowExec === true,
  });

  const authed = (req: Request): boolean => hasSession(req, token);

  const guard = (req: Request): Response | null => {
    if (!allowedHost(req) || !allowedOrigin(req)) return new Response('Forbidden', { status: 403 });
    if (!authed(req)) return json({ error: 'Not authenticated. Open the link printed by `mw web`.' }, 401);
    return null;
  };

  server = Bun.serve<{ connected: boolean }>({
    hostname: '127.0.0.1',
    port: opts.port,
    development: false,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (!allowedHost(req)) return new Response('Forbidden', { status: 403 });
      const headers = securityHeaders(req);

      // Entry: exchange the one-time URL token for a session cookie.
      if (url.pathname === '/') {
        const given = url.searchParams.get('token');
        if (given !== null && safeEqual(given, token)) {
          return new Response(null, {
            status: 303,
            headers: {
              ...headers,
              location: '/app',
              'set-cookie': `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
            },
          });
        }
        if (authed(req)) return new Response(null, { status: 303, headers: { ...headers, location: '/app' } });
        return new Response(LOCKED_PAGE, { status: 401, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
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

      if (url.pathname === '/ws') {
        const denied = guard(req);
        if (denied) return denied;
        if (srv.upgrade(req, { data: { connected: true } })) return undefined;
        return new Response('WebSocket upgrade failed', { status: 400 });
      }

      if (url.pathname.startsWith('/api/')) {
        const denied = guard(req);
        if (denied) return denied;
        try {
          return await api(req, url);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 500);
        }
      }

      return new Response('Not found', { status: 404, headers });
    },
    websocket: {
      async open(ws: ServerWebSocket<{ connected: boolean }>) {
        ws.subscribe(LIVE_TOPIC);
        hub.clientConnected();
        ws.send(JSON.stringify(await hub.init()));
      },
      message() { /* browsers only listen */ },
      close(ws: ServerWebSocket<{ connected: boolean }>) {
        ws.unsubscribe(LIVE_TOPIC);
        hub.clientDisconnected();
      },
    },
  });

  // Note: the app bundle (/app and its chunks) is static and holds no data, so
  // it is served without the cookie; every data path (/api, /ws) is guarded and
  // the app shows a locked screen when those return 401.
  async function api(req: Request, url: URL): Promise<Response> {
    const int = (key: string, def: number, max: number): number => {
      const n = Number(url.searchParams.get(key) ?? def);
      return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : def;
    };

    if (req.method === 'GET' && url.pathname === '/api/state') return json(await hub.init());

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
      return json({ lines: await hub.logs({ name, lines: int('lines', 500, 2_000), ...(grep ? { grep } : {}) }) });
    }

    const action = url.pathname.match(/^\/api\/processes\/([^/]+)\/(restart|stop|reload)$/);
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
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    stop() {
      hub.stop();
      server?.stop(true);
    },
  };
}
