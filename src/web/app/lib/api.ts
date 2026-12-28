// ---------------------------------------------------------------------------
// REST helpers (same-origin, session cookie).
// ---------------------------------------------------------------------------

import { serverPath } from './context.ts';
import type {
  ActionResult, AlertTestResult, AlertsConfig, ConfiguredProcess, HistoryPoint, LogLine, MonitorEvent, ProcessAction, ServerEntry, ServerSummary,
} from '../../protocol.ts';

const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 20_000;

/** fetch with a deadline, so a stalled connection never leaves the UI waiting forever. */
async function fetchWithTimeout(path: string, init: RequestInit, timeoutMs: number, local = false): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    // Requests go to the server being shown, unless they concern this computer's own dashboard.
    return await fetch(local ? path : serverPath(path), { ...init, credentials: 'same-origin', signal: ctl.signal });
  } catch (err) {
    if (ctl.signal.aborted) throw new Error('MetWatch did not answer in time. Check your connection and try again.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson<T>(path: string): Promise<T> {
  const attempt = () => fetchWithTimeout(path, { headers: { accept: 'application/json' } }, READ_TIMEOUT_MS);
  // Reads are safe to repeat once.
  const res = await attempt().catch(attempt);
  const body = await res.json() as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

export async function fetchHistory(name: string, minutes: number): Promise<HistoryPoint[]> {
  const q = new URLSearchParams({ name, minutes: String(minutes) });
  return (await getJson<{ points: HistoryPoint[] }>(`/api/history?${q}`)).points;
}

export async function fetchEvents(opts: { limit?: number; process?: string } = {}): Promise<MonitorEvent[]> {
  const q = new URLSearchParams({ limit: String(opts.limit ?? 200) });
  if (opts.process) q.set('process', opts.process);
  return (await getJson<{ events: MonitorEvent[] }>(`/api/events?${q}`)).events;
}

export async function fetchLogs(name: string, lines = 500, window?: { since: number; until: number }): Promise<LogLine[]> {
  const q = new URLSearchParams({ name, lines: String(lines) });
  if (window) {
    q.set('since', String(Math.max(1, Math.floor(window.since))));
    q.set('until', String(Math.ceil(window.until)));
  }
  return (await getJson<{ lines: LogLine[] }>(`/api/logs?${q}`)).lines;
}

export async function runAction(name: string, action: ProcessAction): Promise<ActionResult> {
  try {
    const res = await fetchWithTimeout(`/api/processes/${encodeURIComponent(name)}/${action}`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    }, WRITE_TIMEOUT_MS);
    const body = await res.json() as ActionResult & { error?: string };
    return res.ok ? body : { ok: false, message: body.message ?? body.error ?? `Request failed (${res.status})` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function sendJson<T>(method: 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
  const res = await fetchWithTimeout(path, {
    method,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, WRITE_TIMEOUT_MS);
  const data = await res.json() as T & { error?: string; message?: string };
  if (!res.ok) throw new Error(data.error ?? data.message ?? `Request failed (${res.status})`);
  return data;
}

const asResult = async (run: () => Promise<ActionResult>): Promise<ActionResult> => {
  try {
    return await run();
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
};

export async function fetchConfigured(): Promise<ConfiguredProcess[]> {
  return (await getJson<{ processes: ConfiguredProcess[] }>('/api/configured')).processes;
}

export const startConfigured = (name: string): Promise<ActionResult> =>
  asResult(() => sendJson<ActionResult>('POST', `/api/configured/${encodeURIComponent(name)}/start`));

export const startProcess = (def: NewProcess): Promise<ActionResult> =>
  asResult(() => sendJson<ActionResult>('POST', '/api/processes', def));

export const fetchAlerts = (): Promise<{ alerts: AlertsConfig; configFile: string }> => getJson('/api/alerts');

export const saveAlerts = (alerts: AlertsConfig): Promise<ActionResult> =>
  asResult(() => sendJson<ActionResult>('PUT', '/api/alerts', alerts));

export async function testAlerts(): Promise<AlertTestResult[]> {
  return (await sendJson<{ results: AlertTestResult[] }>('POST', '/api/alerts/test')).results;
}

export interface NewProcess {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  autoRestart: boolean;
}

/** Servers saved with `mw remote add` on this computer, with their status. */
export async function fetchServers(): Promise<{ servers: ServerEntry[]; central: boolean }> {
  const res = await fetchWithTimeout('/api/servers', { headers: { accept: 'application/json' } }, 20_000, true);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json() as Promise<{ servers: ServerEntry[]; central: boolean }>;
}

/** This computer's own summary. */
export async function fetchLocalSummary(): Promise<ServerSummary> {
  const res = await fetchWithTimeout('/api/summary', { headers: { accept: 'application/json' } }, 15_000, true);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json() as Promise<ServerSummary>;
}
