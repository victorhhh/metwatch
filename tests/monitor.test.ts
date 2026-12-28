import { afterEach, describe, expect, test } from 'bun:test';
import { bus } from '../src/core/event-bus.ts';
import { createMonitor, webhookBody, type Alert, type MonitorHandle } from '../src/core/monitor.ts';
import { resolveConfig } from '../src/core/config.ts';
import type { AlertsConfig, AlertWebhook } from '../src/types/config.types.ts';
import type { ManagedProcess } from '../src/types/managed-process.types.ts';

const base: AlertsConfig = {
  webhooks: [{ url: 'https://hooks.example/x', format: 'slack' }],
  email: null,
  crash: true,
  restartLoop: { restarts: 3, withinSec: 60 },
  memoryMB: 100,
  cooldownSec: 300,
};

function managed(name: string, memoryBytes?: number, pid = 1): ManagedProcess {
  return {
    name, command: 'node', args: [], autoRestart: true, pid, status: 'running', restarts: 0, startedAt: 0, exitCode: null,
    ...(memoryBytes !== undefined ? { runtime: { memoryBytes, cpuPercent: 2 } } : {}),
  };
}

describe('monitor', () => {
  let monitor: MonitorHandle | null = null;
  afterEach(() => { monitor?.stop(); monitor = null; });

  function setup(alerts: AlertsConfig, list: ManagedProcess[], clock: { t: number }) {
    const sent: Array<{ webhook: AlertWebhook; alert: Alert }> = [];
    monitor = createMonitor({
      managed: { getAll: () => list },
      alerts,
      hostname: 'box',
      sampleMs: 3_600_000,
      now: () => clock.t,
      send: async (webhook, alert) => { sent.push({ webhook, alert }); },
      sampler: async (pids) => new Map([...pids].map(pid => [pid, { cpu: 5, memory: 10 * 1024 * 1024 }])),
    });
    monitor.start();
    return sent;
  }

  test('crash alerts respect the cooldown; crash loops alert once per window', async () => {
    const clock = { t: 1_000_000 };
    const sent = setup(base, [], clock);
    for (let i = 0; i < 4; i++) {
      bus.emit('managed:crashed', { id: 'pm2:web', exitCode: 1, restarts: i + 1 });
      clock.t += 5_000;
    }
    await Bun.sleep(10);
    expect(sent.map(s => s.alert.kind)).toEqual(['crash', 'restart-loop']);
    expect(sent[1]!.alert.message).toContain('crashed 3 times');

    clock.t += 301_000; // past cooldown
    bus.emit('managed:crashed', { id: 'pm2:web', exitCode: 1, restarts: 5 });
    await Bun.sleep(10);
    expect(sent.map(s => s.alert.kind)).toEqual(['crash', 'restart-loop', 'crash']);

    const events = monitor!.events({ limit: 100, process: 'pm2:web' });
    expect(events.filter(e => e.kind === 'crashed')).toHaveLength(5);
    expect(events.filter(e => e.kind === 'alert')).toHaveLength(3);
  });

  test('manual restarts are recorded but never count as a crash loop', async () => {
    const clock = { t: 0 };
    const sent = setup({ ...base, crash: false }, [], clock);
    for (let i = 0; i < 5; i++) bus.emit('managed:restarted', { id: 'api', pid: 1, restarts: i });
    await Bun.sleep(10);
    expect(sent).toEqual([]);
    expect(monitor!.events({ limit: 10 }).map(e => e.kind)).toEqual(['restarted', 'restarted', 'restarted', 'restarted', 'restarted']);
  });

  test('sampling builds history from PM2 numbers or the sampler, and alerts on memory', async () => {
    const clock = { t: 10 * 60_000 };
    const list = [managed('pm2:web', 150 * 1024 * 1024), managed('api', undefined, 42)];
    const sent = setup(base, list, clock);
    await monitor!.sample();
    clock.t += 60_000;
    await monitor!.sample();

    expect(monitor!.history('pm2:web', 60)).toEqual([
      { at: 10 * 60_000, cpu: 2, memory: 150 * 1024 * 1024 },
      { at: 11 * 60_000, cpu: 2, memory: 150 * 1024 * 1024 },
    ]);
    expect(monitor!.history('api', 60).map(p => p.memory)).toEqual([10 * 1024 * 1024, 10 * 1024 * 1024]);
    // A 1-minute window only reaches back to the sample taken a minute ago.
    clock.t += 30_000;
    expect(monitor!.history('api', 1).map(p => p.at)).toEqual([11 * 60_000]);
    expect(sent.map(s => `${s.alert.kind}:${s.alert.process}`)).toEqual(['memory:pm2:web']);
  });

  test('webhook payload formats', () => {
    const alert: Alert = { kind: 'crash', process: 'api', message: 'api crashed', at: 1, host: 'box' };
    expect(webhookBody({ format: 'slack' }, alert)).toEqual({ text: 'MetWatch · box · api crashed' });
    expect(webhookBody({ format: 'discord' }, alert)).toEqual({ content: 'MetWatch · box · api crashed' });
    expect(webhookBody({ format: 'json' }, alert)).toMatchObject({ source: 'metwatch', kind: 'crash', process: 'api', text: 'MetWatch · box · api crashed' });
    expect(webhookBody({ format: 'telegram', chatId: '-1001234' }, alert))
      .toEqual({ chat_id: '-1001234', text: 'MetWatch · box · api crashed', disable_web_page_preview: true });
  });
});

describe('alerts & integrations config', () => {
  test('defaults', () => {
    const { config, warnings } = resolveConfig({});
    expect(warnings).toEqual([]);
    expect(config.integrations.pm2).toBe(true);
    expect(config.integrations.docker).toBe(true);
    expect(config.alerts).toEqual({ webhooks: [], email: null, crash: true, restartLoop: { restarts: 5, withinSec: 300 }, memoryMB: null, cooldownSec: 300 });
  });

  test('valid alert settings are applied', () => {
    const { config, warnings } = resolveConfig({
      integrations: { pm2: false, docker: false },
      alerts: {
        webhooks: [{ url: 'https://hooks.slack.com/services/x', format: 'slack' }, { url: 'http://localhost:9000/hook' }],
        crash: false, restartLoop: null, memoryMB: 512, cooldownSec: 0,
      },
    });
    expect(warnings).toEqual([]);
    expect(config.integrations.pm2).toBe(false);
    expect(config.integrations.docker).toBe(false);
    expect(config.alerts).toEqual({
      webhooks: [{ url: 'https://hooks.slack.com/services/x', format: 'slack' }, { url: 'http://localhost:9000/hook', format: 'json' }],
      email: null, crash: false, restartLoop: null, memoryMB: 512, cooldownSec: 0,
    });
  });

  test('invalid alert settings are dropped with warnings', () => {
    const { config, warnings } = resolveConfig({
      alerts: { webhooks: [{ url: 'ftp://x' }, { url: 'not a url' }, { url: 'https://ok.example', format: 'teams' }], memoryMB: -1, restartLoop: { restarts: 0 } },
      integrations: { pm2: 'yes' },
    });
    expect(config.alerts.webhooks).toEqual([]);
    expect(config.alerts.memoryMB).toBeNull();
    expect(config.alerts.restartLoop).toEqual({ restarts: 5, withinSec: 300 });
    expect(config.integrations.pm2).toBe(true);
    expect(warnings).toHaveLength(6);
  });
});

describe('monitor persistence', () => {
  test('history and events survive a restart, and long ranges come from the database', async () => {
    const { createHistoryStore } = await import('../src/core/history-db.ts');
    const { mkdtempSync } = await import('fs');
    const { join } = await import('path');
    const { tmpdir } = await import('os');
    const path = join(mkdtempSync(join(tmpdir(), 'mw-hist-')), 'metwatch.db');
    const clock = { t: 10_000_000_000 };
    const list = [managed('api', 50 * 1024 * 1024)];
    const make = (retentionMin = 60) => createMonitor({
      managed: { getAll: () => list }, alerts: { ...base, webhooks: [] }, hostname: 'box', sampleMs: 3_600_000,
      now: () => clock.t, retentionMin, store: createHistoryStore({ path, retentionDays: 30 }),
    });

    const first = make();
    first.start();
    await first.sample();
    bus.emit('managed:crashed', { id: 'api', exitCode: 1, restarts: 1 });
    first.stop();

    clock.t += 60_000;
    const second = make();
    second.start();
    expect(second.history('api', 60).map(p => p.memory)).toEqual([50 * 1024 * 1024]);
    expect(second.events({ limit: 10 }).map(e => e.kind)).toContain('crashed');
    await second.sample();
    second.stop();

    // Two hours later the in-memory window (1h) is empty, but the database still has both samples.
    clock.t += 2 * 60 * 60_000;
    const third = make();
    third.start();
    expect(third.history('api', 60)).toEqual([]);
    expect(third.history('api', 7 * 24 * 60)).toHaveLength(2);
    expect(third.events({ limit: 10, since: clock.t - 7 * 24 * 60 * 60_000 }).map(e => e.kind)).toContain('crashed');
    third.stop();
  });

  test('the database prunes old rows and keeps queries per process', async () => {
    const { createHistoryStore } = await import('../src/core/history-db.ts');
    const store = createHistoryStore({ path: ':memory:', retentionDays: 1 });
    const now = 1_000 * 86_400_000;
    store.addSamples(now - 3 * 86_400_000, [{ name: 'api', cpu: 1, memory: 2 }]);
    store.addSamples(now - 60_000, [{ name: 'api', cpu: 3, memory: 4 }, { name: 'jobs', cpu: 5, memory: 6 }]);
    store.addEvent({ at: now - 3 * 86_400_000, kind: 'crashed', process: 'api', message: 'old' });
    store.addEvent({ at: now - 60_000, kind: 'started', process: 'api', message: 'new' });

    expect(store.history('api', 0)).toHaveLength(2);
    expect(store.history('jobs', 0)).toEqual([{ at: now - 60_000, cpu: 5, memory: 6 }]);
    expect(store.prune(now)).toBeGreaterThanOrEqual(2);
    expect(store.history('api', 0)).toEqual([{ at: now - 60_000, cpu: 3, memory: 4 }]);
    expect(store.events({ limit: 10 }).map(e => e.message)).toEqual(['new']);
    expect(store.recent(now - 86_400_000).history['api']).toHaveLength(1);
    store.close();
  });

  test('alerts can be replaced at runtime and tested', async () => {
    const sent: string[] = [];
    const m = createMonitor({
      managed: { getAll: () => [] }, alerts: { ...base, webhooks: [] }, hostname: 'box', sampleMs: 3_600_000,
      send: async (w) => { if (w.url.includes('fail')) throw new Error('boom'); sent.push(w.url); },
    });
    expect(await m.testAlerts()).toEqual([]);
    m.setAlerts({ ...base, webhooks: [{ url: 'https://ok.example/', format: 'json' }, { url: 'https://fail.example/', format: 'slack' }] });
    expect(m.alerts().webhooks).toHaveLength(2);
    expect(await m.testAlerts()).toEqual([
      { url: 'https://ok.example/', ok: true },
      { url: 'https://fail.example/', ok: false, error: 'boom' },
    ]);
    expect(sent).toEqual(['https://ok.example/']);
  });
});

describe('telegram alerts', () => {
  test('config needs a valid chat id', () => {
    const ok = resolveConfig({ alerts: { webhooks: [
      { url: 'https://api.telegram.org/bot123:ABC/sendMessage', format: 'telegram', chatId: '-1001234567890' },
      { url: 'https://api.telegram.org/bot123:ABC/sendMessage', format: 'telegram', chatId: 987654321 },
      { url: 'https://api.telegram.org/bot123:ABC/sendMessage', format: 'telegram', chatId: '@alerts_channel' },
    ] } });
    expect(ok.warnings).toEqual([]);
    expect(ok.config.alerts.webhooks.map(w => w.chatId)).toEqual(['-1001234567890', '987654321', '@alerts_channel']);

    const bad = resolveConfig({ alerts: { webhooks: [
      { url: 'https://api.telegram.org/bot123:ABC/sendMessage', format: 'telegram' },
      { url: 'https://api.telegram.org/bot123:ABC/sendMessage', format: 'telegram', chatId: 'not a chat' },
    ] } });
    expect(bad.config.alerts.webhooks).toEqual([]);
    expect(bad.warnings).toHaveLength(2);
  });

  test('delivers sendMessage and reports Telegram errors without leaking the token', async () => {
    const received: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as { chat_id: string };
        received.push({ path: new URL(req.url).pathname, body });
        return body.chat_id === '42'
          ? Response.json({ ok: true, result: {} })
          : Response.json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, { status: 400 });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}/botSECRET-TOKEN/sendMessage`;
      const m = createMonitor({
        managed: { getAll: () => [] }, hostname: 'box', sampleMs: 3_600_000,
        alerts: { ...base, webhooks: [{ url, format: 'telegram', chatId: '42' }, { url, format: 'telegram', chatId: '7' }] },
      });
      const results = await m.testAlerts();
      expect(results[0]).toEqual({ url, ok: true });
      expect(results[1]!.ok).toBe(false);
      expect(results[1]!.error).toContain('chat not found');
      expect(results[1]!.error).not.toContain('SECRET-TOKEN');
      expect(received[0]).toMatchObject({ path: '/botSECRET-TOKEN/sendMessage', body: { chat_id: '42' } });
    } finally {
      server.stop(true);
    }
  });
});
