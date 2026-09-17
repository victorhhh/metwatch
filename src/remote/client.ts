// ---------------------------------------------------------------------------
// Client side of remote access: saved servers and authenticated requests.
//
// <data dir>/remotes.json (0600) keeps, per server: its URL, an API token and,
// for self-signed certificates, the certificate itself. Connections then trust
// exactly that certificate (pinning, like SSH known_hosts) instead of the
// system store; servers with a publicly trusted certificate are verified
// normally.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { X509Certificate } from 'crypto';
import { dataDir, writeFileAtomic } from '../utils/paths.ts';

export interface SavedRemote {
  name: string;
  /** Base URL, e.g. https://10.0.0.5:9615 */
  url: string;
  token: string;
  user: string;
  role: 'admin' | 'viewer';
  /** PEM of a pinned self-signed certificate; null = verified by the system store. */
  cert: string | null;
  fingerprint: string | null;
  addedAt: number;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const DEFAULT_PORT = 9615;
const REQUEST_TIMEOUT_MS = 8_000;

export function remotesPath(): string {
  return join(dataDir(), 'remotes.json');
}

export function loadRemotes(path = remotesPath()): SavedRemote[] {
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { remotes?: unknown };
    return Array.isArray(raw.remotes)
      ? raw.remotes.filter((r): r is SavedRemote => typeof r?.name === 'string' && typeof r.url === 'string' && typeof r.token === 'string')
      : [];
  } catch {
    return [];
  }
}

export function saveRemotes(remotes: SavedRemote[], path = remotesPath()): void {
  writeFileAtomic(path, `${JSON.stringify({ version: 1, remotes }, null, 2)}\n`, 0o600);
}

export function findRemote(name: string, path = remotesPath()): SavedRemote | undefined {
  return loadRemotes(path).find(r => r.name.toLowerCase() === name.toLowerCase());
}

export function validRemoteName(name: string): boolean {
  return NAME.test(name);
}

/** "srv", "srv:9700", "https://srv" → a base URL (https and port 9615 unless given). */
export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Use an http(s) address.');
  if (!/^[a-z]+:\/\//i.test(trimmed) && !url.port) url.port = String(DEFAULT_PORT);
  return `${url.protocol}//${url.host}`;
}

/** TLS options for fetch / WebSocket to a saved server. */
export function tlsOptions(remote: Pick<SavedRemote, 'cert'>): Record<string, unknown> {
  // Trusting only the pinned certificate is stronger than a hostname check,
  // and self-signed certificates may not list the name used to reach them.
  return remote.cert ? { ca: remote.cert, checkServerIdentity: () => undefined } : {};
}

export async function request(
  remote: Pick<SavedRemote, 'url' | 'cert'> & { token?: string },
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json', ...(init.headers as Record<string, string> | undefined) };
  if (remote.token) headers['authorization'] = `Bearer ${remote.token}`;
  return fetch(`${remote.url}${path}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    tls: tlsOptions(remote),
  } as RequestInit);
}

export async function requestJson<T>(remote: Pick<SavedRemote, 'url' | 'cert' | 'token'>, path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await request(remote, path, init);
  } catch (err) {
    throw new Error(describeNetworkError(remote.url, err));
  }
  const body = await res.json().catch(() => ({})) as T & { error?: string };
  if (res.status === 401) throw new Error(`${remote.url} rejected the saved token (revoked or user removed). Run \`mw remote add\` again.`);
  if (!res.ok) throw new Error(body.error ?? `${remote.url} answered ${res.status}.`);
  return body;
}

export function describeNetworkError(url: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/certificate|self.signed|CERT|TLS/i.test(msg)) {
    return `The certificate of ${url} doesn't match the one saved for it. If the server's certificate was replaced on purpose, run \`mw remote add\` again; otherwise someone may be intercepting the connection.`;
  }
  if (/timed? ?out|abort/i.test(msg)) return `${url} did not answer in time.`;
  return `Could not reach ${url}: ${msg}`;
}

export interface ServerCertificate {
  /** null when the certificate is trusted by the system (no pinning needed) */
  pem: string | null;
  fingerprint: string | null;
  names: string[];
}

/**
 * Find out how to trust a server: publicly trusted certificates need nothing;
 * otherwise fetch the certificate it presents so the user can compare the
 * fingerprint with `mw web cert` on the server before pinning it.
 */
export async function discoverCertificate(url: string): Promise<ServerCertificate> {
  if (url.startsWith('http://')) return { pem: null, fingerprint: null, names: [] };
  try {
    await fetch(`${url}/api/tls-certificate`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return { pem: null, fingerprint: null, names: [] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/certificate|self.signed|CERT|TLS|unable to verify/i.test(msg)) throw new Error(describeNetworkError(url, err));
  }
  // The server's certificate isn't publicly trusted: read it without verification
  // (nothing secret is sent), then pin it only after the user accepts it.
  const res = await fetch(`${url}/api/tls-certificate`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    tls: { rejectUnauthorized: false },
  } as RequestInit);
  if (!res.ok) throw new Error(`${url} did not provide its certificate (is it a MetWatch dashboard with remote access?).`);
  const pem = await res.text();
  const x509 = new X509Certificate(pem);
  // Make sure the certificate we will pin is really the one this server presents.
  await fetch(`${url}/api/tls-certificate`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), tls: tlsOptions({ cert: pem }) } as RequestInit)
    .catch((err: unknown) => { throw new Error(describeNetworkError(url, err)); });
  return {
    pem,
    fingerprint: x509.fingerprint256,
    names: (x509.subjectAltName ?? '').split(', ').map(n => n.replace(/^(DNS|IP Address):/, '')).filter(Boolean),
  };
}

/** Exchange a username and password for an API token on the server. */
export async function obtainToken(
  target: { url: string; cert: string | null },
  credentials: { username: string; password: string; label: string; role?: 'viewer' },
): Promise<{ token: string; user: string; role: 'admin' | 'viewer' }> {
  let res: Response;
  try {
    res = await request(target, '/api/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: credentials.username, password: credentials.password, name: credentials.label, ...(credentials.role ? { role: credentials.role } : {}) }),
    });
  } catch (err) {
    throw new Error(describeNetworkError(target.url, err));
  }
  const body = await res.json().catch(() => ({})) as { token?: string; user?: string; role?: 'admin' | 'viewer'; error?: string };
  if (!res.ok || !body.token) {
    if (res.status === 404) throw new Error(`${target.url} doesn't accept remote sign-ins. Start it with remote access: mw daemon start --web --remote`);
    throw new Error(body.error ?? `Sign-in failed (${res.status}).`);
  }
  return { token: body.token, user: body.user ?? credentials.username, role: body.role ?? 'viewer' };
}
