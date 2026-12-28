// ---------------------------------------------------------------------------
// Docker → MetWatch model
//
// Pure functions turning engine payloads into ManagedProcess entries named
// `docker:<container>`.
//
// SECURITY: container inspections include Config.Env (secrets are routinely
// passed that way) and label sets. Only the explicit fields below are copied —
// never spread a raw engine object into a ManagedProcess.
// ---------------------------------------------------------------------------

import { DOCKER_PREFIX, type ManagedProcess, type ManagedProcessStatus } from '../../types/managed-process.types.ts';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** One container from `/containers/json`, stripped of labels and environment. */
export interface DockerContainer {
  id:      string;
  name:    string;
  image:   string;
  state:   string;
  status:  string;
  command: string;
  created: number | null;
}

/** Extra fields that only an inspect call provides. */
export interface DockerDetails {
  pid:           number | null;
  startedAt:     number | null;
  exitCode:      number | null;
  restarts:      number;
  restartPolicy: string;
  entrypoint:    string[];
  cmd:           string[];
}

export interface DockerUsage {
  cpuPercent:  number | null;
  memoryBytes: number | null;
  memoryLimit: number | null;
}

/** Container name as MetWatch shows it: no leading slash, no `docker:` prefix. */
export function containerName(names: unknown, fallbackId: string): string {
  const first = Array.isArray(names) ? str(names[0]) : null;
  const name = (first ?? '').replace(/^\//, '');
  return name || fallbackId.slice(0, 12);
}

export function parseContainer(raw: unknown): DockerContainer | null {
  const c = rec(raw);
  const id = str(c?.['Id']);
  if (!c || !id) return null;
  const created = num(c['Created']);
  return {
    id,
    name: containerName(c['Names'], id),
    image: str(c['Image']) ?? '',
    state: str(c['State']) ?? 'unknown',
    status: str(c['Status']) ?? '',
    command: str(c['Command']) ?? '',
    created: created !== null ? created * 1000 : null,
  };
}

export function parseDetails(raw: unknown): DockerDetails | null {
  const d = rec(raw);
  const state = rec(d?.['State']);
  if (!d || !state) return null;
  const started = Date.parse(str(state['StartedAt']) ?? '');
  const pid = num(state['Pid']);
  const config = rec(d['Config']);
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return {
    pid: pid !== null && pid > 0 ? pid : null,
    startedAt: Number.isFinite(started) ? started : null,
    exitCode: num(state['ExitCode']),
    restarts: num(d['RestartCount']) ?? 0,
    restartPolicy: str(rec(rec(d['HostConfig'])?.['RestartPolicy'])?.['Name']) ?? 'no',
    entrypoint: strings(config?.['Entrypoint']),
    cmd: strings(config?.['Cmd']),
  };
}

/** Raw CPU/memory counters from one `/stats` payload. */
export interface DockerCounters {
  total:       number | null;
  system:      number | null;
  memoryBytes: number | null;
  memoryLimit: number | null;
  /** The payload's own previous sample; only meaningful on a streaming read. */
  previous:    { total: number | null; system: number | null } | null;
}

/**
 * Read the counters of a `/stats?stream=false` payload. Memory excludes the
 * page cache, like `docker stats`.
 */
export function parseCounters(raw: unknown): DockerCounters {
  const s = rec(raw);
  const cpu = rec(s?.['cpu_stats']);
  const pre = rec(s?.['precpu_stats']);
  const mem = rec(s?.['memory_stats']);

  const usage = num(mem?.['usage']);
  const stats = rec(mem?.['stats']);
  const cache = num(stats?.['inactive_file']) ?? num(stats?.['cache']) ?? 0;

  return {
    total: num(rec(cpu?.['cpu_usage'])?.['total_usage']),
    system: num(cpu?.['system_cpu_usage']),
    memoryBytes: usage !== null ? Math.max(0, usage - cache) : null,
    memoryLimit: num(mem?.['limit']),
    previous: { total: num(rec(pre?.['cpu_usage'])?.['total_usage']), system: num(pre?.['system_cpu_usage']) },
  };
}

/**
 * CPU share between two samples. A one-shot `stream=false` read repeats the
 * current values in `precpu_stats`, so the engine's own delta is zero and the
 * previous poll's counters are used instead.
 *
 * Docker's published formula multiplies by the core count so that 100% means
 * one busy core; MetWatch's process list reports a share of the whole machine,
 * so that factor is left out.
 */
export function usageBetween(prev: DockerCounters | null, curr: DockerCounters): DockerUsage {
  const base = prev && prev.total !== null && prev.total !== curr.total
    ? { total: prev.total, system: prev.system }
    : curr.previous;

  let cpuPercent: number | null = null;
  if (curr.total !== null && curr.system !== null && base?.total != null && base.system != null) {
    const cpuDelta = curr.total - base.total;
    const systemDelta = curr.system - base.system;
    // A restarted container resets the counters; treat that as no sample.
    if (cpuDelta >= 0 && systemDelta > 0) cpuPercent = Math.round((cpuDelta / systemDelta) * 1000) / 10;
  }
  return { cpuPercent, memoryBytes: curr.memoryBytes, memoryLimit: curr.memoryLimit };
}

export function mapState(state: string, exitCode: number | null): ManagedProcessStatus {
  switch (state) {
    case 'running':    return 'running';
    case 'restarting': return 'restarting';
    case 'dead':       return 'crashed';
    case 'exited':     return exitCode !== null && exitCode !== 0 ? 'crashed' : 'stopped';
    default:           return 'stopped'; // created, paused, removing, unknown
  }
}

/** Build the managed entry for a container; `details`/`usage` fill in when known. */
export function toManagedProcess(
  container: DockerContainer,
  details: DockerDetails | null,
  usage: DockerUsage | null,
): ManagedProcess {
  const exitCode = details?.exitCode ?? null;
  const status = mapState(container.state, exitCode);
  // Inline scripts (`sh -c` with a heredoc) carry newlines; the panel is one line per process.
  const argv = (details ? [...details.entrypoint, ...details.cmd] : container.command.split(' '))
    .map(a => a.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const pid = status === 'running' ? details?.pid ?? null : null;

  const runtime: ManagedProcess['runtime'] = {};
  if (usage?.cpuPercent != null) runtime.cpuPercent = usage.cpuPercent;
  if (usage?.memoryBytes != null) runtime.memoryBytes = usage.memoryBytes;

  return {
    name: `${DOCKER_PREFIX}${container.name}`,
    command: argv[0] ?? container.image,
    args: argv.slice(1),
    autoRestart: (details?.restartPolicy ?? 'no') !== 'no',
    pid,
    pids: pid !== null ? [pid] : [],
    status,
    restarts: details?.restarts ?? 0,
    startedAt: status === 'running' ? details?.startedAt ?? container.created : null,
    exitCode: status === 'running' ? null : exitCode,
    source: 'docker',
    image: container.image,
    containerId: container.id,
    ...(Object.keys(runtime).length > 0 ? { runtime } : {}),
  };
}

const TIME_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) ?/;

/**
 * Split one log frame into lines, using Docker's RFC3339 prefix (requested
 * with `timestamps=1`) as the timestamp and `fallbackTs` when it is missing.
 */
export function parseLogText(text: string, fallbackTs: number): Array<{ line: string; timestamp: number }> {
  const out: Array<{ line: string; timestamp: number }> = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const m = raw.match(TIME_PREFIX);
    const parsed = m ? Date.parse(m[1]!) : NaN;
    out.push(Number.isFinite(parsed)
      ? { line: raw.slice(m![0].length), timestamp: parsed }
      : { line: raw, timestamp: fallbackTs });
  }
  return out;
}
