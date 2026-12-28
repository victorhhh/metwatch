// ---------------------------------------------------------------------------
// Launcher
//
// Owns the lifecycle of every managed process: spawn, restart, stop, and
// exponential back-off on crash. This is the ONLY place in MetWatch that
// calls child_process.spawn().
//
// Back-off schedule (resets if process lives > STABLE_UPTIME_MS):
//   attempt 1 → 1s
//   attempt 2 → 2s
//   attempt 3 → 4s
//   attempt 4 → 8s
//   attempt 5 → 16s
//   attempt 6+ → 30s (cap)
//
// Events emitted on bus:
//   managed:started           — process came up
//   managed:stopped           — process was intentionally stopped
//   managed:crashed           — process exited with an error (non-zero code or signal)
//   managed:restarted         — process was restarted (crash or manual)
//   managed:removed           — process was taken off the managed list
//   log:line                  — stdout / stderr line from the child
//   log:stream:started        — child stdin/stdout attached
//   log:stream:stopped        — child exited, streams closed
// ---------------------------------------------------------------------------

import { spawn as nodeSpawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { bus } from './event-bus.ts';
import { createLineSplitter } from '../utils/line-splitter.ts';
import type { ManagedProcess, ManagedProcessDef } from '../types/managed-process.types.ts';

const BACKOFF_STEPS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const STABLE_UPTIME_MS = 10_000; // reset back-off counter after this many ms uptime
const MAX_BACKOFF_MS   = 30_000;
const RESTART_SETTLE_MS = 300;
/** A process that ignores SIGTERM this long during a restart is killed. */
const RESTART_KILL_MS   = 10_000;

const INSPECTABLE_RUNTIMES = new Set(['node', 'bun']);

/**
 * Consecutive-crash attempt number after a crash: resets to 1 when the run
 * that just ended was stable, otherwise increments. Exported for tests.
 */
export function nextBackoffAttempt(prevAttempt: number, uptimeMs: number): number {
  return uptimeMs >= STABLE_UPTIME_MS ? 1 : prevAttempt + 1;
}

/** Delay before restart attempt `attempt` (1-based). Exported for tests. */
export function computeBackoffDelay(attempt: number): number {
  const stepIndex = Math.min(Math.max(1, attempt) - 1, BACKOFF_STEPS_MS.length - 1);
  return Math.min(BACKOFF_STEPS_MS[stepIndex] ?? MAX_BACKOFF_MS, MAX_BACKOFF_MS);
}

/**
 * Arguments to spawn a managed process with. Adds `--inspect=0` for Node/Bun
 * when the def opts in, so the Runtime panel can attach. Exported for tests.
 */
export function buildSpawnArgs(def: Pick<ManagedProcessDef, 'command' | 'args' | 'inspect'>): string[] {
  // Split on both separators so detection doesn't depend on the OS running MetWatch.
  const file = def.command.split(/[\\/]/).pop() ?? def.command;
  const runtime = file.replace(/\.[^.]*$/, '').toLowerCase();
  if (!def.inspect || !INSPECTABLE_RUNTIMES.has(runtime)) return [...def.args];
  if (def.args.some(a => a.startsWith('--inspect'))) return [...def.args];
  return ['--inspect=0', ...def.args];
}

// ── Internal per-process state ─────────────────────────────────────────────

interface ProcessEntry {
  state:       ManagedProcess;
  child:       ChildProcess | null;
  backoffTimer: ReturnType<typeof setTimeout> | null;
  /** Whether the current run was asked to end (stop, restart, remove): its exit is not a crash */
  intentional: boolean;
  /** Start again once the current run has exited (restart in progress) */
  respawn: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
  /** Timestamp the current run started (for stability check) */
  runStart: number | null;
  /** Consecutive crashes without a stable run in between (drives back-off) */
  backoffAttempt: number;
}

// ── Launcher handle returned to callers ───────────────────────────────────

export interface LauncherHandle {
  /** Start all defined processes. Called once by bootstrap. */
  startAll: () => void;
  /** Restart a process by id. */
  restart: (id: string) => void;
  /** Gracefully stop a process by id (no auto-restart). */
  stop: (id: string) => void;
  /** Stop a process and take it off the list. False when the name is unknown. */
  remove: (id: string) => boolean;
  /** Stop all managed processes. Called on TUI quit. */
  stopAll: () => void;
  /** Get a snapshot of all managed process states. */
  getAll: () => ManagedProcess[];
  /** Get a single managed process state by id. */
  get: (id: string) => ManagedProcess | undefined;
  /**
   * Start a process at runtime. A new name is added; a stopped or crashed
   * process with the same name is replaced by `def` and started again.
   * Fails if a process with that name is currently running.
   */
  start: (def: ManagedProcessDef) => { ok: true; process: ManagedProcess } | { ok: false; error: string };
}

// ── Factory ────────────────────────────────────────────────────────────────

export function createLauncher(defs: ManagedProcessDef[], opts: { spawn?: typeof nodeSpawn } = {}): LauncherHandle {
  const spawn = opts.spawn ?? nodeSpawn; // replaced in tests
  const entries = new Map<string, ProcessEntry>();

  function newEntry(def: ManagedProcessDef): ProcessEntry {
    return {
      state: {
        ...def,
        pid: null,
        status: 'stopped',
        restarts: 0,
        startedAt: null,
        exitCode: null,
      },
      child: null,
      backoffTimer: null,
      intentional: false,
      respawn: false,
      killTimer: null,
      runStart: null,
      backoffAttempt: 0,
    };
  }

  // Build initial entries from defs
  for (const def of defs) {
    entries.set(def.name, newEntry(def));
  }

  // Subscribe to bus requests so the TUI can trigger restart/stop
  const unsubRestart = bus.on('managed:restart:requested', ({ id }) => restart(id));
  const unsubStop    = bus.on('managed:stop:requested',    ({ id }) => stop(id));

  // ── Spawn ──────────────────────────────────────────────────────────────

  function spawnProcess(entry: ProcessEntry): void {
    const { state } = entry;

    const child = spawn(state.command, buildSpawnArgs(state), {
      cwd: state.cwd ?? process.cwd(),
      env: { ...process.env, ...(state.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    entry.child    = child;
    entry.runStart = Date.now();
    entry.intentional = false;

    state.pid       = child.pid ?? null;
    state.status    = 'running';
    state.startedAt = entry.runStart;
    state.exitCode  = null;

    bus.emit('managed:started', { id: state.name, pid: state.pid ?? 0 });
    bus.emit('log:stream:started', { id: state.name, pid: state.pid ?? 0 });

    // ── Stream stdout / stderr ─────────────────────────────────────────

    const emitLine = (stream: 'stdout' | 'stderr') => (line: string): void => {
      bus.emit('log:line', { id: state.name, stream, line, timestamp: Date.now() });
    };
    const stdoutLines = createLineSplitter(emitLine('stdout'));
    const stderrLines = createLineSplitter(emitLine('stderr'));

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => stdoutLines.push(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => stderrLines.push(chunk));

    // ── Exit handler ───────────────────────────────────────────────────

    // 'error' (spawn failure) and 'exit' can both arrive for one child; handle
    // whichever comes first, once.
    let settled = false;

    child.on('error', (err) => {
      bus.emit('log:line', { id: state.name, stream: 'stderr', line: `spawn error: ${err.message}`, timestamp: Date.now() });
      // Only a failure to start (e.g. command not found) ends the run here;
      // errors of a running child are followed by 'exit'.
      if (child.pid !== undefined || settled) return;
      settled = true;
      entry.child    = null;
      entry.runStart = null;
      state.pid      = null;
      state.exitCode = null;
      if (entry.intentional) return ended(entry);
      state.status = 'crashed';
      state.restarts++;
      bus.emit('managed:crashed', { id: state.name, exitCode: null, restarts: state.restarts });
      if (state.autoRestart) scheduleRestart(entry, 0);
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      stdoutLines.flush();
      stderrLines.flush();
      const exitCode = code ?? (signal ? 1 : 0);
      const uptimeMs = entry.runStart !== null ? Date.now() - entry.runStart : 0;
      state.exitCode = exitCode;
      entry.child    = null;
      entry.runStart = null;

      bus.emit('log:stream:stopped', { id: state.name, exitCode });

      if (entry.intentional) return ended(entry);

      // Finished on its own (exit code 0): not a crash, so no crash event or
      // alert. Auto-restart still applies, as in PM2.
      if (exitCode === 0) {
        state.status = 'stopped';
        state.pid    = null;
        bus.emit('managed:stopped', { id: state.name });
        if (state.autoRestart) {
          state.restarts++;
          scheduleRestart(entry, uptimeMs);
        }
        return;
      }

      // Unexpected exit — treat as crash
      state.status = 'crashed';
      state.pid    = null;
      state.restarts++;
      bus.emit('managed:crashed', {
        id:       state.name,
        exitCode,
        restarts: state.restarts,
      });

      if (state.autoRestart) {
        scheduleRestart(entry, uptimeMs);
      }
    });
  }

  /** A run that was asked to end has exited; starts the next one if this was a restart. */
  function ended(entry: ProcessEntry): void {
    if (entry.killTimer) clearTimeout(entry.killTimer);
    entry.killTimer = null;
    entry.state.status = 'stopped';
    entry.state.pid    = null;
    if (entries.get(entry.state.name) !== entry) return; // removed: already announced
    bus.emit('managed:stopped', { id: entry.state.name });
    if (!entry.respawn) return;
    entry.respawn = false;
    respawnSoon(entry, true);
  }

  /** Brief settle, then spawn. Uses the back-off timer slot, so stop() and remove() cancel it. */
  function respawnSoon(entry: ProcessEntry, countRestart: boolean): void {
    entry.backoffTimer = setTimeout(() => {
      entry.backoffTimer = null;
      if (countRestart) entry.state.restarts++;
      spawnProcess(entry);
      if (countRestart) {
        bus.emit('managed:restarted', { id: entry.state.name, pid: entry.state.pid ?? 0, restarts: entry.state.restarts });
      }
    }, RESTART_SETTLE_MS);
  }

  // ── Back-off restart scheduler ─────────────────────────────────────────

  function scheduleRestart(entry: ProcessEntry, uptimeMs: number): void {
    const { state } = entry;
    entry.backoffAttempt = nextBackoffAttempt(entry.backoffAttempt, uptimeMs);
    const delayMs = computeBackoffDelay(entry.backoffAttempt);

    state.status = 'restarting';

    entry.backoffTimer = setTimeout(() => {
      entry.backoffTimer = null;
      spawnProcess(entry);
      bus.emit('managed:restarted', {
        id:       state.name,
        pid:      state.pid ?? 0,
        restarts: state.restarts,
      });
    }, delayMs);
  }

  // ── Public API ─────────────────────────────────────────────────────────

  function startAll(): void {
    for (const entry of entries.values()) {
      spawnProcess(entry);
    }
  }

  function restart(id: string): void {
    const entry = entries.get(id);
    if (!entry) return;

    // Cancel any pending back-off timer
    if (entry.backoffTimer) {
      clearTimeout(entry.backoffTimer);
      entry.backoffTimer = null;
    }

    // Wait for the current run to exit before starting the next one: two copies
    // at once fight over ports, and the old one's exit would look like a crash.
    const child = entry.child;
    if (child) {
      entry.intentional = true;
      entry.respawn = true;
      child.kill('SIGTERM');
      entry.killTimer ??= setTimeout(() => {
        entry.killTimer = null;
        child.kill('SIGKILL');
      }, RESTART_KILL_MS);
      return;
    }

    // Starting something that is stopped is a start, not one more restart.
    respawnSoon(entry, entry.state.status !== 'stopped');
  }

  function stop(id: string): void {
    const entry = entries.get(id);
    if (!entry) return;

    // Cancel any pending back-off restart
    if (entry.backoffTimer) {
      clearTimeout(entry.backoffTimer);
      entry.backoffTimer = null;
    }

    entry.respawn = false;
    if (entry.child) {
      entry.intentional = true;
      entry.child.kill('SIGTERM');
    } else {
      // Already dead — just mark stopped
      entry.state.status = 'stopped';
      bus.emit('managed:stopped', { id });
    }
  }

  function remove(id: string): boolean {
    const entry = entries.get(id);
    if (!entry) return false;
    // Off the list first: a pending back-off or restart must not bring it back.
    entries.delete(id);
    if (entry.backoffTimer) {
      clearTimeout(entry.backoffTimer);
      entry.backoffTimer = null;
    }
    entry.respawn = false;
    if (entry.child) {
      entry.intentional = true;
      entry.child.kill('SIGTERM');
    }
    bus.emit('managed:removed', { id });
    return true;
  }

  function stopAll(): void {
    unsubRestart();
    unsubStop();
    for (const [id] of entries) {
      stop(id);
    }
  }

  function getAll(): ManagedProcess[] {
    return [...entries.values()].map(e => ({ ...e.state }));
  }

  function get(id: string): ManagedProcess | undefined {
    const entry = entries.get(id);
    return entry ? { ...entry.state } : undefined;
  }

  function start(def: ManagedProcessDef): { ok: true; process: ManagedProcess } | { ok: false; error: string } {
    const existing = entries.get(def.name);
    if (existing && (existing.child || existing.backoffTimer)) {
      return { ok: false, error: `"${def.name}" is already ${existing.state.status}` };
    }
    const entry = newEntry(def);
    if (existing) entry.state.restarts = existing.state.restarts;
    entries.set(def.name, entry);
    spawnProcess(entry);
    return { ok: true, process: { ...entry.state } };
  }

  return { startAll, restart, stop, remove, stopAll, getAll, get, start };
}
