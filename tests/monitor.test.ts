import { afterEach, describe, expect, test } from 'bun:test';
import { bus } from '../src/core/event-bus.ts';
import { createMonitor, webhookBody, type Alert, type MonitorHandle } from '../src/core/monitor.ts';
import { resolveConfig } from '../src/core/config.ts';
import type { AlertsConfig, AlertWebhook } from '../src/types/config.types.ts';
import type { ManagedProcess } from '../src/types/managed-process.types.ts';

const base: AlertsConfig = {
  webhooks: [{ url: 'https://hooks.example/x', format: 'slack' }],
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
    expect(webhookBody('slack', alert)).toEqual({ text: 'MetWatch · box · api crashed' });
    expect(webhookBody('discord', alert)).toEqual({ content: 'MetWatch · box · api crashed' });
    expect(webhookBody('json', alert)).toMatchObject({ source: 'metwatch', kind: 'crash', process: 'api', text: 'MetWatch · box · api crashed' });
  });
});

describe('alerts & integrations config', () => {
  test('defaults', () => {
    const { config, warnings } = resolveConfig({});
    expect(warnings).toEqual([]);
    expect(config.integrations.pm2).toBe(true);
    expect(config.alerts).toEqual({ webhooks: [], crash: true, restartLoop: { restarts: 5, withinSec: 300 }, memoryMB: null, cooldownSec: 300 });
  });

  test('valid alert settings are applied', () => {
    const { config, warnings } = resolveConfig({
      integrations: { pm2: false },
      alerts: {
        webhooks: [{ url: 'https://hooks.slack.com/services/x', format: 'slack' }, { url: 'http://localhost:9000/hook' }],
        crash: false, restartLoop: null, memoryMB: 512, cooldownSec: 0,
      },
    });
    expect(warnings).toEqual([]);
    expect(config.integrations.pm2).toBe(false);
    expect(config.alerts).toEqual({
      webhooks: [{ url: 'https://hooks.slack.com/services/x', format: 'slack' }, { url: 'http://localhost:9000/hook', format: 'json' }],
      crash: false, restartLoop: null, memoryMB: 512, cooldownSec: 0,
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
