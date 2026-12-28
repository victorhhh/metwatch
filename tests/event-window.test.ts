import { describe, expect, test } from 'bun:test';
import { eventWindow } from '../src/utils/event-window.ts';
import type { MonitorEvent } from '../src/types/monitor.types.ts';

const ev = (at: number, kind: MonitorEvent['kind'], process = 'api', extra: Partial<MonitorEvent> = {}): MonitorEvent =>
  ({ at, kind, process, message: `${process} ${kind}`, ...extra });

describe('eventWindow', () => {
  // Two runs of api: the first crashes, the second starts one second later.
  const crash = ev(20_000, 'crashed');
  const alert = ev(20_000, 'alert', 'api', { alert: 'crash' });
  const second = ev(21_000, 'started');
  const events = [
    ev(10_000, 'started'), ev(15_000, 'started', 'other'), crash, alert,
    second, ev(21_000, 'restarted'), ev(30_000, 'stopped'),
  ];

  test('a crash covers its own run and never the next one', () => {
    expect(eventWindow(events, crash)).toEqual({ since: 9_950, until: 20_999, startKnown: true });
    expect(eventWindow(events, alert)).toEqual({ since: 9_950, until: 20_999, startKnown: true });
  });

  test('a stop starts at the latest run', () => {
    expect(eventWindow(events, events.at(-1)!)).toEqual({ since: 20_950, until: 31_500, startKnown: true });
  });

  test('a start covers the first minute, or less if the run ended before', () => {
    expect(eventWindow(events, second).until).toBe(31_500);
    expect(eventWindow([second], second)).toEqual({ since: 20_950, until: 81_000, startKnown: true });
  });

  test('an unknown start falls back to the minutes before the event', () => {
    expect(eventWindow([crash], crash)).toEqual({ since: 20_000 - 600_000, until: 21_500, startKnown: false });
  });
});
