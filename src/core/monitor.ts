// ---------------------------------------------------------------------------
// Monitor — history, event log and alerts for managed processes (MetWatch and
// PM2 alike). Runs inside the host (dashboard or daemon).
//
//   history  one CPU/memory point per process every sampleMs (default 60s),
//            kept for retentionMin (default 24h); with a store it survives
//            restarts (saved after every sample and shortly after events)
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
const SAVE_AFTER_EVENT_MS = 5_000;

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

export interface MonitorStore {
  load: () => MonitorState | null;
  save: (state: MonitorState) => void;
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
  /** Send a test alert to every webhook; one result per webhook. */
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
  let alerts = opts.alerts;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const events: MonitorEvent[] = [];
  const history = new Map<string, HistoryPoint[]>();
  const restartTimes = new Map<string, number[]>();
  const lastAlert = new Map<string, number>();
  const unsubs: Array<() => void> = [];
  let poller: PollerHandle | null = null;

  function save(): void {
    if (!opts.store) return;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try {
      opts.store.save({ history: Object.fromEntries(history), events: [...events] });
    } catch (err) {
      bus.emit('app:error', { source: 'monitor', error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  function saveSoon(): void {
    if (!opts.store || saveTimer) return;
    saveTimer = setTimeout(save, SAVE_AFTER_EVENT_MS);
  }

  function restore(): void {
    let state: MonitorState | null = null;
    try {
      state = opts.store?.load() ?? null;
    } catch (err) {
      bus.emit('app:error', { source: 'monitor', error: err instanceof Error ? err : new Error(String(err)) });
    }
    if (!state) return;
    const from = now() - retentionMs;
    for (const [name, points] of Object.entries(state.history)) {
      const kept = points.filter(p => p.at >= from);
      if (kept.length > 0) history.set(name, kept);
    }
    events.push(...state.events.filter(e => e.at >= from).slice(-MAX_EVENTS));
  }

  function record(event: MonitorEvent): void {
    events.push(event);
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    bus.emit('monitor:event', event);
    saveSoon();
  }

  function alert(kind: AlertKind, process: string, message: string): void {
    const key = `${kind}:${process}`;
    const at = now();
    const previous = lastAlert.get(key);
    if (previous !== undefined && at - previous < alerts.cooldownSec * 1000) return;
    lastAlert.set(key, at);

    record({ at, kind: 'alert', alert: kind, process, message });
    const payload: Alert = { kind, process, message, at, host: opts.hostname };
    for (const webhook of alerts.webhooks) {
      void send(webhook, payload).catch((err: unknown) => {
        bus.emit('app:error', { source: 'alerts', error: err instanceof Error ? err : new Error(String(err)) });
      });
    }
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

      const limit = alerts.memoryMB;
      if (limit !== null && memory !== null && memory > limit * 1024 * 1024) {
        alert('memory', p.name, `${p.name} uses ${Math.round(memory / 1024 / 1024)} MB (limit ${limit} MB)`);
      }
    }
    save();
  }

  return {
    start() {
      restore();
      unsubs.push(
        bus.on('managed:started', ({ id, pid }) => record({ at: now(), kind: 'started', process: id, message: `${id} started (pid ${pid})` })),
        bus.on('managed:stopped', ({ id }) => record({ at: now(), kind: 'stopped', process: id, message: `${id} stopped` })),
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
      if (saveTimer) save();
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
    alerts: () => alerts,
    setAlerts(next) { alerts = next; },
    async testAlerts() {
      const payload: Alert = { kind: 'crash', process: 'test', message: 'Test alert from MetWatch: webhooks are working.', at: now(), host: opts.hostname };
      return Promise.all(alerts.webhooks.map(async (webhook) => {
        try {
          await send(webhook, payload);
          return { url: webhook.url, ok: true };
        } catch (err) {
          return { url: webhook.url, ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }));
    },
  };
}
