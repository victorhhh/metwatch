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

/** Host must name the loopback server itself — blocks DNS rebinding. */
export function allowedHost(req: Request, port: number): boolean {
  const host = req.headers.get('host');
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** Origin, when the browser sends one, must be this server — blocks cross-site requests. */
export function allowedOrigin(req: Request, port: number): boolean {
  const origin = req.headers.get('origin');
  return origin === null || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

export function hasSession(req: Request, token: string): boolean {
  const c = cookieValue(req, COOKIE);
  return c !== null && safeEqual(c, token);
}

export function securityHeaders(port: number): Record<string, string> {
  return {
    'content-security-policy':
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; ` +
      `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
}
