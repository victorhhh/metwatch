import { describe, expect, test } from 'bun:test';
import { COOKIE, allowedHost, allowedOrigin, cookieValue, hasSession, safeEqual, securityHeaders } from '../src/web/security.ts';
import { buildApp } from '../src/web/server.ts';

const PORT = 9615;
const req = (headers: Record<string, string>): Request => new Request(`http://127.0.0.1:${PORT}/api/state`, { headers });

describe('web dashboard security', () => {
  test('accepts loopback hosts on any port (SSH tunnels) and nothing else', () => {
    expect(allowedHost(req({ host: `127.0.0.1:${PORT}` }))).toBe(true);
    expect(allowedHost(req({ host: 'localhost:8080' }))).toBe(true);
    expect(allowedHost(req({ host: '[::1]:9615' }))).toBe(true);
    expect(allowedHost(req({ host: 'LOCALHOST:9615' }))).toBe(true);
    expect(allowedHost(req({ host: `evil.example:${PORT}` }))).toBe(false);
    expect(allowedHost(req({ host: 'localhost.evil.example:9615' }))).toBe(false);
    expect(allowedHost(req({ host: '127.0.0.1.nip.io:9615' }))).toBe(false);
    expect(allowedHost(req({ host: '' }))).toBe(false);
  });

  test('origin must match the host the browser used', () => {
    expect(allowedOrigin(req({ host: 'localhost:8080' }))).toBe(true);
    expect(allowedOrigin(req({ host: 'localhost:8080', origin: 'http://localhost:8080' }))).toBe(true);
    expect(allowedOrigin(req({ host: 'localhost:8080', origin: 'http://localhost:9615' }))).toBe(false);
    expect(allowedOrigin(req({ host: `127.0.0.1:${PORT}`, origin: 'https://evil.example' }))).toBe(false);
    expect(allowedOrigin(req({ host: `127.0.0.1:${PORT}`, origin: 'null' }))).toBe(false);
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
    const h = securityHeaders(req({ host: 'localhost:8080' }));
    expect(h['content-security-policy']).toContain('ws://localhost:8080');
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
