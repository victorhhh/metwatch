// ---------------------------------------------------------------------------
// Monitor — history, event log and alerts for managed processes (MetWatch and
// PM2 alike). Runs inside the host (dashboard or daemon).
//
//   history  one CPU/memory point per process every sampleMs (default 60s),
//            kept for retentionMin (default 24h), in memory
//   events   last MAX_EVENTS lifecycle events and alerts
//   alerts   crash · restart loop (N restarts within a window) · memory limit,
//            each with a per-process cooldown, delivered to configured
//            webhooks (generic JSON, Slack or Discord)
//
// Sampling is skipped entirely while there are no managed processes.
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import { createPoller, type PollerHandle } from './poller.ts';
import type { LauncherHandle } from './launcher.ts';
import { fetchProcessList } from '../services/process.service.ts';
import type { AlertsConfig, AlertWebhook } from '../types/config.types.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';

const MAX_EVENTS = 500;
const WEBHOOK_TIMEOUT_MS = 5_000;

import type { AlertKind, HistoryPoint, MonitorEvent } from '../types/monitor.types.ts';

export type { AlertKind, HistoryPoint, MonitorEvent };

export interface Alert {
  kind:    AlertKind;
  process: string;
  message: string;
  at:      number;
  host:    string;
}

export type ProcessSampler = (pids: ReadonlySet<number>) => Promise<Map<number, { cpu: number; memory: number }>>;

export interface MonitorOptions {
  managed:       Pick<LauncherHandle, 'getAll'>;
  alerts:        AlertsConfig;
  hostname:      string;
  sampleMs?:     number;
  retentionMin?: number;
  sampler?:      ProcessSampler;
  send?:         (webhook: AlertWebhook, alert: Alert) => Promise<void>;
  now?:          () => number;
}

export interface MonitorHandle {
  start:   () => void;
  stop:    () => void;
  events:  (opts: { limit: number; since?: number; process?: string }) => MonitorEvent[];
  history: (name: string, minutes: number) => HistoryPoint[];
  /** Run one sampling pass now (tests, first data point). */
  sample:  () => Promise<void>;
}

// ── Webhooks ──────────────────────────────────────────────────────────────────

/** Request body for a webhook. Exported for tests. */
export function webhookBody(format: AlertWebhook['format'], alert: Alert): unknown {
  const text = `MetWatch · ${alert.host} · ${alert.message}`;
  switch (format) {
    case 'slack':   return { text };
    case 'discord': return { content: text };
    default:        return { source: 'metwatch', ...alert, text };
  }
}

async function postWebhook(webhook: AlertWebhook, alert: Alert): Promise<void> {
  const res = await fetch(webhook.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(webhookBody(webhook.format, alert)),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`webhook ${new URL(webhook.url).host} answered ${res.status}`);
}

const defaultSampler: ProcessSampler = async (pids) => {
  const list = await fetchProcessList(1, pids);
  return new Map(list.filter(p => pids.has(p.pid)).map(p => [p.pid, { cpu: p.cpu, memory: p.memory }]));
};

function pidsOf(p: ManagedProcess): number[] {
  return p.pids && p.pids.length > 0 ? p.pids : p.pid !== null ? [p.pid] : [];
}

// ── Monitor ───────────────────────────────────────────────────────────────────

export function createMonitor(opts: MonitorOptions): MonitorHandle {
  const now = opts.now ?? Date.now;
  const sampleMs = opts.sampleMs ?? 60_000;
  const retentionMs = (opts.retentionMin ?? 24 * 60) * 60_000;
  const sampler = opts.sampler ?? defaultSampler;
  const send = opts.send ?? postWebhook;

  const events: MonitorEvent[] = [];
  const history = new Map<string, HistoryPoint[]>();
  const restartTimes = new Map<string, number[]>();
  const lastAlert = new Map<string, number>();
  const unsubs: Array<() => void> = [];
  let poller: PollerHandle | null = null;

  function record(event: MonitorEvent): void {
    events.push(event);
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    bus.emit('monitor:event', event);
  }

  function alert(kind: AlertKind, process: string, message: string): void {
    const key = `${kind}:${process}`;
    const at = now();
    const previous = lastAlert.get(key);
    if (previous !== undefined && at - previous < opts.alerts.cooldownSec * 1000) return;
    lastAlert.set(key, at);

    record({ at, kind: 'alert', alert: kind, process, message });
    const payload: Alert = { kind, process, message, at, host: opts.hostname };
    for (const webhook of opts.alerts.webhooks) {
      void send(webhook, payload).catch((err: unknown) => {
        bus.emit('app:error', { source: 'alerts', error: err instanceof Error ? err : new Error(String(err)) });
      });
    }
  }

  function noteRestart(process: string): void {
    const loop = opts.alerts.restartLoop;
    const at = now();
    const times = (restartTimes.get(process) ?? []).filter(t => loop && at - t <= loop.withinSec * 1000);
    times.push(at);
    restartTimes.set(process, times);
    if (loop && times.length >= loop.restarts) {
      alert('restart-loop', process, `${process} crashed ${times.length} times in the last ${loop.withinSec}s`);
    }
  }

  async function sample(): Promise<void> {
    const managed = opts.managed.getAll();
    if (managed.length === 0) return;

    const needed = new Set(managed.filter(p => p.runtime?.memoryBytes === undefined).flatMap(pidsOf));
    const byPid = needed.size > 0 ? await sampler(needed) : new Map<number, { cpu: number; memory: number }>();
    const at = now();

    for (const p of managed) {
      let cpu: number | null = p.runtime?.cpuPercent ?? null;
      let memory: number | null = p.runtime?.memoryBytes ?? null;
      if (memory === null) {
        const samples = pidsOf(p).map(pid => byPid.get(pid)).filter((s): s is { cpu: number; memory: number } => s !== undefined);
        if (samples.length > 0) {
          cpu = samples.reduce((n, s) => n + s.cpu, 0);
          memory = samples.reduce((n, s) => n + s.memory, 0);
        }
      }
      if (p.status !== 'running') { cpu = null; memory = null; }

      const points = history.get(p.name) ?? [];
      points.push({ at, cpu, memory });
      while (points.length > 0 && at - points[0]!.at > retentionMs) points.shift();
      history.set(p.name, points);

      const limit = opts.alerts.memoryMB;
      if (limit !== null && memory !== null && memory > limit * 1024 * 1024) {
        alert('memory', p.name, `${p.name} uses ${Math.round(memory / 1024 / 1024)} MB (limit ${limit} MB)`);
      }
    }
  }

  return {
    start() {
      unsubs.push(
        bus.on('managed:started', ({ id, pid }) => record({ at: now(), kind: 'started', process: id, message: `${id} started (pid ${pid})` })),
        bus.on('managed:stopped', ({ id }) => record({ at: now(), kind: 'stopped', process: id, message: `${id} stopped` })),
        // Manual restarts are not a loop; only crashes count towards restartLoop.
        bus.on('managed:restarted', ({ id, restarts }) => {
          record({ at: now(), kind: 'restarted', process: id, message: `${id} restarted (#${restarts})` });
        }),
        bus.on('managed:crashed', ({ id, exitCode, restarts }) => {
          record({ at: now(), kind: 'crashed', process: id, message: `${id} crashed (exit ${exitCode ?? '?'}, ${restarts} restarts)` });
          if (opts.alerts.crash) alert('crash', id, `${id} crashed with exit code ${exitCode ?? 'unknown'}`);
          noteRestart(id);
        }),
      );
      poller = createPoller({
        intervalMs: sampleMs,
        initialDelayMs: Math.min(sampleMs, 5_000),
        task: sample,
        onError: (error) => bus.emit('app:error', { source: 'monitor', error }),
      });
      poller.start();
    },
    stop() {
      poller?.stop();
      for (const u of unsubs.splice(0)) u();
    },
    events({ limit, since, process }) {
      return events
        .filter(e => (since === undefined || e.at >= since) && (process === undefined || e.process === process))
        .slice(-limit);
    },
    history(name, minutes) {
      const from = now() - minutes * 60_000;
      return (history.get(name) ?? []).filter(p => p.at >= from);
    },
    sample,
  };
}
