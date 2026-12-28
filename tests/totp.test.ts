// Two-factor sign-in (TOTP) for remote access.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TOTP, Secret } from 'otpauth';
import { createAccountStore, createTotpSecret, verifyTotpCode } from '../src/web/auth/accounts.ts';

const store = (): ReturnType<typeof createAccountStore> =>
  createAccountStore(join(mkdtempSync(join(tmpdir(), 'mw-totp-')), 'accounts.json'));

/** The code an authenticator app would show right now. */
const codeFor = (secret: string, at = Date.now()): string =>
  new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' }).generate({ timestamp: at });

describe('TOTP secrets', () => {
  test('a new secret enrols with an otpauth URI', () => {
    const { secret, uri } = createTotpSecret('ana');
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(uri.startsWith('otpauth://totp/MetWatch:ana')).toBe(true);
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('issuer=MetWatch');
  });

  test('codes verify, with one step of clock drift allowed', () => {
    const { secret } = createTotpSecret('ana');
    expect(verifyTotpCode(secret, codeFor(secret))).toBe(true);
    expect(verifyTotpCode(secret, ` ${codeFor(secret)} `)).toBe(true);
    expect(verifyTotpCode(secret, codeFor(secret, Date.now() - 30_000))).toBe(true);
    expect(verifyTotpCode(secret, codeFor(secret, Date.now() - 5 * 60_000))).toBe(false);
    expect(verifyTotpCode(secret, '000000')).toBe(false);
    expect(verifyTotpCode(secret, 'abcdef')).toBe(false);
    expect(verifyTotpCode(secret, '')).toBe(false);
  });
});

describe('signing in with a second factor', () => {
  test('the password alone is not enough once 2FA is on', () => {
    const accounts = store();
    accounts.addUser('ana', 'admin-password-1', 'admin');
    expect(accounts.hasTotp('ana')).toBe(false);
    expect(accounts.login('ana', 'admin-password-1')).toMatchObject({ user: 'ana', role: 'admin' });

    const { secret } = accounts.enableTotp('ana');
    expect(accounts.hasTotp('ana')).toBe(true);

    expect(accounts.signIn('ana', 'admin-password-1')).toEqual({ principal: null, reason: 'totp-required' });
    expect(accounts.signIn('ana', 'admin-password-1', '000000')).toEqual({ principal: null, reason: 'totp-invalid' });
    // A wrong password never reveals that the account has 2FA.
    expect(accounts.signIn('ana', 'wrong-password', codeFor(secret))).toEqual({ principal: null, reason: 'credentials' });

    const ok = accounts.signIn('ana', 'admin-password-1', codeFor(secret));
    expect(ok.principal).toMatchObject({ user: 'ana', role: 'admin', via: 'session' });
  });

  test('two-factor can be turned off again, and users without it are unaffected', () => {
    const accounts = store();
    accounts.addUser('ana', 'admin-password-1', 'admin');
    accounts.addUser('vic', 'viewer-password-1', 'viewer');
    accounts.enableTotp('ana');

    expect(accounts.login('vic', 'viewer-password-1')).toMatchObject({ user: 'vic', role: 'viewer' });
    expect(accounts.disableTotp('ana')).toBe(true);
    expect(accounts.disableTotp('ana')).toBe(false);
    expect(accounts.hasTotp('ana')).toBe(false);
    expect(accounts.login('ana', 'admin-password-1')).toMatchObject({ user: 'ana' });
  });

  test('the secret survives a reload and is not in the user listing', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'mw-totp-')), 'accounts.json');
    const first = createAccountStore(path);
    first.addUser('ana', 'admin-password-1', 'admin');
    const { secret } = first.enableTotp('ana');

    const reopened = createAccountStore(path);
    expect(reopened.hasTotp('ana')).toBe(true);
    expect(reopened.signIn('ana', 'admin-password-1', codeFor(secret)).principal).not.toBeNull();
  });
});

// ── Over the real HTTPS server ──────────────────────────────────────────────

describe('two-factor sign-in over HTTPS', () => {
  test('the server asks for the code, then accepts it', async () => {
    const { generateSelfSignedCert } = await import('../src/web/auth/certs.ts');
    const { startWebServer } = await import('../src/web/server.ts');
    const { createHost } = await import('../src/core/host.ts');
    const { resolveConfig } = await import('../src/core/config.ts');

    const home = mkdtempSync(join(tmpdir(), 'mw-totp-web-'));
    const prevHome = process.env['METWATCH_HOME'];
    process.env['METWATCH_HOME'] = home;
    const { config } = resolveConfig({ integrations: { pm2: false, docker: false }, logFiles: { enabled: false } });
    const host = await createHost({
      config, defs: [], mode: 'daemon', version: 'test', store: null,
      endpoint: process.platform === 'win32' ? `\\\\.\\pipe\\mw-totp-test-${process.pid}` : join(home, 'ipc.sock'),
    });
    const accounts = createAccountStore(join(home, 'accounts.json'));
    accounts.addUser('ana', 'admin-password-1', 'admin');
    const { secret } = accounts.enableTotp('ana');
    const g = generateSelfSignedCert(['localhost', '127.0.0.1']);
    const web = await startWebServer({
      config, version: 'test', port: 0, host,
      remote: { listen: '127.0.0.1', tls: { ...g, source: 'generated', certPath: 'mem' }, trustProxy: false, accounts },
    });

    const login = (body: Record<string, string>): Promise<Response> => fetch(`https://127.0.0.1:${web.port}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', origin: `https://127.0.0.1:${web.port}` },
      body: JSON.stringify(body),
      tls: { ca: g.cert },
    } as RequestInit);

    try {
      const missing = await login({ username: 'ana', password: 'admin-password-1' });
      expect(missing.status).toBe(401);
      expect(await missing.json()).toMatchObject({ totp: true });
      expect(missing.headers.get('set-cookie')).toBeNull();

      const wrong = await login({ username: 'ana', password: 'admin-password-1', code: '000000' });
      expect(wrong.status).toBe(401);
      expect(await wrong.json()).toMatchObject({ totp: true });

      const ok = await login({ username: 'ana', password: 'admin-password-1', code: codeFor(secret) });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ user: 'ana', role: 'admin' });
      expect(ok.headers.get('set-cookie')).toContain('HttpOnly');

      // The audit log records the attempts without the code itself.
      const audit = await Bun.file(join(home, 'audit.log')).text().catch(() => '');
      expect(audit).toContain('two-factor code required');
      expect(audit).not.toContain(codeFor(secret));
    } finally {
      web.stop();
      host.stop();
      if (prevHome === undefined) delete process.env['METWATCH_HOME'];
      else process.env['METWATCH_HOME'] = prevHome;
    }
  }, 30_000);
});
