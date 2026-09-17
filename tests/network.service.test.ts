import { describe, expect, test } from 'bun:test';
import { buildNetworkMetrics, computeRate, parseWindowsNetOutput, type IfaceCounters } from '../src/services/network.service.ts';
import { formatBytesCompact, formatRate, fitEnd, padStartTo } from '../src/utils/formatters.ts';

describe('computeRate', () => {
  test('normal delta', () => {
    expect(computeRate(1000, 3000, 2)).toBe(1000);
  });
  test('no fake spikes: missing, zero baseline, reset or bad interval → 0', () => {
    expect(computeRate(undefined, 5e9, 2)).toBe(0);
    expect(computeRate(null, 5e9, 2)).toBe(0);
    expect(computeRate(0, 5_884_566_995, 2.15)).toBe(0);   // the 2.7 GB/s spike case
    expect(computeRate(5e9, 1000, 2)).toBe(0);            // counter reset
    expect(computeRate(1000, null, 2)).toBe(0);
    expect(computeRate(1000, 2000, 0)).toBe(0);
  });
});

test('parseWindowsNetOutput', () => {
  const raw = [
    'Wi-Fi\tWireless80211\tUp\t5885797803\t587094802\t1011370\t518445\t0\t1\t2\t3\t192.168.0.236\tfe80::1%21',
    'Loopback Pseudo-Interface 1\tLoopback\tUp\t0\t0\t0\t0\t0\t0\t0\t0\t127.0.0.1\t::1',
    'broken line',
  ].join('\r\n');
  const rows = parseWindowsNetOutput(raw);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({
    iface: 'Wi-Fi', loopback: false, operstate: 'up',
    rxBytes: 5885797803, txBytes: 587094802, rxPackets: 1011370, txPackets: 518445,
    rxErrors: 0, txErrors: 1, rxDrops: 2, txDrops: 3, ip4: '192.168.0.236', ip6: 'fe80::1%21',
  });
  expect(rows[1]!.loopback).toBe(true);
});

function counters(iface: string, rx: number | null, tx: number | null, extra: Partial<IfaceCounters> = {}): IfaceCounters {
  return {
    iface, operstate: 'up', loopback: false, ip4: '', ip6: '',
    rxBytes: rx, txBytes: tx, rxPackets: null, txPackets: null,
    rxErrors: 0, txErrors: 0, rxDrops: 0, txDrops: 0, ...extra,
  };
}

test('buildNetworkMetrics skips loopback, sums totals and sorts busiest up interfaces first', () => {
  const prev = {
    ts: 0,
    byIface: new Map([
      ['eth0', counters('eth0', 1000, 1000)],
      ['wlan0', counters('wlan0', 1000, 1000)],
      ['lo', counters('lo', 1000, 1000, { loopback: true })],
    ]),
  };
  const m = buildNetworkMetrics(prev, [
    counters('eth0', 3000, 2000),
    counters('wlan0', 11000, 1000),
    counters('lo', 99000, 99000, { loopback: true }),
    counters('docker0', 0, 0, { operstate: 'down' }),
  ], 1000);
  expect(m.interfaces.map(i => i.iface)).toEqual(['wlan0', 'eth0', 'docker0']);
  expect(m.totalRxBytesPerSec).toBe(12000);
  expect(m.totalTxBytesPerSec).toBe(1000);
});

test('compact formatters', () => {
  expect(formatBytesCompact(0)).toBe('0B');
  expect(formatBytesCompact(512)).toBe('512B');
  expect(formatBytesCompact(1536)).toBe('1.5K');
  expect(formatBytesCompact(930 * 1024 ** 3)).toBe('930G');
  expect(formatRate(0)).toBe('0 B/s');
  expect(formatRate(4403)).toBe('4.3 KB/s');
  expect(fitEnd('hello world', 6)).toBe('hello…');
  expect(fitEnd('hi', 4)).toBe('hi  ');
  expect(padStartTo('12345', 3)).toBe('345');
});
