// ---------------------------------------------------------------------------
// Resolve how the dashboard is exposed, from config (web.*) and CLI flags.
// Shared by `mw web` and the daemon so both apply the same rules.
// ---------------------------------------------------------------------------

import { isIP } from 'net';
import type { WebConfig } from '../types/config.types.ts';
import { createAccountStore } from './auth/accounts.ts';
import { loadTls } from './auth/certs.ts';
import type { RemoteAccess } from './server.ts';

export interface AccessOverrides {
  remote?: boolean;
  listen?: string;
  /** Progress messages while a Let's Encrypt certificate is ordered. */
  log?: (message: string) => void;
}

const isLoopback = (addr: string): boolean => addr === '127.0.0.1' || addr === '::1' || addr === 'localhost';

async function resolveTls(web: WebConfig, log?: (message: string) => void): Promise<ReturnType<typeof loadTls>> {
  if (!web.acme) return loadTls(web.tls);
  // Imported here so the ACME client is never loaded without a domain.
  const { ensureCertificate } = await import('./auth/acme.ts');
  const { certFingerprint } = await import('./auth/certs.ts');
  const { cert, key, source } = await ensureCertificate(web.acme, { ...(log ? { log } : {}) });
  return {
    cert,
    key,
    // Clients trust this certificate through the CA, but the fingerprint is
    // still shown and pinned like any other.
    fingerprint: certFingerprint(cert),
    source: source === 'cache' ? 'acme-cached' : 'acme',
    certPath: `acme:${web.acme.domains[0]}`,
  };
}

/**
 * Remote access settings, or null for local-only. Throws with an actionable
 * message when the combination would be unsafe or can't work.
 *
 * Certificates, in order: Let's Encrypt when `web.acme` is set, the files in
 * `web.tls`, otherwise MetWatch's own self-signed certificate.
 */
export async function resolveRemoteAccess(web: WebConfig, overrides: AccessOverrides = {}): Promise<RemoteAccess | null> {
  const remote = overrides.remote ?? web.remote;
  if (!remote) return null;
  const listen = overrides.listen ?? web.listen;
  if (isIP(listen) === 0) throw new Error(`--listen must be an IP address (got "${listen}"), e.g. 0.0.0.0 for all interfaces.`);

  if (!web.https && !isLoopback(listen)) {
    // Passwords and session cookies would cross the network in clear text.
    throw new Error(
      'Remote access without HTTPS is only allowed behind a reverse proxy on this machine: '
      + 'set "web.listen" to "127.0.0.1" (and "web.trustProxy": true), or keep "web.https" on.',
    );
  }

  const accounts = createAccountStore();
  if (!accounts.hasUsers()) {
    throw new Error('Remote access needs at least one user. Create an admin first:\n  mw user add <name> --role admin');
  }
  return {
    listen,
    tls: web.https ? await resolveTls(web, overrides.log) : null,
    trustProxy: web.trustProxy,
    accounts,
  };
}
