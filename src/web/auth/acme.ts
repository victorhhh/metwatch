// ---------------------------------------------------------------------------
// Let's Encrypt certificates (ACME, HTTP-01).
//
// The self-signed certificate is fine for a laptop on a pinned connection, but
// a server with a real domain deserves a certificate browsers already trust.
// MetWatch asks for one itself:
//
//   1. an account key is created once and kept in <data dir>/acme
//   2. the order is validated over HTTP-01: a small HTTP server answers
//      /.well-known/acme-challenge/<token> on port 80 (or behind a proxy that
//      forwards that path to `httpPort`)
//   3. certificate and key are written next to the account key, mode 0600, and
//      reused until they are close to expiring
//
// Nothing here runs unless `web.acme` is configured: a MetWatch with no domain
// never talks to a certificate authority.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { X509Certificate } from 'crypto';
import { dataDir, writeFileAtomic } from '../../utils/paths.ts';
import type { AcmeConfig } from '../../types/config.types.ts';

/** Renew this long before the certificate runs out (Let's Encrypt lasts 90 days). */
export const RENEW_BEFORE_DAYS = 30;

export interface AcmeCertificate {
  cert: string;
  key: string;
  /** Where the certificate came from, for the startup message. */
  source: 'cache' | 'issued';
  expiresAt: number;
}

export function acmeDir(): string {
  return join(dataDir(), 'acme');
}

/** Directory URL of the CA: the two Let's Encrypt endpoints, or a custom one. */
export function directoryUrl(directory: AcmeConfig['directory']): string {
  switch (directory) {
    case 'staging': return 'https://acme-staging-v02.api.letsencrypt.org/directory';
    case 'letsencrypt': return 'https://acme-v02.api.letsencrypt.org/directory';
    default: return directory;
  }
}

/** Expiry of a PEM certificate in unix ms, or null when it can't be read. */
export function certificateExpiry(pem: string): number | null {
  try {
    const at = Date.parse(new X509Certificate(pem).validTo);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/** Whether a certificate should be replaced now (missing, unreadable or expiring). */
export function needsRenewal(pem: string | null, now = Date.now(), beforeDays = RENEW_BEFORE_DAYS): boolean {
  if (!pem) return true;
  const expiry = certificateExpiry(pem);
  if (expiry === null) return true;
  return expiry - now < beforeDays * 24 * 60 * 60 * 1000;
}

/** Names the certificate must cover, primary first. */
export function certificateNames(config: AcmeConfig): string[] {
  return [...new Set(config.domains.map(d => d.trim().toLowerCase()).filter(Boolean))];
}

/** True when a cached certificate still covers every configured domain. */
export function covers(pem: string, names: string[]): boolean {
  try {
    const cert = new X509Certificate(pem);
    const subject = [cert.subjectAltName ?? '']
      .join(',')
      .split(',')
      .map(part => part.trim().replace(/^DNS:/, '').toLowerCase())
      .filter(Boolean);
    return names.every(name => subject.includes(name));
  } catch {
    return false;
  }
}

interface Paths { account: string; cert: string; key: string }

function paths(names: string[]): Paths {
  const dir = acmeDir();
  // The primary domain names the files; extra names ride along inside the cert.
  const primary = (names[0] ?? 'server').replace(/[^a-z0-9.-]/gi, '_');
  return { account: join(dir, 'account.key'), cert: join(dir, `${primary}.crt`), key: join(dir, `${primary}.key`) };
}

const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf-8') : null);

/**
 * Serve the HTTP-01 challenge responses. Deliberately answers nothing else:
 * this is a temporary server on a port that is often public.
 */
function challengeServer(port: number, tokens: Map<string, string>): { stop: () => void } {
  const server = Bun.serve({
    port,
    hostname: '0.0.0.0',
    development: false,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const prefix = '/.well-known/acme-challenge/';
      if (!path.startsWith(prefix)) return new Response('Not found', { status: 404 });
      const body = tokens.get(path.slice(prefix.length));
      return body
        ? new Response(body, { headers: { 'content-type': 'text/plain' } })
        : new Response('Not found', { status: 404 });
    },
  });
  return { stop: () => void server.stop(true) };
}

export interface EnsureOptions {
  /** Ignore the cached certificate and order a new one. */
  force?: boolean;
  now?: () => number;
  /** Progress messages (`mw web` prints them). */
  log?: (message: string) => void;
}

/**
 * The certificate for `config`, from disk when it is still good, otherwise
 * ordered from the CA. Throws with an actionable message when the order fails.
 */
export async function ensureCertificate(config: AcmeConfig, opts: EnsureOptions = {}): Promise<AcmeCertificate> {
  const now = opts.now ?? Date.now;
  const names = certificateNames(config);
  if (names.length === 0) throw new Error('web.acme.domains needs at least one domain name.');
  const log = opts.log ?? (() => undefined);
  const file = paths(names);
  mkdirSync(acmeDir(), { recursive: true });

  const cachedCert = read(file.cert);
  const cachedKey = read(file.key);
  if (!opts.force && cachedCert && cachedKey && !needsRenewal(cachedCert, now()) && covers(cachedCert, names)) {
    return { cert: cachedCert, key: cachedKey, source: 'cache', expiresAt: certificateExpiry(cachedCert) ?? 0 };
  }

  // Loaded here so the dependency only costs something when a domain is configured.
  const acme = (await import('acme-client')).default;

  let accountKey = read(file.account);
  if (!accountKey) {
    accountKey = (await acme.crypto.createPrivateKey()).toString();
    writeFileAtomic(file.account, accountKey, 0o600);
  }

  const client = new acme.Client({ directoryUrl: directoryUrl(config.directory), accountKey });
  const [key, csr] = await acme.crypto.createCsr({ commonName: names[0]!, altNames: names.slice(1) });

  const tokens = new Map<string, string>();
  const responder = challengeServer(config.httpPort, tokens);
  log(`Asking ${config.directory === 'staging' ? 'the Let\'s Encrypt staging CA' : 'Let\'s Encrypt'} for a certificate for ${names.join(', ')}…`);
  try {
    const cert = await client.auto({
      csr,
      email: config.email,
      termsOfServiceAgreed: true,
      challengePriority: ['http-01'],
      challengeCreateFn: async (_authz, challenge, keyAuthorization) => {
        tokens.set(challenge.token, keyAuthorization);
      },
      challengeRemoveFn: async (_authz, challenge) => {
        tokens.delete(challenge.token);
      },
    });
    const pem = cert.toString();
    const pemKey = key.toString();
    writeFileAtomic(file.cert, pem, 0o600);
    writeFileAtomic(file.key, pemKey, 0o600);
    log(`Certificate issued, valid until ${new Date(certificateExpiry(pem) ?? 0).toDateString()}.`);
    return { cert: pem, key: pemKey, source: 'issued', expiresAt: certificateExpiry(pem) ?? 0 };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not get a certificate for ${names.join(', ')}: ${detail}\n`
      + `The CA must reach http://${names[0]}/.well-known/acme-challenge/ on port 80 `
      + `(MetWatch answered on port ${config.httpPort}). Check DNS, the firewall and any reverse proxy, `
      + 'or use "directory": "staging" while testing.',
    );
  } finally {
    responder.stop();
  }
}
