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
  /** Runtime metrics reported by the process manager itself (PM2's axm probes). */
  runtime?: ManagedRuntimeMetrics;
}

export type ManagedSource = 'metwatch' | 'pm2';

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

export function isPm2Name(name: string): boolean {
  return name.startsWith(PM2_PREFIX);
}
