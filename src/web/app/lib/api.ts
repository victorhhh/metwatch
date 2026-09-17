// ---------------------------------------------------------------------------
// REST helpers (same-origin, session cookie).
// ---------------------------------------------------------------------------

import type { ActionResult, HistoryPoint, LogLine, MonitorEvent, ProcessAction } from '../../protocol.ts';

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' } });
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

export async function fetchLogs(name: string, lines = 500): Promise<LogLine[]> {
  const q = new URLSearchParams({ name, lines: String(lines) });
  return (await getJson<{ lines: LogLine[] }>(`/api/logs?${q}`)).lines;
}

export async function runAction(name: string, action: ProcessAction): Promise<ActionResult> {
  const res = await fetch(`/api/processes/${encodeURIComponent(name)}/${action}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  const body = await res.json() as ActionResult & { error?: string };
  return res.ok ? body : { ok: false, message: body.message ?? body.error ?? `Request failed (${res.status})` };
}
