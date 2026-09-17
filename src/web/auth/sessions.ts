// ---------------------------------------------------------------------------
// Browser sessions and login throttling for remote access.
//
// Sessions live in memory (a daemon restart signs everyone out): a random id in
// an HttpOnly, SameSite=Strict, Secure cookie, expiring after IDLE_MS without
// use or MAX_AGE_MS in total. The user's role is re-read from the account store
// on every request, so removing or demoting a user applies immediately.
//
// Throttling: after MAX_FAILURES failed logins within WINDOW_MS from one
// address or for one username, further attempts are refused until the window
// passes. Successful logins don't reset the per-address counter early.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'crypto';

export const SESSION_COOKIE = 'mw_session';
const IDLE_MS = 12 * 60 * 60_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60_000;

interface Session {
  user: string;
  createdAt: number;
  lastSeen: number;
}

export interface SessionStore {
  create: (user: string) => string;
  /** User of a valid session id (refreshes idle time), or null. */
  get: (id: string) => string | null;
  destroy: (id: string) => void;
  destroyUser: (user: string) => void;
}

const key = (id: string): string => createHash('sha256').update(id).digest('hex');

export function createSessionStore(now: () => number = Date.now): SessionStore {
  // Keyed by hash, so a heap dump doesn't hand out live cookies.
  const sessions = new Map<string, Session>();

  const sweep = (): void => {
    const t = now();
    for (const [k, s] of sessions) {
      if (t - s.lastSeen > IDLE_MS || t - s.createdAt > MAX_AGE_MS) sessions.delete(k);
    }
  };

  return {
    create(user) {
      sweep();
      const id = randomBytes(32).toString('base64url');
      sessions.set(key(id), { user, createdAt: now(), lastSeen: now() });
      return id;
    },
    get(id) {
      const s = sessions.get(key(id));
      if (!s) return null;
      const t = now();
      if (t - s.lastSeen > IDLE_MS || t - s.createdAt > MAX_AGE_MS) {
        sessions.delete(key(id));
        return null;
      }
      s.lastSeen = t;
      return s.user;
    },
    destroy(id) { sessions.delete(key(id)); },
    destroyUser(user) {
      for (const [k, s] of sessions) if (s.user === user) sessions.delete(k);
    },
  };
}

export interface LoginThrottle {
  /** Seconds to wait before another attempt, or 0 when allowed. */
  retryAfter: (address: string, username: string) => number;
  failed: (address: string, username: string) => void;
}

export function createLoginThrottle(now: () => number = Date.now): LoginThrottle {
  const failures = new Map<string, number[]>();

  const recent = (k: string): number[] => {
    const t = now();
    const list = (failures.get(k) ?? []).filter(at => t - at < WINDOW_MS);
    if (list.length === 0) failures.delete(k);
    else failures.set(k, list);
    return list;
  };

  const wait = (k: string): number => {
    const list = recent(k);
    if (list.length < MAX_FAILURES) return 0;
    return Math.ceil((list[0]! + WINDOW_MS - now()) / 1000);
  };

  return {
    retryAfter: (address, username) => Math.max(wait(`ip:${address}`), wait(`user:${username.toLowerCase()}`)),
    failed(address, username) {
      for (const k of [`ip:${address}`, `user:${username.toLowerCase()}`]) {
        failures.set(k, [...recent(k), now()]);
      }
    },
  };
}
