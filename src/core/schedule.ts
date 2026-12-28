// ---------------------------------------------------------------------------
// Scheduler — restarts driven by time (`cron`) and by file changes (`watch`).
//
// Both are per managed process and both do exactly one thing: emit
// `managed:restart:requested`, the same event the dashboards send. The
// launcher stays the only place that spawns.
//
// Rules that keep surprises out of production:
//   - a process that is not running is left alone (a scheduled restart never
//     resurrects something the user stopped)
//   - file changes are debounced, and a restart already in flight is not
//     stacked on top of another
//   - only MetWatch's own processes are scheduled; PM2 apps and containers
//     keep their own tooling for this
// ---------------------------------------------------------------------------

import { Cron } from 'croner';
import chokidar from 'chokidar';
import { resolve } from 'path';
import { bus } from './event-bus.ts';
import type { LauncherHandle } from './launcher.ts';
import { isExternalName, type ManagedProcess } from '../types/managed-process.types.ts';

/** Paths never worth watching: they change constantly or are noise. */
const ALWAYS_IGNORED = ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/.*/**', '**/*.log'];

/** Quiet period after the last change before restarting. */
const DEBOUNCE_MS = 400;

export interface SchedulerHandle {
  /** Re-read the process list and add/remove jobs to match it. */
  sync:  () => void;
  /** Next run of a process's cron job, for the UI. */
  nextRun: (id: string) => Date | null;
  stop:  () => void;
}

export interface SchedulerOptions {
  launcher: LauncherHandle;
  /** Override the debounce (tests). */
  debounceMs?: number;
  /** Watcher factory; the default uses chokidar. */
  createWatcher?: (paths: string[], ignored: string[], onChange: (path: string) => void) => { close: () => void };
}

/** Why a cron expression is invalid, or null when it is fine. */
export function cronError(expression: string): string | null {
  try {
    const job = new Cron(expression, { paused: true });
    job.stop();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Paths a def watches, resolved against its working directory. */
export function watchPaths(def: Pick<ManagedProcess, 'watch' | 'cwd'>): string[] {
  if (!def.watch) return [];
  const base = def.cwd ?? process.cwd();
  return def.watch === true ? [base] : def.watch.map(p => resolve(base, p));
}

function defaultWatcher(paths: string[], ignored: string[], onChange: (path: string) => void): { close: () => void } {
  const watcher = chokidar.watch(paths, { ignored, ignoreInitial: true, persistent: true });
  watcher.on('all', (_event: string, path: string) => onChange(path));
  // A watcher error (a path that disappeared) must never take MetWatch down.
  watcher.on('error', () => undefined);
  return { close: () => void watcher.close() };
}

interface Job {
  cron?:    { expression: string; job: Cron };
  watch?:   { key: string; watcher: { close: () => void }; timer: ReturnType<typeof setTimeout> | null };
}

export function createScheduler(opts: SchedulerOptions): SchedulerHandle {
  const { launcher } = opts;
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
  const makeWatcher = opts.createWatcher ?? defaultWatcher;
  const jobs = new Map<string, Job>();

  const restart = (id: string, reason: string): void => {
    const proc = launcher.get(id);
    // Only a running process is restarted: a scheduled job must not bring back
    // something that was stopped on purpose.
    if (!proc || proc.status !== 'running') return;
    bus.emit('log:line', { id, stream: 'stdout', line: `[MetWatch] restarting: ${reason}`, timestamp: Date.now() });
    bus.emit('managed:restart:requested', { id });
  };

  function stopWatch(job: Job): void {
    if (!job.watch) return;
    if (job.watch.timer) clearTimeout(job.watch.timer);
    job.watch.watcher.close();
    delete job.watch;
  }

  function syncOne(proc: ManagedProcess): void {
    const id = proc.name;
    const job = jobs.get(id) ?? {};
    jobs.set(id, job);

    // ── cron ───────────────────────────────────────────────────────────────
    if (proc.cron !== job.cron?.expression) {
      job.cron?.job.stop();
      delete job.cron;
      if (proc.cron) {
        try {
          job.cron = { expression: proc.cron, job: new Cron(proc.cron, () => restart(id, `cron ${proc.cron}`)) };
        } catch (err) {
          bus.emit('app:error', { source: 'scheduler', error: new Error(`"${id}" has an invalid cron (${proc.cron}): ${err instanceof Error ? err.message : String(err)}`) });
        }
      }
    }

    // ── watch ──────────────────────────────────────────────────────────────
    const paths = watchPaths(proc);
    const ignored = [...ALWAYS_IGNORED, ...(proc.watchIgnore ?? [])];
    const key = JSON.stringify([paths, ignored]);
    if (key !== job.watch?.key) {
      stopWatch(job);
      if (paths.length > 0) {
        const entry: NonNullable<Job['watch']> = {
          key,
          timer: null,
          watcher: makeWatcher(paths, ignored, (path) => {
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = setTimeout(() => {
              entry.timer = null;
              restart(id, `file changed (${path})`);
            }, debounceMs);
          }),
        };
        job.watch = entry;
      }
    }

    if (!job.cron && !job.watch) jobs.delete(id);
  }

  function sync(): void {
    const current = launcher.getAll().filter(p => !isExternalName(p.name));
    const names = new Set(current.map(p => p.name));
    for (const proc of current) syncOne(proc);
    for (const [id, job] of jobs) {
      if (names.has(id)) continue;
      job.cron?.job.stop();
      stopWatch(job);
      jobs.delete(id);
    }
  }

  // A process added or replaced at runtime (`mw start`) brings its own schedule.
  const unsubs = [
    bus.on('managed:started', sync),
    bus.on('managed:stopped', sync),
    bus.on('managed:removed', sync),
  ];

  sync();

  return {
    sync,
    nextRun: (id) => jobs.get(id)?.cron?.job.nextRun() ?? null,
    stop() {
      for (const u of unsubs) u();
      for (const job of jobs.values()) {
        job.cron?.job.stop();
        stopWatch(job);
      }
      jobs.clear();
    },
  };
}
