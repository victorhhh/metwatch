import { describe, expect, test } from 'bun:test';
import { COOKIE, allowedHost, allowedOrigin, cookieValue, hasSession, safeEqual, securityHeaders } from '../src/web/security.ts';
import { buildApp } from '../src/web/server.ts';

const PORT = 9615;
const req = (headers: Record<string, string>): Request => new Request(`http://127.0.0.1:${PORT}/api/state`, { headers });

describe('web dashboard security', () => {
  test('accepts only the loopback host on the server port', () => {
    expect(allowedHost(req({ host: `127.0.0.1:${PORT}` }), PORT)).toBe(true);
    expect(allowedHost(req({ host: `localhost:${PORT}` }), PORT)).toBe(true);
    expect(allowedHost(req({ host: `evil.example:${PORT}` }), PORT)).toBe(false);
    expect(allowedHost(req({ host: '127.0.0.1:1234' }), PORT)).toBe(false);
  });

  test('rejects cross-site origins but allows same-origin and none', () => {
    expect(allowedOrigin(req({}), PORT)).toBe(true);
    expect(allowedOrigin(req({ origin: `http://127.0.0.1:${PORT}` }), PORT)).toBe(true);
    expect(allowedOrigin(req({ origin: 'https://evil.example' }), PORT)).toBe(false);
    expect(allowedOrigin(req({ origin: 'null' }), PORT)).toBe(false);
  });

  test('session cookie must match the token exactly', () => {
    expect(hasSession(req({ cookie: `a=1; ${COOKIE}=secret-token` }), 'secret-token')).toBe(true);
    expect(hasSession(req({ cookie: `${COOKIE}=secret-tokeX` }), 'secret-token')).toBe(false);
    expect(hasSession(req({ cookie: `${COOKIE}=secret` }), 'secret-token')).toBe(false);
    expect(hasSession(req({}), 'secret-token')).toBe(false);
  });

  test('malformed cookie encoding is treated as no cookie', () => {
    expect(cookieValue(req({ cookie: `${COOKIE}=%E0%A4%A` }), COOKIE)).toBeNull();
  });

  test('safeEqual handles different lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });

  test('headers forbid framing and foreign scripts', () => {
    const h = securityHeaders(PORT);
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['content-security-policy']).toContain("script-src 'self'");
    expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});

describe('web dashboard bundle', () => {
  test('builds the app with assets under /app/assets/', async () => {
    const bundle = await buildApp();
    expect(bundle.html).toContain('/app/assets/');
    const files = [...bundle.assets.keys()];
    expect(files.some(f => f.endsWith('.js'))).toBe(true);
    expect(files.some(f => f.endsWith('.css'))).toBe(true);
    // Every file the page references is served from memory.
    const referenced = [...bundle.html.matchAll(/\/app\/assets\/([^"']+)/g)].map(m => m[1]!);
    expect(referenced.length).toBeGreaterThan(0);
    for (const f of referenced) expect(bundle.assets.has(f)).toBe(true);
  }, 30_000);
});
