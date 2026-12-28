// Email alerts: configuration, message shape and delivery through the monitor.

import { describe, expect, test } from 'bun:test';
import { resolveConfig } from '../src/core/config.ts';
import { emailMessage } from '../src/core/notify-email.ts';
import { createMonitor, type Alert } from '../src/core/monitor.ts';
import { bus } from '../src/core/event-bus.ts';
import { DEFAULT_CONFIG } from '../src/types/config.types.ts';

const SMTP = { to: 'ops@example.com', from: 'MetWatch <alerts@example.com>', host: 'smtp.example.com', user: 'alerts', pass: 'secret-smtp-pass' };

describe('email alert configuration', () => {
  test('a minimal config gets STARTTLS defaults', () => {
    const { config, warnings } = resolveConfig({ alerts: { email: { to: 'ops@example.com', from: 'a@b.co', host: 'smtp.b.co' } } });
    expect(warnings).toEqual([]);
    expect(config.alerts.email).toEqual({ to: ['ops@example.com'], from: 'a@b.co', host: 'smtp.b.co', port: 587, secure: false });
  });

  test('secure implies port 465, and an explicit port wins', () => {
    const implicit = resolveConfig({ alerts: { email: { ...SMTP, secure: true } } }).config.alerts.email;
    expect(implicit).toMatchObject({ port: 465, secure: true });

    const explicit = resolveConfig({ alerts: { email: { ...SMTP, port: 2525 } } }).config.alerts.email;
    expect(explicit).toMatchObject({ port: 2525, secure: false });
  });

  test('several recipients are kept, bad ones rejected with a warning', () => {
    const many = resolveConfig({ alerts: { email: { ...SMTP, to: ['a@b.co', 'Ops <c@d.co>'] } } });
    expect(many.warnings).toEqual([]);
    expect(many.config.alerts.email?.to).toEqual(['a@b.co', 'Ops <c@d.co>']);

    const bad = resolveConfig({ alerts: { email: { ...SMTP, to: ['not-an-address'] } } });
    expect(bad.config.alerts.email).toBeNull();
    expect(bad.warnings).toHaveLength(1);

    const noHost = resolveConfig({ alerts: { email: { to: 'a@b.co', from: 'a@b.co' } } });
    expect(noHost.config.alerts.email).toBeNull();
  });

  test('email is off unless configured', () => {
    expect(resolveConfig({}).config.alerts.email).toBeNull();
    expect(resolveConfig({ alerts: { email: null } }).config.alerts.email).toBeNull();
  });
});

describe('email alert delivery', () => {
  test('the message names the host, process and kind', () => {
    const alert: Alert = { kind: 'restart-loop', process: 'api', message: 'api crashed 5 times in the last 300s', at: Date.parse('2026-09-17T18:00:00Z'), host: 'box' };
    const { subject, text } = emailMessage(alert);
    expect(subject).toBe('[MetWatch] box: crash loop — api');
    expect(text).toContain('api crashed 5 times in the last 300s');
    expect(text).toContain('Host:    box');
    expect(text).toContain('2026-09-17T18:00:00.000Z');
  });

  test('a crash reaches both the webhooks and the mailbox', async () => {
    const sent: Alert[] = [];
    const posted: string[] = [];
    const monitor = createMonitor({
      managed: { getAll: () => [] },
      hostname: 'box',
      alerts: { ...DEFAULT_CONFIG.alerts, webhooks: [{ url: 'https://hooks.example/x', format: 'slack' }], cooldownSec: 0 },
      send: async (webhook) => { posted.push(webhook.url); },
      sendEmail: async (alert) => { sent.push(alert); },
    });
    monitor.start();
    try {
      bus.emit('managed:crashed', { id: 'api', exitCode: 1, restarts: 1 });
      await Bun.sleep(20);
      expect(posted).toEqual(['https://hooks.example/x']);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: 'crash', process: 'api', host: 'box' });
    } finally {
      monitor.stop();
    }
  });

  test('a test alert reports the mailbox without leaking the password', async () => {
    const monitor = createMonitor({
      managed: { getAll: () => [] },
      hostname: 'box',
      alerts: { ...DEFAULT_CONFIG.alerts, webhooks: [], email: { to: ['ops@example.com'], from: 'a@b.co', host: 'smtp.example.com', port: 587, secure: false, user: 'alerts', pass: 'secret-smtp-pass' } },
      sendEmail: async () => { throw new Error('535 authentication failed'); },
    });
    try {
      const results = await monitor.testAlerts();
      expect(results).toHaveLength(1);
      expect(results[0]!.ok).toBe(false);
      expect(results[0]!.url).toBe('email smtp.example.com → ops@example.com');
      expect(JSON.stringify(results)).not.toContain('secret-smtp-pass');
    } finally {
      monitor.stop();
    }
  });
});
