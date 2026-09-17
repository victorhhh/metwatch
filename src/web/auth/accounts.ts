// ---------------------------------------------------------------------------
// Accounts for remote access: users (browser login) and API tokens (remote
// terminal, central dashboards), each with a role.
//
//   admin   everything: restart / stop / reload, start processes, alerts
//   viewer  read only: metrics, processes, logs, history, events
//
// Stored in <data dir>/accounts.json (0600). Passwords are hashed with
// argon2id (Bun's built-in); hashes written by older versions (scrypt) still
// work and are upgraded on the next successful sign-in. Tokens are random and
// only their SHA-256 is stored, so a leaked file doesn't reveal a usable
// token. The file is re-read when it changes, so `mw user` and `mw token`
// take effect in a running daemon without a restart.
// ---------------------------------------------------------------------------

import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { dataDir, writeFileAtomic } from '../../utils/paths.ts';

export type Role = 'admin' | 'viewer';

export interface User {
  name: string;
  role: Role;
  /** argon2id (PHC string); older entries may be scrypt$N$r$p$salt$hash */
  password: string;
  createdAt: number;
}

export interface ApiToken {
  id: string;
  /** Label, e.g. "laptop" or "central dashboard" */
  name: string;
  /** Owner; the token never has more rights than this user */
  user: string;
  role: Role;
  /** sha256 hex of the token */
  hash: string;
  createdAt: number;
}

interface AccountsFile {
  version: 1;
  users: User[];
  tokens: ApiToken[];
}

export interface Principal {
  user: string;
  role: Role;
  via: 'session' | 'token' | 'local';
  tokenId?: string;
}

const TOKEN_PREFIX = 'mwt_';
/** Only used to read hashes written before argon2id. */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
export const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const MIN_PASSWORD = 10;

export function accountsPath(): string {
  return join(dataDir(), 'accounts.json');
}

export function hashPassword(password: string): string {
  return Bun.password.hashSync(password, { algorithm: 'argon2id' });
}

/** True when a hash should be replaced by a current one after a successful sign-in. */
export function isLegacyHash(stored: string): boolean {
  return stored.startsWith('scrypt$');
}

function verifyScrypt(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash!, 'base64url');
  const actual = scryptSync(password, Buffer.from(salt!, 'base64url'), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function verifyPassword(password: string, stored: string): boolean {
  if (isLegacyHash(stored)) return verifyScrypt(password, stored);
  try {
    return Bun.password.verifySync(password, stored);
  } catch {
    // Unknown or corrupt hash format.
    return false;
  }
}

// Compared against when a user doesn't exist, so response time doesn't reveal valid names.
const DUMMY_HASH = hashPassword(randomBytes(12).toString('hex'));

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD) return `Password must have at least ${MIN_PASSWORD} characters.`;
  if (password.length > 512) return 'Password is too long.';
  return null;
}

export interface AccountStore {
  users: () => User[];
  tokens: () => ApiToken[];
  hasUsers: () => boolean;
  addUser: (name: string, password: string, role: Role) => User;
  setPassword: (name: string, password: string) => void;
  setRole: (name: string, role: Role) => void;
  /** Removes the user and their tokens. */
  removeUser: (name: string) => boolean;
  /** Check a username/password; null when wrong (constant work either way). */
  login: (name: string, password: string) => Principal | null;
  /** Create a token for `user`; `role` is capped at the user's role. Returns the secret once. */
  createToken: (user: string, name: string, role?: Role) => { token: string; record: ApiToken };
  revokeToken: (idOrName: string) => number;
  /** Resolve a presented token; null when unknown or its user is gone. */
  checkToken: (token: string) => Principal | null;
  /** Current role of a user (null if removed) — sessions re-check on every request. */
  roleOf: (name: string) => Role | null;
}

export function createAccountStore(path: string = accountsPath()): AccountStore {
  let cache: AccountsFile = { version: 1, users: [], tokens: [] };
  let stamp = '';

  function read(): AccountsFile {
    if (!existsSync(path)) {
      stamp = '';
      cache = { version: 1, users: [], tokens: [] };
      return cache;
    }
    const st = statSync(path);
    const m = `${st.mtimeMs}:${st.size}`;
    if (m === stamp) return cache;
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<AccountsFile>;
    cache = {
      version: 1,
      users: Array.isArray(raw.users) ? raw.users.filter(u => typeof u?.name === 'string' && typeof u.password === 'string' && (u.role === 'admin' || u.role === 'viewer')) : [],
      tokens: Array.isArray(raw.tokens) ? raw.tokens.filter(t => typeof t?.hash === 'string' && typeof t.user === 'string' && (t.role === 'admin' || t.role === 'viewer')) : [],
    };
    stamp = m;
    return cache;
  }

  function write(data: AccountsFile): void {
    writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`, 0o600);
    cache = data;
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}`;
  }

  const findUser = (data: AccountsFile, name: string): User | undefined => data.users.find(u => u.name === name.toLowerCase());
  const cap = (a: Role, b: Role): Role => (a === 'admin' && b === 'admin' ? 'admin' : 'viewer');

  return {
    users: () => read().users.map(u => ({ ...u })),
    tokens: () => read().tokens.map(t => ({ ...t })),
    hasUsers: () => read().users.length > 0,

    addUser(name, password, role) {
      const data = read();
      const clean = name.toLowerCase();
      if (!USERNAME.test(clean)) throw new Error('Usernames use 2–32 letters, numbers, dots, dashes or underscores.');
      if (findUser(data, clean)) throw new Error(`User "${clean}" already exists.`);
      const problem = passwordProblem(password);
      if (problem) throw new Error(problem);
      const user: User = { name: clean, role, password: hashPassword(password), createdAt: Date.now() };
      write({ ...data, users: [...data.users, user] });
      return { ...user };
    },

    setPassword(name, password) {
      const data = read();
      const user = findUser(data, name);
      if (!user) throw new Error(`No user named "${name}".`);
      const problem = passwordProblem(password);
      if (problem) throw new Error(problem);
      write({ ...data, users: data.users.map(u => (u.name === user.name ? { ...u, password: hashPassword(password) } : u)) });
    },

    setRole(name, role) {
      const data = read();
      const user = findUser(data, name);
      if (!user) throw new Error(`No user named "${name}".`);
      write({
        ...data,
        users: data.users.map(u => (u.name === user.name ? { ...u, role } : u)),
        // Demoting a user also demotes their tokens.
        tokens: data.tokens.map(t => (t.user === user.name ? { ...t, role: cap(t.role, role) } : t)),
      });
    },

    removeUser(name) {
      const data = read();
      const user = findUser(data, name);
      if (!user) return false;
      write({ ...data, users: data.users.filter(u => u.name !== user.name), tokens: data.tokens.filter(t => t.user !== user.name) });
      return true;
    },

    login(name, password) {
      const data = read();
      const user = findUser(data, name);
      const ok = verifyPassword(password, user?.password ?? DUMMY_HASH);
      if (!ok || !user) return null;
      // Upgrade hashes written by older versions, now that the password is known good.
      if (isLegacyHash(user.password)) {
        try {
          write({ ...data, users: data.users.map(u => (u.name === user.name ? { ...u, password: hashPassword(password) } : u)) });
        } catch { /* read-only file: signing in still works */ }
      }
      return { user: user.name, role: user.role, via: 'session' };
    },

    createToken(userName, label, role) {
      const data = read();
      const user = findUser(data, userName);
      if (!user) throw new Error(`No user named "${userName}".`);
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const record: ApiToken = {
        id: randomBytes(6).toString('hex'),
        name: label.slice(0, 64) || 'token',
        user: user.name,
        role: cap(role ?? user.role, user.role),
        hash: sha256(token),
        createdAt: Date.now(),
      };
      write({ ...data, tokens: [...data.tokens, record] });
      return { token, record: { ...record } };
    },

    revokeToken(idOrName) {
      const data = read();
      const kept = data.tokens.filter(t => t.id !== idOrName && t.name !== idOrName);
      const removed = data.tokens.length - kept.length;
      if (removed > 0) write({ ...data, tokens: kept });
      return removed;
    },

    checkToken(token) {
      if (!token.startsWith(TOKEN_PREFIX)) return null;
      const data = read();
      const hash = Buffer.from(sha256(token), 'hex');
      const record = data.tokens.find(t => {
        const stored = Buffer.from(t.hash, 'hex');
        return stored.length === hash.length && timingSafeEqual(stored, hash);
      });
      if (!record) return null;
      const owner = findUser(data, record.user);
      if (!owner) return null;
      return { user: owner.name, role: cap(record.role, owner.role), via: 'token', tokenId: record.id };
    },

    roleOf(name) {
      return findUser(read(), name)?.role ?? null;
    },
  };
}
