// ---------------------------------------------------------------------------
// Wait until a managed process is ready.
//
// Ready means every requested condition holds:
//   log  → a log line (since the current run started) matches the pattern
//   port → a TCP connection to localhost:<port> succeeds
// With no condition, "running" is enough. Fails fast if the process crashes
// or stops while waiting. Used by `mw wait` and the `wait_until_ready` MCP tool.
// ---------------------------------------------------------------------------

import net from 'net';
import { compileGrep } from './ipc.ts';
import { openIpcStream, requestOne } from './ipc-client.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';

export interface WaitOptions {
  name:      string;
  log?:      string;
  port?:     number;
  timeoutMs: number;
  endpoint?: string;
}

export interface WaitResult {
  ready:     boolean;
  name:      string;
  elapsedMs: number;
  /** Why waiting ended without success */
  reason?:   string;
  matchedLine?: string;
  process?:  ManagedProcess;
}

/** Resolve true if something accepts TCP connections on localhost:port. */
export function probePort(port: number, host: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (ok: boolean): void => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function portOpen(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([probePort(port, '127.0.0.1'), probePort(port, '::1')]);
  return v4 || v6;
}

export async function waitUntilReady(opts: WaitOptions): Promise<WaitResult> {
  const started = Date.now();
  const result = (partial: Omit<WaitResult, 'name' | 'elapsedMs'>): WaitResult =>
    ({ name: opts.name, elapsedMs: Date.now() - started, ...partial });

  let grep: RegExp | null;
  try {
    grep = compileGrep(opts.log);
  } catch (err) {
    return result({ ready: false, reason: `invalid log pattern: ${err instanceof Error ? err.message : String(err)}` });
  }

  const list = await requestOne({ type: 'list' }, opts.endpoint);
  const proc = list.type === 'list' ? list.processes.find(p => p.name === opts.name) : undefined;
  if (!proc) return result({ ready: false, reason: `no managed process named "${opts.name}"` });

  let logMatched: string | null = grep ? null : '';
  let portReady = opts.port === undefined;
  let failure: string | null = null;
  let latest: ManagedProcess = proc;

  // Lifecycle events: fail fast on crash/stop, track the latest state.
  const events = openIpcStream({ type: 'subscribe' }, (msg) => {
    if (msg.type !== 'event') return;
    const { name, payload } = msg.event;
    if (!('id' in payload) || payload.id !== opts.name) return;
    if (name === 'managed:crashed') failure = `process crashed (exit ${(payload as { exitCode: number | null }).exitCode ?? '?'})`;
    if (name === 'managed:stopped') failure = 'process was stopped';
  }, opts.endpoint);

  // Log pattern: history of the current run, then live lines.
  const logs = grep
    ? openIpcStream({
        type: 'logs', name: opts.name, lines: 1_000, follow: true, grep: opts.log,
        ...(proc.startedAt !== null ? { since: proc.startedAt } : {}),
      }, (msg) => {
        if (msg.type === 'log' && logMatched === null) logMatched = msg.line.line;
      }, opts.endpoint)
    : null;

  try {
    await Promise.all([events.connected, logs?.connected]);
    if (proc.status === 'crashed' || proc.status === 'stopped') {
      return result({ ready: false, reason: `process is ${proc.status}`, process: proc });
    }

    const deadline = started + opts.timeoutMs;
    while (Date.now() < deadline) {
      if (failure) break;
      if (!portReady && opts.port !== undefined) portReady = await portOpen(opts.port);
      if (portReady && logMatched !== null) {
        const now = await requestOne({ type: 'list' }, opts.endpoint);
        if (now.type === 'list') latest = now.processes.find(p => p.name === opts.name) ?? latest;
        return result({ ready: true, process: latest, ...(logMatched ? { matchedLine: logMatched } : {}) });
      }
      await new Promise(r => setTimeout(r, 250));
    }

    const pending = [
      logMatched === null ? `no log line matched /${opts.log}/` : null,
      !portReady ? `port ${opts.port} not accepting connections` : null,
    ].filter(Boolean).join('; ');
    try {
      const now = await requestOne({ type: 'list' }, opts.endpoint);
      if (now.type === 'list') latest = now.processes.find(p => p.name === opts.name) ?? latest;
    } catch {
      // report the last known state
    }
    return result({ ready: false, reason: failure ?? `timed out after ${opts.timeoutMs}ms (${pending})`, process: latest });
  } finally {
    events.stream.close();
    logs?.stream.close();
  }
}
