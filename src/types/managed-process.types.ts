// ---------------------------------------------------------------------------
// Managed Process Types
//
// A "managed process" is a child process that MetWatch launched and owns —
// distinct from the passive observation of system processes (ProcessInfo).
//
// Lifecycle:
//   ManagedProcessDef  →  created at config / CLI parse time (static intent)
//   ManagedProcess     →  runtime state wrapping the def (mutable, in launcher)
// ---------------------------------------------------------------------------

export type ManagedProcessStatus =
  | 'running'
  | 'stopped'
  | 'crashed'
  | 'restarting';

/**
 * Static definition of a process MetWatch should launch and manage.
 * Comes from metwatch.config.json `managedProcesses[]` or CLI flags.
 */
export interface ManagedProcessDef {
  /** Display label shown in the TUI. Defaults to command basename. */
  name: string;
  /** Executable to run: "bun", "node", "python", etc. */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
  /**
   * Restart the process automatically on crash.
   * Uses exponential back-off: 1s → 2s → 4s → 8s → 16s → 30s (cap).
   * Counter resets if the process lives > 10s consecutively.
   * Default: true
   */
  autoRestart: boolean;
  /** Working directory for the child process. Defaults to process.cwd(). */
  cwd?: string;
  /** Additional environment variables merged into process.env. */
  env?: Record<string, string>;
  /**
   * Restart on a schedule, as a cron expression in local time
   * (`"0 4 * * *"` = every day at 04:00). Five or six fields; seconds first
   * when six are given. A stopped process is left alone.
   */
  cron?: string;
  /**
   * Restart when files change. `true` watches the working directory; a list
   * watches those paths (relative to cwd). `node_modules`, `.git` and dotfiles
   * are always ignored.
   */
  watch?: boolean | string[];
  /** Extra glob patterns to ignore while watching. */
  watchIgnore?: string[];
  /**
   * Start Node/Bun children with `--inspect=0` so the Runtime panel can read
   * heap / event-loop metrics. Opens a debugger port on localhost, so it is
   * opt-in. Ignored for other runtimes. Default: false
   */
  inspect?: boolean;
}

/**
 * Runtime state for a managed process. Extends the static def with live data.
 * Mutated by the launcher; never mutated by widgets or managers.
 */
export interface ManagedProcess extends ManagedProcessDef {
  pid: number | null;
  status: ManagedProcessStatus;
  /** Total number of times this process has been restarted (crash or manual). */
  restarts: number;
  /** Unix ms when the current (or most recent) run started. */
  startedAt: number | null;
  /** Exit code of the most recent run. null if still running. */
  exitCode: number | null;
  /** Who runs the process. Absent means MetWatch's own launcher. */
  source?: ManagedSource;
  /** Every OS PID of the process (cluster apps have one per instance). */
  pids?: number[];
  /** PM2 only: process ids of the app's instances. */
  pmIds?: number[];
  /** PM2 only: execution mode and instance count. */
  execMode?: 'fork' | 'cluster';
  instances?: number;
  /** Docker only: the image the container runs and its (long) container id. */
  image?: string;
  containerId?: string;
  /** Runtime metrics reported by the process manager itself (PM2's axm probes). */
  runtime?: ManagedRuntimeMetrics;
}

export type ManagedSource = 'metwatch' | 'pm2' | 'docker';

export interface ManagedRuntimeMetrics {
  heapUsedBytes?:  number;
  heapTotalBytes?: number;
  eventLoopLagMs?: number;
  eventLoopLagP95Ms?: number;
  /** Summed over instances */
  cpuPercent?: number;
  memoryBytes?: number;
}

/** Name prefix that routes a managed process to PM2. */
export const PM2_PREFIX = 'pm2:';
/** Name prefix that routes a managed process to the Docker engine. */
export const DOCKER_PREFIX = 'docker:';

/** Prefixes owned by an external process manager, in routing order. */
export const EXTERNAL_PREFIXES = [PM2_PREFIX, DOCKER_PREFIX] as const;

export function isPm2Name(name: string): boolean {
  return name.startsWith(PM2_PREFIX);
}

export function isDockerName(name: string): boolean {
  return name.startsWith(DOCKER_PREFIX);
}

/** The external prefix a name belongs to, or null for MetWatch's own processes. */
export function externalPrefix(name: string): string | null {
  return EXTERNAL_PREFIXES.find(p => name.startsWith(p)) ?? null;
}

/** True for names owned by PM2 or Docker — MetWatch never creates these. */
export function isExternalName(name: string): boolean {
  return externalPrefix(name) !== null;
}

/** `docker:db` → `db`: the name without its source prefix, for display. */
export function baseName(name: string): string {
  const prefix = externalPrefix(name);
  return prefix ? name.slice(prefix.length) : name;
}

/** Short tag shown beside a name, or null for MetWatch's own processes. */
export function sourceTag(source: ManagedSource | undefined): string | null {
  return source === 'pm2' ? 'pm2' : source === 'docker' ? 'docker' : null;
}

/** Full label for a source, as headers and badges show it. */
export function sourceLabel(source: ManagedSource | undefined): string {
  return source === 'pm2' ? 'PM2' : source === 'docker' ? 'Docker' : 'MetWatch';
}
