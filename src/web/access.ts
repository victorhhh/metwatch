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
}

const isLoopback = (addr: string): boolean => addr === '127.0.0.1' || addr === '::1' || addr === 'localhost';

/**
 * Remote access settings, or null for local-only. Throws with an actionable
 * message when the combination would be unsafe or can't work.
 */
export function resolveRemoteAccess(web: WebConfig, overrides: AccessOverrides = {}): RemoteAccess | null {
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
    tls: web.https ? loadTls(web.tls) : null,
    trustProxy: web.trustProxy,
    accounts,
  };
}
