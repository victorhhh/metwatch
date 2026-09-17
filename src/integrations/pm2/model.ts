// ---------------------------------------------------------------------------
// PM2 → MetWatch model
//
// Pure functions that turn PM2's process descriptions into ManagedProcess
// entries named `pm2:<app>`, one per app (cluster instances are aggregated).
//
// SECURITY: PM2 descriptions embed the full process environment (pm2_env and
// pm2_env.env), which commonly holds secrets. Only the explicit, known-safe
// fields below are copied — never spread or forward raw PM2 objects.
// ---------------------------------------------------------------------------

import { PM2_PREFIX, type ManagedProcess, type ManagedProcessStatus } from '../../types/managed-process.types.ts';

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : null;
}
function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** One PM2 instance (a pm_id), already stripped of environment data. */
export interface Pm2Instance {
  pmId:        number;
  name:        string;
  pid:         number | null;
  status:      string;
  execMode:    'fork' | 'cluster';
  restarts:    number;
  startedAt:   number | null;
  exitCode:    number | null;
  autoRestart: boolean;
  script:      string;
  args:        string[];
  interpreter: string | null;
  cwd:         string | null;
  outLog:      string | null;
  errLog:      string | null;
  cpu:         number | null;
  memory:      number | null;
  heapUsed:    number | null;
  heapTotal:   number | null;
  lagP50:      number | null;
  lagP95:      number | null;
}

/** Read an axm_monitor probe value, converting MiB to bytes when needed. */
function axmValue(monitor: Rec | null, key: string): number | null {
  const probe = rec(monitor?.[key]);
  const value = num(probe?.['value']);
  if (value === null) return null;
  return probe?.['unit'] === 'MiB' ? Math.round(value * 1024 * 1024) : value;
}

/** Parse one entry of getMonitorData / `pm2 jlist`. Returns null if unusable. */
export function parseInstance(raw: unknown): Pm2Instance | null {
  const p = rec(raw);
  const env = rec(p?.['pm2_env']);
  if (!p || !env) return null;
  const pmId = num(p['pm_id'] ?? env['pm_id']);
  const name = str(p['name'] ?? env['name']);
  if (pmId === null || !name) return null;

  const monit = rec(p['monit']);
  const axm = rec(env['axm_monitor']);
  const argsRaw = env['args'];
  const pid = num(p['pid']);

  return {
    pmId,
    name,
    pid: pid !== null && pid > 0 ? pid : null,
    status: str(env['status']) ?? 'unknown',
    execMode: env['exec_mode'] === 'cluster_mode' ? 'cluster' : 'fork',
    restarts: num(env['restart_time']) ?? 0,
    startedAt: num(env['pm_uptime']),
    exitCode: num(env['exit_code']),
    autoRestart: env['autorestart'] !== false,
    script: str(env['pm_exec_path']) ?? '',
    args: Array.isArray(argsRaw) ? argsRaw.filter((a): a is string => typeof a === 'string') : [],
    interpreter: str(env['exec_interpreter']),
    cwd: str(env['pm_cwd']),
    outLog: str(env['pm_out_log_path']),
    errLog: str(env['pm_err_log_path']),
    cpu: num(monit?.['cpu']),
    memory: num(monit?.['memory']),
    heapUsed: axmValue(axm, 'Used Heap Size'),
    heapTotal: axmValue(axm, 'Heap Size'),
    lagP50: axmValue(axm, 'Event Loop Latency'),
    lagP95: axmValue(axm, 'Event Loop Latency p95'),
  };
}

/** Map a PM2 status to MetWatch's. */
export function mapStatus(status: string): ManagedProcessStatus {
  switch (status) {
    case 'online':    return 'running';
    case 'launching':
    case 'stopping':
    case 'waiting restart': return 'restarting';
    case 'errored':   return 'crashed';
    default:          return 'stopped'; // stopped, one-launch-status, unknown
  }
}

const STATUS_RANK: Record<ManagedProcessStatus, number> = { crashed: 3, restarting: 2, running: 1, stopped: 0 };

function sumOrNull(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null;
}

/**
 * Aggregate instances into one ManagedProcess per app. The app status is the
 * "worst" instance status, except that an app is running as long as any
 * instance is online.
 *
 * PM2 reports CPU as a percentage of one core; MetWatch's process list uses a
 * share of the whole machine, so it is divided by `coreCount` to match.
 */
export function toManagedProcesses(instances: Pm2Instance[], coreCount = 1): ManagedProcess[] {
  const byName = new Map<string, Pm2Instance[]>();
  for (const i of instances) {
    const list = byName.get(i.name) ?? [];
    list.push(i);
    byName.set(i.name, list);
  }

  const out: ManagedProcess[] = [];
  for (const [name, list] of byName) {
    list.sort((a, b) => a.pmId - b.pmId);
    const statuses = list.map(i => mapStatus(i.status));
    const anyRunning = statuses.includes('running');
    const worst = statuses.reduce((w, s) => (STATUS_RANK[s] > STATUS_RANK[w] ? s : w), 'stopped' as ManagedProcessStatus);
    const status: ManagedProcessStatus = anyRunning && worst !== 'restarting' ? 'running' : worst;
    const first = list[0]!;
    const pids = list.flatMap(i => (i.pid !== null && mapStatus(i.status) === 'running' ? [i.pid] : []));
    const started = list
      .filter(i => i.startedAt !== null && mapStatus(i.status) === 'running')
      .map(i => i.startedAt as number);
    const heapUsed = sumOrNull(list.map(i => i.heapUsed));
    const heapTotal = sumOrNull(list.map(i => i.heapTotal));
    const lags = list.map(i => i.lagP50).filter((v): v is number => v !== null);
    const lags95 = list.map(i => i.lagP95).filter((v): v is number => v !== null);
    const cpu = sumOrNull(list.map(i => i.cpu));
    const memory = sumOrNull(list.map(i => i.memory));

    const runtime: ManagedProcess['runtime'] = {};
    if (heapUsed !== null) runtime.heapUsedBytes = heapUsed;
    if (heapTotal !== null) runtime.heapTotalBytes = heapTotal;
    if (lags.length > 0) runtime.eventLoopLagMs = Math.max(...lags);
    if (lags95.length > 0) runtime.eventLoopLagP95Ms = Math.max(...lags95);
    if (cpu !== null) runtime.cpuPercent = Math.round((cpu / Math.max(1, coreCount)) * 10) / 10;
    if (memory !== null) runtime.memoryBytes = memory;

    out.push({
      name: `${PM2_PREFIX}${name}`,
      command: first.interpreter && first.interpreter !== 'none' ? first.interpreter : first.script,
      args: first.interpreter && first.interpreter !== 'none' ? [first.script, ...first.args] : first.args,
      autoRestart: first.autoRestart,
      ...(first.cwd ? { cwd: first.cwd } : {}),
      pid: pids[0] ?? null,
      pids,
      pmIds: list.map(i => i.pmId),
      status,
      restarts: list.reduce((n, i) => n + i.restarts, 0),
      startedAt: started.length > 0 ? Math.min(...started) : null,
      exitCode: status === 'running' ? null : first.exitCode,
      source: 'pm2',
      execMode: first.execMode,
      instances: list.length,
      runtime,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ── Logs ──────────────────────────────────────────────────────────────────────

const TIME_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?): ?/;

/**
 * Split a PM2 log file tail into lines. PM2 writes a timestamp prefix only
 * with `--time`; otherwise `fallbackTs` (the file's mtime) is used. The first
 * line is dropped when `partialFirst` because a tail read may start mid-line.
 */
export function parseLogTail(text: string, fallbackTs: number, partialFirst: boolean): Array<{ line: string; timestamp: number }> {
  const lines = text.split(/\r?\n/);
  if (partialFirst) lines.shift();
  const out: Array<{ line: string; timestamp: number }> = [];
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const m = raw.match(TIME_PREFIX);
    const parsed = m ? Date.parse(m[1]!) : NaN;
    out.push(Number.isFinite(parsed)
      ? { line: raw.slice(m![0].length), timestamp: parsed }
      : { line: raw, timestamp: fallbackTs });
  }
  return out;
}
