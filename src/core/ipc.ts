// ---------------------------------------------------------------------------
// IPC protocol
//
// Shared by the TUI (server, ipc-server.ts) and the out-of-process CLI
// commands `mw list | logs | stop` (client, cli/ipc-client.ts).
//
// Transport: a per-user local endpoint
//   Windows      → named pipe  \\.\pipe\metwatch-<user>
//   macOS/Linux  → unix socket <tmpdir>/metwatch-<user>.sock (mode 0600)
// Framing: newline-delimited JSON, one message per line.
// ---------------------------------------------------------------------------

import os from 'os';
import { join } from 'path';
import type { ManagedProcess } from '../types/managed-process.types.ts';
import type { LogLine } from './log-manager.ts';

export type IpcRequest =
  | { type: 'list' }
  | { type: 'logs'; name: string; lines: number; follow: boolean }
  | { type: 'stop'; name: string };

export type IpcResponse =
  | { type: 'list'; processes: ManagedProcess[] }
  | { type: 'log';  line: LogLine }
  /** Sent when a non-follow `logs` request has written all buffered lines. */
  | { type: 'end' }
  | { type: 'ok';    message: string }
  | { type: 'error'; message: string };

function safeUserName(): string {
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
    case 'list':
      return { type: 'list' };
    case 'logs': {
      const { name, lines, follow } = raw;
      if (typeof name !== 'string' || name === '') return null;
      if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 1) return null;
      return { type: 'logs', name, lines, follow: follow === true };
    }
    case 'stop': {
      const { name } = raw;
      if (typeof name !== 'string' || name === '') return null;
      return { type: 'stop', name };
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
