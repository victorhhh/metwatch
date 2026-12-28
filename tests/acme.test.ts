// Let's Encrypt certificates: directory selection, renewal windows and the
// on-disk cache. No test talks to a certificate authority.

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  acmeDir, certificateExpiry, certificateNames, covers, directoryUrl, ensureCertificate, needsRenewal, RENEW_BEFORE_DAYS,
} from '../src/web/auth/acme.ts';
import { generateSelfSignedCert } from '../src/web/auth/certs.ts';
import { resolveConfig } from '../src/core/config.ts';
import type { AcmeConfig } from '../src/types/config.types.ts';

const config = (over: Partial<AcmeConfig> = {}): AcmeConfig =>
  ({ domains: ['metwatch.example.com'], email: 'ops@example.com', directory: 'staging', httpPort: 8080, ...over });

/** Run `fn` with METWATCH_HOME pointing at a fresh directory. */
async function withHome<T>(fn: (home: string) => Promise<T> | T): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'mw-acme-'));
  const prev = process.env['METWATCH_HOME'];
  process.env['METWATCH_HOME'] = home;
  try {
    return await fn(home);
  } finally {
    if (prev === undefined) delete process.env['METWATCH_HOME'];
    else process.env['METWATCH_HOME'] = prev;
  }
}

describe('ACME configuration', () => {
  test('the directory is Let\'s Encrypt, its staging endpoint or a URL', () => {
    expect(directoryUrl('letsencrypt')).toBe('https://acme-v02.api.letsencrypt.org/directory');
    expect(directoryUrl('staging')).toContain('acme-staging-v02');
    expect(directoryUrl('https://ca.internal/dir')).toBe('https://ca.internal/dir');
  });

  test('the config accepts a domain with an email and rejects the rest', () => {
    const ok = resolveConfig({ web: { remote: true, acme: { domains: ['app.example.com', 'www.app.example.com'], email: 'ops@example.com' } } });
    expect(ok.warnings).toEqual([]);
    expect(ok.config.web.acme).toEqual({ domains: ['app.example.com', 'www.app.example.com'], email: 'ops@example.com', directory: 'letsencrypt', httpPort: 80 });

    expect(resolveConfig({ web: { acme: { domains: ['localhost'], email: 'ops@example.com' } } }).config.web.acme).toBeNull();
    expect(resolveConfig({ web: { acme: { domains: ['app.example.com'] } } }).config.web.acme).toBeNull();
    expect(resolveConfig({ web: { acme: null } }).config.web.acme).toBeNull();

    const staging = resolveConfig({ web: { acme: { domains: ['app.example.com'], email: 'ops@example.com', directory: 'staging', httpPort: 8080 } } });
    expect(staging.warnings).toEqual([]);
    expect(staging.config.web.acme).toMatchObject({ directory: 'staging', httpPort: 8080 });

    const bad = resolveConfig({ web: { acme: { domains: ['app.example.com'], email: 'ops@example.com', directory: 'ftp://ca', httpPort: 0 } } });
    expect(bad.warnings).toHaveLength(2);
    expect(bad.config.web.acme).toMatchObject({ directory: 'letsencrypt', httpPort: 80 });
  });

  test('domains are de-duplicated and lower-cased', () => {
    expect(certificateNames({ ...config(), domains: ['A.example.com', 'a.example.com ', 'b.example.com'] }))
      .toEqual(['a.example.com', 'b.example.com']);
  });
});

describe('renewal window', () => {
  const { cert } = generateSelfSignedCert(['app.example.com'], { days: 90 });

  test('expiry is read from the certificate', () => {
    const expiry = certificateExpiry(cert)!;
    const days = (expiry - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(88);
    expect(days).toBeLessThan(91);
    expect(certificateExpiry('not a certificate')).toBeNull();
  });

  test('renewal is due when it is missing, unreadable or close to expiring', () => {
    const expiry = certificateExpiry(cert)!;
    expect(needsRenewal(null)).toBe(true);
    expect(needsRenewal('garbage')).toBe(true);
    expect(needsRenewal(cert)).toBe(false);
    // One day before the renewal window opens, and one day after.
    expect(needsRenewal(cert, expiry - (RENEW_BEFORE_DAYS + 1) * 86_400_000)).toBe(false);
    expect(needsRenewal(cert, expiry - (RENEW_BEFORE_DAYS - 1) * 86_400_000)).toBe(true);
    expect(needsRenewal(cert, expiry + 1000)).toBe(true);
  });

  test('a certificate must cover every configured domain', () => {
    const two = generateSelfSignedCert(['a.example.com', 'b.example.com']).cert;
    expect(covers(two, ['a.example.com'])).toBe(true);
    expect(covers(two, ['a.example.com', 'b.example.com'])).toBe(true);
    expect(covers(two, ['a.example.com', 'c.example.com'])).toBe(false);
    expect(covers('garbage', ['a.example.com'])).toBe(false);
  });
});

describe('certificate cache', () => {
  test('a valid cached certificate is reused without contacting the CA', async () => {
    await withHome(async () => {
      const { cert, key } = generateSelfSignedCert(['metwatch.example.com'], { days: 90 });
      mkdirSync(acmeDir(), { recursive: true });
      writeFileSync(join(acmeDir(), 'metwatch.example.com.crt'), cert);
      writeFileSync(join(acmeDir(), 'metwatch.example.com.key'), key);

      const result = await ensureCertificate(config());
      expect(result.source).toBe('cache');
      expect(result.cert).toBe(cert);
      expect(result.key).toBe(key);
      expect(result.expiresAt).toBe(certificateExpiry(cert)!);
    });
  });

  test('a cached certificate is ignored when it misses a domain or is expiring', () => {
    // The decision never needs the network: ordering only starts once these say so.
    const { cert } = generateSelfSignedCert(['metwatch.example.com'], { days: 90 });
    expect(covers(cert, certificateNames(config()))).toBe(true);
    expect(covers(cert, certificateNames(config({ domains: ['metwatch.example.com', 'other.example.com'] })))).toBe(false);
    expect(needsRenewal(cert, certificateExpiry(cert)! - 10 * 86_400_000)).toBe(true);
  });

  test('an empty domain list is rejected before anything is written', async () => {
    await withHome(async () => {
      expect(ensureCertificate(config({ domains: [] }))).rejects.toThrow('needs at least one domain');
    });
  });
});
