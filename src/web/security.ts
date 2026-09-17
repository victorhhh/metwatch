// ---------------------------------------------------------------------------
// Request checks for the local web dashboard. Pure functions so they can be
// tested without starting a server or a MetWatch instance.
// ---------------------------------------------------------------------------

import { timingSafeEqual } from 'crypto';

export const COOKIE = 'mw_session';

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join('='));
    } catch {
      return null;
    }
  }
  return null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Host must be a loopback name — blocks DNS rebinding, where a hostile site's
 * name resolves to 127.0.0.1. Any port is accepted so the dashboard also works
 * through an SSH tunnel on a different local port (ssh -L 8080:127.0.0.1:9615).
 */
export function allowedHost(req: Request): boolean {
  const host = req.headers.get('host');
  if (!host) return false;
  const match = /^(\[::1\]|[^:]+)(?::(\d{1,5}))?$/.exec(host.toLowerCase());
  return match !== null && LOOPBACK_HOSTS.has(match[1]!);
}

/** Origin, when the browser sends one, must be this same host — blocks cross-site requests. */
export function allowedOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (origin === null) return true;
  const host = req.headers.get('host');
  return host !== null && allowedHost(req) && origin.toLowerCase() === `http://${host.toLowerCase()}`;
}

export function hasSession(req: Request, token: string): boolean {
  const c = cookieValue(req, COOKIE);
  return c !== null && safeEqual(c, token);
}

export function securityHeaders(req: Request, wsScheme: 'ws' | 'wss' = 'ws'): Record<string, string> {
  // Local mode checks the Host first; remote mode serves any Host, so keep only
  // characters valid in a host[:port] before putting it in the policy.
  const host = (req.headers.get('host') ?? '127.0.0.1').replace(/[^A-Za-z0-9.:\[\]-]/g, '');
  return {
    'content-security-policy':
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; ` +
      `connect-src 'self' ${wsScheme}://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
}
