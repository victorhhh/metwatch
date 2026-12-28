// ---------------------------------------------------------------------------
// Monitor — history, event log and alerts for managed processes (MetWatch and
// PM2 alike). Runs inside the host (dashboard or daemon).
//
//   history  one CPU/memory point per process every sampleMs (default 60s).
//            The recent window (retentionMin, default 24h) stays in memory for
//            the dashboards; with a store (SQLite, core/history-db.ts) every
//            sample is also written to disk, so longer ranges and restarts
//            work, and old rows are pruned daily.
//   events   last MAX_EVENTS lifecycle events and alerts
//   alerts   crash · restart loop (N restarts within a window) · memory limit,
//            each with a per-process cooldown, delivered to configured
//            webhooks (generic JSON, Slack or Discord)
//
// Sampling is skipped entirely while there are no managed processes.
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import { createPoller, type PollerHandle } from './poller.ts';
import { createEmailNotifier, type EmailNotifier } from './notify-email.ts';
import type { LauncherHandle } from './launcher.ts';
import { fetchProcessList } from '../services/process.service.ts';
import type { AlertsConfig, AlertWebhook } from '../types/config.types.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';

const MAX_EVENTS = 500;
const WEBHOOK_TIMEOUT_MS = 5_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;

import type { AlertKind, HistoryPoint, MonitorEvent } from '../types/monitor.types.ts';

export type { AlertKind, HistoryPoint, MonitorEvent };

export interface Alert {
  kind:    AlertKind;
  process: string;
  message: string;
  at:      number;
  host:    string;
}

/** What a store persists between runs. */
export interface MonitorState {
  history: Record<string, HistoryPoint[]>;
  events:  MonitorEvent[];
}

/** Persistent history; see core/history-db.ts. */
export interface MonitorStore {
  recent: (from: number) => MonitorState;
  addSamples: (at: number, samples: Array<{ name: string; cpu: number | null; memory: number | null }>) => void;
  addEvent: (event: MonitorEvent) => void;
  history: (name: string, from: number) => HistoryPoint[];
  events: (opts: { limit: number; since?: number; process?: string }) => MonitorEvent[];
  prune: (now?: number) => number;
  close?: () => void;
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
  /** Email delivery; the default builds one from alerts.email when set. */
  sendEmail?:    ((alert: Alert) => Promise<void>) | null;
  now?:          () => number;
  /** Persist history and events across restarts. */
  store?:        MonitorStore;
}

export interface MonitorHandle {
  start:   () => void;
  stop:    () => void;
  events:  (opts: { limit: number; since?: number; process?: string }) => MonitorEvent[];
  history: (name: string, minutes: number) => HistoryPoint[];
  /** Run one sampling pass now (tests, first data point). */
  sample:  () => Promise<void>;
  alerts:    () => AlertsConfig;
  /** Replace alert rules at runtime (cooldowns and loop counters are kept). */
  setAlerts: (alerts: AlertsConfig) => void;
  /** Send a test alert to every destination; one result per webhook and per email config. */
  testAlerts: () => Promise<Array<{ url: string; ok: boolean; error?: string }>>;
}

// ── Webhooks ──────────────────────────────────────────────────────────────────

/** Request body for a webhook. Exported for tests. */
export function webhookBody(webhook: Pick<AlertWebhook, 'format' | 'chatId'>, alert: Alert): unknown {
  const text = `MetWatch · ${alert.host} · ${alert.message}`;
  switch (webhook.format) {
    case 'slack':    return { text };
    case 'discord':  return { content: text };
    // Plain text (no parse_mode), so process names never break Markdown/HTML parsing.
    case 'telegram': return { chat_id: webhook.chatId, text, disable_web_page_preview: true };
    default:         return { source: 'metwatch', ...alert, text };
  }
}

async function postWebhook(webhook: AlertWebhook, alert: Alert): Promise<void> {
  const res = await fetch(webhook.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(webhookBody(webhook, alert)),
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) {
    // Telegram explains failures (wrong chat id, bot not in the group…) in `description`.
    let detail = '';
    if (webhook.format === 'telegram') {
      try {
        const body = await res.json() as { description?: unknown };
        if (typeof body.description === 'string') detail = `: ${body.description}`;
      } catch { /* not JSON */ }
    }
    // Never include the URL path: webhook URLs and bot tokens are secrets.
    throw new Error(`webhook ${new URL(webhook.url).host} answered ${res.status}${detail}`);
  }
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

  // Email is optional and its transport is built on first use; it is rebuilt
  // whenever setAlerts() changes the SMTP settings.
  let emailNotifier: EmailNotifier | null = null;
  let emailKey = '';
  const emailSender = (): ((alert: Alert) => Promise<void>) | null => {
    if (opts.sendEmail !== undefined) return opts.sendEmail;
    const config = alerts.email;
    if (!config) {
      emailNotifier?.close();
      emailNotifier = null;
      emailKey = '';
      return null;
    }
    const key = JSON.stringify(config);
    if (key !== emailKey) {
      emailNotifier?.close();
      emailNotifier = createEmailNotifier(config);
      emailKey = key;
    }
    return (alert) => emailNotifier!.send(alert);
  };
  let alerts = opts.alerts;
  let pruneTimer: ReturnType<typeof setInterval> | null = null;

  const events: MonitorEvent[] = [];
  const history = new Map<string, HistoryPoint[]>();
  const restartTimes = new Map<string, number[]>();
  const lastAlert = new Map<string, number>();
  const unsubs: Array<() => void> = [];
  let poller: PollerHandle | null = null;

  const report = (err: unknown): void => {
    bus.emit('app:error', { source: 'monitor', error: err instanceof Error ? err : new Error(String(err)) });
  };

  function restore(): void {
    if (!opts.store) return;
    try {
      const state = opts.store.recent(now() - retentionMs);
      for (const [name, points] of Object.entries(state.history)) {
        if (points.length > 0) history.set(name, points);
      }
      events.push(...state.events.slice(-MAX_EVENTS));
    } catch (err) {
      report(err);
    }
  }

  function record(event: MonitorEvent): void {
    events.push(event);
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    bus.emit('monitor:event', event);
    try {
      opts.store?.addEvent(event);
    } catch (err) {
      report(err);
    }
  }

  function alert(kind: AlertKind, process: string, message: string): void {
    const key = `${kind}:${process}`;
    const at = now();
    const previous = lastAlert.get(key);
    if (previous !== undefined && at - previous < alerts.cooldownSec * 1000) return;
    lastAlert.set(key, at);

    record({ at, kind: 'alert', alert: kind, process, message });
    const payload: Alert = { kind, process, message, at, host: opts.hostname };
    const report = (err: unknown): void => {
      bus.emit('app:error', { source: 'alerts', error: err instanceof Error ? err : new Error(String(err)) });
    };
    for (const webhook of alerts.webhooks) {
      void send(webhook, payload).catch(report);
    }
    void emailSender()?.(payload).catch(report);
  }

  function noteRestart(process: string): void {
    const loop = alerts.restartLoop;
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
    const written: Array<{ name: string; cpu: number | null; memory: number | null }> = [];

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
      written.push({ name: p.name, cpu, memory });

      const limit = alerts.memoryMB;
      if (limit !== null && memory !== null && memory > limit * 1024 * 1024) {
        alert('memory', p.name, `${p.name} uses ${Math.round(memory / 1024 / 1024)} MB (limit ${limit} MB)`);
      }
    }
    try {
      opts.store?.addSamples(at, written);
    } catch (err) {
      report(err);
    }
  }

  return {
    start() {
      restore();
      unsubs.push(
        bus.on('managed:started', ({ id, pid }) => record({ at: now(), kind: 'started', process: id, message: `${id} started (pid ${pid})` })),
        bus.on('managed:stopped', ({ id }) => record({ at: now(), kind: 'stopped', process: id, message: `${id} stopped` })),
        bus.on('managed:removed', ({ id }) => {
          restartTimes.delete(id);
          record({ at: now(), kind: 'removed', process: id, message: `${id} removed` });
        }),
        // Manual restarts are not a loop; only crashes count towards restartLoop.
        bus.on('managed:restarted', ({ id, restarts }) => {
          record({ at: now(), kind: 'restarted', process: id, message: `${id} restarted (#${restarts})` });
        }),
        bus.on('managed:crashed', ({ id, exitCode, restarts }) => {
          record({ at: now(), kind: 'crashed', process: id, message: `${id} crashed (exit ${exitCode ?? '?'}, ${restarts} restarts)` });
          if (alerts.crash) alert('crash', id, `${id} crashed with exit code ${exitCode ?? 'unknown'}`);
          noteRestart(id);
        }),
      );
      if (opts.store) {
        const prune = (): void => { try { opts.store?.prune(now()); } catch (err) { report(err); } };
        prune();
        pruneTimer = setInterval(prune, PRUNE_EVERY_MS);
        pruneTimer.unref?.();
      }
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
      if (pruneTimer) clearInterval(pruneTimer);
      pruneTimer = null;
      for (const u of unsubs.splice(0)) u();
      emailNotifier?.close();
      emailNotifier = null;
      opts.store?.close?.();
    },
    events({ limit, since, process }) {
      const inMemory = events
        .filter(e => (since === undefined || e.at >= since) && (process === undefined || e.process === process))
        .slice(-limit);
      // Older than the memory window: ask the database.
      if (opts.store && since !== undefined && since < now() - retentionMs) {
        try {
          return opts.store.events({ limit, since, ...(process !== undefined ? { process } : {}) });
        } catch (err) {
          report(err);
        }
      }
      return inMemory;
    },
    history(name, minutes) {
      const from = now() - minutes * 60_000;
      // Beyond the window kept in memory, read the database.
      if (minutes * 60_000 > retentionMs && opts.store) {
        try {
          return opts.store.history(name, from);
        } catch (err) {
          report(err);
        }
      }
      return (history.get(name) ?? []).filter(p => p.at >= from);
    },
    sample,
    alerts: () => alerts,
    setAlerts(next) { alerts = next; },
    async testAlerts() {
      const payload: Alert = { kind: 'crash', process: 'test', message: 'Test alert from MetWatch: alerts are working.', at: now(), host: opts.hostname };
      const results = await Promise.all(alerts.webhooks.map(async (webhook) => {
        try {
          await send(webhook, payload);
          return { url: webhook.url, ok: true };
        } catch (err) {
          return { url: webhook.url, ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }));
      const email = emailSender();
      if (email) {
        // Identified by host and recipients: an SMTP password is never shown.
        const label = `email ${alerts.email?.host ?? ''} → ${alerts.email?.to.join(', ') ?? ''}`;
        try {
          await email(payload);
          results.push({ url: label, ok: true });
        } catch (err) {
          results.push({ url: label, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return results;
    },
  };
}
