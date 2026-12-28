// ---------------------------------------------------------------------------
// IPC protocol
//
// Shared by the instance that owns managed processes (server, ipc-server.ts:
// the TUI or the headless daemon) and its clients (ipc-client.ts: CLI
// commands, the TUI attached to a daemon, and the MCP server).
//
// Transport: a per-user local endpoint
//   Windows      → named pipe  \\.\pipe\metwatch-<user>
//   macOS/Linux  → unix socket <tmpdir>/metwatch-<user>.sock (mode 0600)
// Framing: newline-delimited JSON, one message per line, one request per
// connection. Streaming requests (logs with follow, subscribe) stay open
// until the client disconnects.
//
// Security: anyone who can connect can start commands as this user, so the
// endpoint must stay private to the user (see ipc-server.ts).
// ---------------------------------------------------------------------------

import os from 'os';
import { join } from 'path';
import type { ManagedProcess, ManagedProcessDef } from '../types/managed-process.types.ts';
import type { LogLine } from './log-manager.ts';
import type { EventMap } from './event-bus.ts';
import type { Snapshot } from './snapshot.ts';
import type { HistoryPoint, MonitorEvent } from './monitor.ts';
import type { AlertsConfig } from '../types/config.types.ts';
import { parseManagedProcessDef } from './config.ts';

export const PROTOCOL_VERSION = 4;
export const MAX_GREP_LENGTH = 200;
export const MAX_SNAPSHOT_TOP = 100;
/** Up to 90 days; the instance keeps 24h in memory and the rest in its database. */
export const MAX_HISTORY_MINUTES = 90 * 24 * 60;
export const MAX_EVENTS_LIMIT = 500;

export interface InstanceInfo {
  mode:      'tui' | 'daemon';
  pid:       number;
  version:   string;
  protocol:  number;
  cwd:       string;
  startedAt: number;
  /** Port of the web dashboard served by this instance (daemon --web), if any. */
  webPort?:  number | null;
  /** True when that dashboard accepts remote sign-ins. */
  webRemote?: boolean;
}

import type { AlertTestResult, ConfiguredProcess } from '../types/monitor.types.ts';
export type { AlertTestResult, ConfiguredProcess };

/** Bus events an instance forwards to `subscribe` clients. */
export const FORWARDED_EVENTS = [
  'managed:started',
  'managed:stopped',
  'managed:crashed',
  'managed:restarted',
  'managed:removed',
  'log:line',
  'metrics:runtime:updated',
  'monitor:event',
] as const satisfies ReadonlyArray<keyof EventMap>;

export type ForwardedEventName = (typeof FORWARDED_EVENTS)[number];
export type ForwardedEvent = { [K in ForwardedEventName]: { name: K; payload: EventMap[K] } }[ForwardedEventName];

export type IpcRequest =
  | { type: 'info' }
  | { type: 'list' }
  /** `name: 'all'` merges every process. `since` / `until` are unix ms; `grep` a regex source. */
  | { type: 'logs'; name: string; lines: number; follow: boolean; since?: number; until?: number; grep?: string }
  /** `all` = every MetWatch process; `pm2:all` = every PM2 app. */
  | { type: 'stop'; name: string }
  | { type: 'restart'; name: string }
  /** Zero-downtime reload for PM2 cluster apps; restart otherwise. */
  | { type: 'reload'; name: string }
  /** Stop a MetWatch process and take it off the list (and off the saved list). One name, never `all`. */
  | { type: 'remove'; name: string }
  | { type: 'start'; def: ManagedProcessDef }
  | { type: 'history'; name: string; minutes: number }
  | { type: 'events'; limit: number; since?: number; process?: string }
  | { type: 'snapshot'; top: number }
  | { type: 'subscribe' }
  | { type: 'shutdown' }
  /** Alert rules in effect and the config file they are saved to. */
  | { type: 'alerts' }
  /** Replace alert rules and save them to the instance's config file. Validated by the host. */
  | { type: 'setAlerts'; alerts: unknown }
  | { type: 'testAlerts' }
  /** Processes defined in the instance's config (or saved with `mw save`). */
  | { type: 'configured' }
  | { type: 'startConfigured'; name: string }
  /** Link (with session token) of the web dashboard served by this instance. */
  | { type: 'webLink' };

export type IpcResponse =
  | { type: 'info'; info: InstanceInfo }
  | { type: 'list'; processes: ManagedProcess[] }
  | { type: 'log';  line: LogLine }
  /** Sent when a non-follow `logs` request has written all buffered lines. */
  | { type: 'end' }
  | { type: 'ok';    message: string; process?: ManagedProcess }
  | { type: 'error'; message: string }
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'history'; name: string; points: HistoryPoint[] }
  | { type: 'events'; events: MonitorEvent[] }
  | { type: 'event'; event: ForwardedEvent }
  | { type: 'alerts'; alerts: AlertsConfig; configFile: string }
  | { type: 'alertTest'; results: AlertTestResult[] }
  | { type: 'configured'; processes: ConfiguredProcess[] }
  /** Remote dashboards: `urls` per interface and the TLS fingerprint; no token. */
  | { type: 'webLink'; url: string | null; urls?: string[]; remote?: boolean; fingerprint?: string | null };

export function safeUserName(): string {
  let name = '';
  try {
    name = os.userInfo().username;
  } catch {
    name = process.env['USER'] ?? process.env['USERNAME'] ?? '';
  }
  return name.replace(/[^A-Za-z0-9_.-]/g, '_') || 'default';
}

export function getIpcEndpoint(platform: NodeJS.Platform = process.platform): string {
  const user = safeUserName();
  return platform === 'win32'
    ? `\\\\.\\pipe\\metwatch-${user}`
    : join(os.tmpdir(), `metwatch-${user}.sock`);
}

export function encodeMessage(msg: IpcRequest | IpcResponse): string {
  return JSON.stringify(msg) + '\n';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v !== '';
}

function positiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

/** Validate an incoming request line. Returns null for anything malformed. */
export function parseRequest(line: string): IpcRequest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;

  switch (raw['type']) {
    case 'info':      return { type: 'info' };
    case 'list':      return { type: 'list' };
    case 'subscribe': return { type: 'subscribe' };
    case 'shutdown':  return { type: 'shutdown' };
    case 'alerts':     return { type: 'alerts' };
    case 'testAlerts': return { type: 'testAlerts' };
    case 'configured': return { type: 'configured' };
    case 'webLink':    return { type: 'webLink' };

    case 'setAlerts':
      return isRecord(raw['alerts']) ? { type: 'setAlerts', alerts: raw['alerts'] } : null;

    case 'startConfigured': {
      const { name } = raw;
      return nonEmptyString(name) ? { type: 'startConfigured', name } : null;
    }

    case 'logs': {
      const { name, lines, follow, since, until, grep } = raw;
      if (!nonEmptyString(name) || !positiveInt(lines)) return null;
      if (since !== undefined && !(typeof since === 'number' && Number.isFinite(since))) return null;
      if (until !== undefined && !(typeof until === 'number' && Number.isFinite(until))) return null;
      if (grep !== undefined && !(typeof grep === 'string' && grep.length <= MAX_GREP_LENGTH)) return null;
      const req: IpcRequest = { type: 'logs', name, lines, follow: follow === true };
      if (since !== undefined) req.since = since;
      if (until !== undefined) req.until = until;
      if (grep !== undefined && grep !== '') req.grep = grep;
      return req;
    }

    case 'stop':
    case 'restart':
    case 'reload':
    case 'remove': {
      const { name } = raw;
      if (!nonEmptyString(name)) return null;
      return { type: raw['type'], name };
    }

    case 'history': {
      const { name, minutes } = raw;
      if (!nonEmptyString(name) || !positiveInt(minutes) || minutes > MAX_HISTORY_MINUTES) return null;
      return { type: 'history', name, minutes };
    }

    case 'events': {
      const { limit, since, process: proc } = raw;
      if (!positiveInt(limit) || limit > MAX_EVENTS_LIMIT) return null;
      if (since !== undefined && !(typeof since === 'number' && Number.isFinite(since))) return null;
      if (proc !== undefined && !nonEmptyString(proc)) return null;
      const req: IpcRequest = { type: 'events', limit };
      if (since !== undefined) req.since = since;
      if (proc !== undefined) req.process = proc;
      return req;
    }

    case 'start': {
      const result = parseManagedProcessDef(raw['def'], 'def');
      return 'def' in result ? { type: 'start', def: result.def } : null;
    }

    case 'snapshot': {
      const { top } = raw;
      if (!positiveInt(top) || top > MAX_SNAPSHOT_TOP) return null;
      return { type: 'snapshot', top };
    }

    default:
      return null;
  }
}

/** Parse a response line from the server. Trusts the shape (same codebase). */
export function parseResponse(line: string): IpcResponse | null {
  try {
    const raw: unknown = JSON.parse(line);
    return isRecord(raw) && typeof raw['type'] === 'string' ? (raw as IpcResponse) : null;
  } catch {
    return null;
  }
}

/** Compile a client-supplied grep pattern (case-insensitive). Throws on invalid regex. */
export function compileGrep(pattern: string | undefined): RegExp | null {
  if (pattern === undefined || pattern === '') return null;
  if (pattern.length > MAX_GREP_LENGTH) throw new Error(`grep pattern longer than ${MAX_GREP_LENGTH} characters`);
  return new RegExp(pattern, 'i');
}
