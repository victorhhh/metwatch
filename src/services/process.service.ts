// ---------------------------------------------------------------------------
// Process Service
//
// Fetches and normalizes the process list.
//
// Platform-specific strategy:
//   Windows: `Get-Process` through a persistent PowerShell session
//            (~150ms per poll, vs ~600ms for `tasklist` and several seconds
//            for systeminformation's WMI-based si.processes()). CPU% is
//            derived from TotalProcessorTime deltas between polls.
//            Falls back to `tasklist` (no CPU data) if PowerShell fails.
//   macOS/Linux: systeminformation (uses /proc or ps).
//
// The returned list is the union of the top-`limit` processes by CPU and the
// top-`limit` by memory, so sorting by either column in the UI is meaningful.
// ---------------------------------------------------------------------------

import os from 'os';
import si from 'systeminformation';
import type { ProcessInfo, ProcessList, ProcessStatus } from '../types/process.types.ts';
import { getSharedPowerShell } from './powershell.ts';

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function memoryPercent(bytes: number, totalMem: number): number {
  return totalMem > 0 ? round1((bytes / totalMem) * 100) : 0;
}

// ── Selection ─────────────────────────────────────────────────────────────────

/**
 * Union of the top-`limit` entries by CPU and by memory, plus every PID in
 * `pinned` (e.g. managed processes, which must stay visible even when idle).
 * CPU-descending.
 */
export function selectTopProcesses(list: ProcessList, limit: number, pinned: ReadonlySet<number> = new Set()): ProcessList {
  if (list.length <= limit) return [...list].sort((a, b) => b.cpu - a.cpu);
  const byCpu = [...list].sort((a, b) => b.cpu    - a.cpu).slice(0, limit);
  const byMem = [...list].sort((a, b) => b.memory - a.memory).slice(0, limit);
  const seen  = new Set(byCpu.map(p => p.pid));
  const out   = [...byCpu];
  for (const p of byMem) {
    if (!seen.has(p.pid)) { seen.add(p.pid); out.push(p); }
  }
  for (const p of list) {
    if (pinned.has(p.pid) && !seen.has(p.pid)) { seen.add(p.pid); out.push(p); }
  }
  return out;
}

// ── Windows: Get-Process via persistent PowerShell ────────────────────────────

// One tab-separated line per process:
//   Id, ProcessName, TotalProcessorTime ticks (100ns), WorkingSet64,
//   thread count, handle count, StartTime (unix ms)
// Protected processes return $null for CPU time / start time → empty fields.
// Must stay on ONE line: with `-Command -` PowerShell waits for a blank line
// before executing a multi-line block, which would hang the session.
const GET_PROCESS_SCRIPT =
  'Get-Process | ForEach-Object { $cpu = $_.TotalProcessorTime; $st = $_.StartTime; ' +
  '"$($_.Id)`t$($_.ProcessName)`t$(if ($cpu) { $cpu.Ticks })`t$($_.WorkingSet64)`t$($_.Threads.Count)`t$($_.HandleCount)`t$(if ($st) { ([DateTimeOffset]$st).ToUnixTimeMilliseconds() })" }';

export interface WinProcessRow {
  pid:       number;
  name:      string;
  /** Cumulative CPU time in 100ns ticks, null if access denied */
  cpuTicks:  number | null;
  memory:    number;
  threads:   number;
  handles:   number;
  startedAt: number | null;
}

function optionalInt(field: string | undefined): number | null {
  if (field === undefined || field.trim() === '') return null;
  const n = Number(field);
  return Number.isFinite(n) ? n : null;
}

export function parseGetProcessOutput(raw: string): WinProcessRow[] {
  const rows: WinProcessRow[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const f = line.split('\t');
    if (f.length < 7) continue;
    const pid = optionalInt(f[0]);
    if (pid === null || !f[1]) continue;
    rows.push({
      pid,
      name:      f[1],
      cpuTicks:  optionalInt(f[2]),
      memory:    optionalInt(f[3]) ?? 0,
      threads:   optionalInt(f[4]) ?? 0,
      handles:   optionalInt(f[5]) ?? 0,
      startedAt: optionalInt(f[6]),
    });
  }
  return rows;
}

/**
 * CPU% of total machine capacity between two samples.
 * 1 tick = 100ns = 1e-4 ms.
 */
export function computeProcessCpu(
  prevTicks: number | undefined,
  currTicks: number | null,
  elapsedMs: number,
  coreCount: number,
): number {
  if (prevTicks === undefined || currTicks === null || elapsedMs <= 0 || coreCount <= 0) return 0;
  const cpuMs = (currTicks - prevTicks) / 10_000;
  if (cpuMs <= 0) return 0;
  return Math.min(100, (cpuMs / elapsedMs / coreCount) * 100);
}

let _prevSample: { ts: number; ticks: Map<number, number> } | null = null;
/** After a PowerShell failure, use tasklist until this timestamp. */
let _psDisabledUntil = 0;
const PS_RETRY_AFTER_MS = 60_000;
const PS_TIMEOUT_MS     = 5_000;

async function fetchProcessListWindows(limit: number, pinned: ReadonlySet<number>): Promise<ProcessList> {
  const raw  = await getSharedPowerShell().run(GET_PROCESS_SCRIPT, PS_TIMEOUT_MS);
  const now  = Date.now();
  const rows = parseGetProcessOutput(raw);

  const totalMem  = os.totalmem();
  const coreCount = os.cpus().length;
  const elapsed   = _prevSample ? now - _prevSample.ts : 0;
  const ticks     = new Map<number, number>();

  const list: ProcessList = [];
  for (const r of rows) {
    if (r.cpuTicks !== null) ticks.set(r.pid, r.cpuTicks);
    // PID 0 ("Idle") reports idle time as CPU time — not a real process.
    if (r.pid === 0) continue;
    list.push({
      pid:           r.pid,
      name:          r.name,
      command:       r.name,
      cpu:           round1(computeProcessCpu(_prevSample?.ticks.get(r.pid), r.cpuTicks, elapsed, coreCount)),
      memory:        r.memory,
      memoryPercent: memoryPercent(r.memory, totalMem),
      status:        'running',
      startedAt:     r.startedAt,
      ppid:          null,
      user:          '',
      threads:       r.threads,
      handles:       r.handles,
    });
  }
  _prevSample = { ts: now, ticks };

  return selectTopProcesses(list, limit, pinned);
}

// ── Windows fallback: tasklist CSV (no CPU data) ──────────────────────────────
// tasklist /FO CSV outputs lines like:
//   "System Idle Process","0","Services","0","8 K"
// Fields: Image Name, PID, Session Name, Session#, Mem Usage

export function parseTasklistCsv(raw: string): Array<{ name: string; pid: number; memKb: number }> {
  const lines = raw.trim().split('\n');
  const result: Array<{ name: string; pid: number; memKb: number }> = [];

  for (const line of lines) {
    // Parse CSV fields — handle quoted fields with commas inside
    const fields: string[] = [];
    let current = '';
    let inQuotes = false;
    for (const ch of line) {
      if (ch === '"') { inQuotes = !inQuotes; continue; }
      if (ch === ',' && !inQuotes) { fields.push(current.trim()); current = ''; continue; }
      current += ch;
    }
    fields.push(current.trim());

    if (fields.length < 5) continue;

    const name = fields[0] ?? '';
    const pid  = parseInt(fields[1] ?? '0', 10);
    const mem  = (fields[4] ?? '0 K').replace(/[^\d]/g, '');

    if (!name || isNaN(pid)) continue;
    result.push({ name, pid, memKb: parseInt(mem, 10) || 0 });
  }

  return result;
}

async function fetchProcessListTasklist(limit: number, pinned: ReadonlySet<number>): Promise<ProcessList> {
  const proc = Bun.spawn(['tasklist', '/FO', 'CSV', '/NH'], {
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  const totalMem = os.totalmem();
  const list = parseTasklistCsv(stdout).map((p): ProcessInfo => ({
    pid:           p.pid,
    name:          p.name,
    command:       p.name,
    cpu:           0, // tasklist doesn't provide CPU
    memory:        p.memKb * 1024,
    memoryPercent: memoryPercent(p.memKb * 1024, totalMem),
    status:        'running',
    startedAt:     null,
    ppid:          null,
    user:          '',
    threads:       0,
    handles:       0,
  }));

  return selectTopProcesses(list, limit, pinned);
}

// ── macOS / Linux: systeminformation ──────────────────────────────────────────

function mapStatus(raw: string): ProcessStatus {
  switch (raw.toLowerCase()) {
    case 'running': return 'running';
    case 'sleeping':
    case 'sleep': return 'sleeping';
    case 'stopped': return 'stopped';
    case 'zombie': return 'zombie';
    default: return 'unknown';
  }
}

async function fetchProcessListSi(limit: number, pinned: ReadonlySet<number>): Promise<ProcessList> {
  const { list } = await si.processes();
  const totalMem = os.totalmem();

  const normalized = list.map((p): ProcessInfo => ({
    pid:           p.pid,
    name:          p.name    || 'unknown',
    command:       p.command || p.name || '',
    cpu:           round1(p.cpu ?? 0),
    // systeminformation reports RSS in KB.
    memory:        (p.memRss ?? 0) * 1024,
    memoryPercent: memoryPercent((p.memRss ?? 0) * 1024, totalMem),
    status:    mapStatus(p.state ?? ''),
    startedAt: p.started
      ? (typeof p.started === 'number' ? p.started : Date.parse(p.started as string) || null)
      : null,
    ppid:      p.parentPid   ?? null,
    user:      (p as unknown as { user?: string }).user      ?? '',
    threads:   (p as unknown as { threads?: number }).threads ?? 1,
    handles:   (p as unknown as { fd?: number }).fd          ?? 0,
  }));

  return selectTopProcesses(normalized, limit, pinned);
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function fetchProcessList(limit = 100, pinned: ReadonlySet<number> = new Set()): Promise<ProcessList> {
  if (process.platform !== 'win32') {
    return fetchProcessListSi(limit, pinned);
  }
  if (Date.now() >= _psDisabledUntil) {
    try {
      return await fetchProcessListWindows(limit, pinned);
    } catch {
      _psDisabledUntil = Date.now() + PS_RETRY_AFTER_MS;
      _prevSample = null;
    }
  }
  return fetchProcessListTasklist(limit, pinned);
}

/** Reset CPU sampling state (the shared PowerShell session is disposed separately). */
export function disposeProcessService(): void {
  _prevSample = null;
  _psDisabledUntil = 0;
}
