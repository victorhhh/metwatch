// ---------------------------------------------------------------------------
// CLI commands: history / events
//
// Both are recorded by the running instance (dashboard or daemon):
//   history  CPU/memory of a managed process, one point per minute, 24h
//   events   lifecycle events and alerts
// ---------------------------------------------------------------------------

import { HELP_EVENTS, HELP_HISTORY } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { MAX_EVENTS_LIMIT, MAX_HISTORY_MINUTES } from '../../core/ipc.ts';
import { requestOne } from '../../core/ipc-client.ts';
import { parseDuration } from '../../utils/duration.ts';
import { formatBytesCompact } from '../../utils/formatters.ts';

export async function runHistory(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    last: { type: 'string' },
    json: { type: 'boolean' },
  }, HELP_HISTORY);
  if (values.help) return void console.log(HELP_HISTORY);

  const json = values.json === true;
  const [name] = positionals;
  if (!name) fail('missing process name', { json, code: EXIT_USAGE, help: HELP_HISTORY });
  const ms = parseDuration(values.last ?? '1h');
  if (ms === null || ms < 60_000) fail('--last must be a duration of at least 1m, e.g. 30m or 6h', { json, code: EXIT_USAGE });
  const minutes = Math.min(MAX_HISTORY_MINUTES, Math.round(ms / 60_000));

  try {
    const res = await requestOne({ type: 'history', name, minutes });
    if (res.type !== 'history') fail('unexpected reply from MetWatch', { json });
    if (json) return printJson({ name, minutes, points: res.points });
    if (res.points.length === 0) {
      console.log(`No samples for ${name} in the last ${minutes} minutes yet (one sample per minute).`);
      return;
    }
    const mem = res.points.map(p => p.memory).filter((m): m is number => m !== null);
    const cpu = res.points.map(p => p.cpu).filter((c): c is number => c !== null);
    const avg = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    console.log(`${name} · last ${minutes} min · ${res.points.length} samples`);
    if (cpu.length > 0) console.log(`CPU     avg ${avg(cpu).toFixed(1)}%  max ${Math.max(...cpu).toFixed(1)}%`);
    if (mem.length > 0) console.log(`Memory  avg ${formatBytesCompact(avg(mem))}  max ${formatBytesCompact(Math.max(...mem))}  now ${formatBytesCompact(mem[mem.length - 1]!)}`);
    console.log('');
    for (const p of res.points.slice(-15)) {
      const time = new Date(p.at).toLocaleTimeString([], { hour12: false });
      console.log(`${time}  cpu ${p.cpu === null ? '   -' : `${p.cpu.toFixed(1)}%`.padStart(6)}  mem ${p.memory === null ? '-' : formatBytesCompact(p.memory).padStart(6)}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
}

export async function runEvents(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    since: { type: 'string' },
    limit: { type: 'string' },
    json:  { type: 'boolean' },
  }, HELP_EVENTS);
  if (values.help) return void console.log(HELP_EVENTS);

  const json = values.json === true;
  const limit = values.limit === undefined ? 50 : Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS_LIMIT) {
    fail(`--limit must be between 1 and ${MAX_EVENTS_LIMIT}`, { json, code: EXIT_USAGE });
  }
  let since: number | undefined;
  if (values.since !== undefined) {
    const ms = parseDuration(values.since);
    if (ms === null) fail('--since must be a duration like 30m or 2h', { json, code: EXIT_USAGE });
    since = Date.now() - ms;
  }

  try {
    const res = await requestOne({ type: 'events', limit, ...(since !== undefined ? { since } : {}), ...(positionals[0] ? { process: positionals[0] } : {}) });
    if (res.type !== 'events') fail('unexpected reply from MetWatch', { json });
    if (json) return printJson({ events: res.events });
    if (res.events.length === 0) return void console.log('No events recorded.');
    for (const e of res.events) {
      const time = new Date(e.at).toLocaleString([], { hour12: false });
      console.log(`${time}  ${(e.alert ? `ALERT ${e.alert}` : e.kind).padEnd(18)} ${e.message}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
}
