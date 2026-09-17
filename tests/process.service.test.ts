import { describe, expect, test } from 'bun:test';
import {
  computeProcessCpu,
  parseGetProcessOutput,
  parseTasklistCsv,
  selectTopProcesses,
} from '../src/services/process.service.ts';
import type { ProcessInfo } from '../src/types/process.types.ts';

describe('parseGetProcessOutput', () => {
  test('parses rows and tolerates empty (access-denied) fields', () => {
    const raw = [
      '1234\tnode\t50000000\t104857600\t12\t300\t1700000000000',
      '4\tSystem\t\t8192\t150\t0\t',
      '',
      'garbage line',
    ].join('\r\n');
    expect(parseGetProcessOutput(raw)).toEqual([
      { pid: 1234, name: 'node', cpuTicks: 50_000_000, memory: 104_857_600, threads: 12, handles: 300, startedAt: 1_700_000_000_000 },
      { pid: 4, name: 'System', cpuTicks: null, memory: 8192, threads: 150, handles: 0, startedAt: null },
    ]);
  });
});

describe('computeProcessCpu', () => {
  test('one core fully busy on a 4-core machine is 25%', () => {
    // 1000ms of CPU time = 10,000,000 ticks
    expect(computeProcessCpu(0, 10_000_000, 1000, 4)).toBe(25);
  });
  test('no baseline or no data → 0', () => {
    expect(computeProcessCpu(undefined, 10_000_000, 1000, 4)).toBe(0);
    expect(computeProcessCpu(0, null, 1000, 4)).toBe(0);
    expect(computeProcessCpu(0, 10_000_000, 0, 4)).toBe(0);
  });
  test('counter going backwards (PID reused) → 0, and capped at 100', () => {
    expect(computeProcessCpu(50_000_000, 10_000_000, 1000, 4)).toBe(0);
    expect(computeProcessCpu(0, 1_000_000_000, 1000, 1)).toBe(100);
  });
});

test('parseTasklistCsv', () => {
  const raw = '"System Idle Process","0","Services","0","8 K"\n"chrome.exe","42","Console","1","123,456 K"\n';
  expect(parseTasklistCsv(raw)).toEqual([
    { name: 'System Idle Process', pid: 0, memKb: 8 },
    { name: 'chrome.exe', pid: 42, memKb: 123_456 },
  ]);
});

function proc(pid: number, cpu: number, memory: number): ProcessInfo {
  return { pid, name: `p${pid}`, command: '', cpu, memory, memoryPercent: 0, status: 'running', startedAt: null, ppid: null, user: '', threads: 1, handles: 0 };
}

describe('selectTopProcesses', () => {
  test('returns the union of top by CPU and top by memory', () => {
    const list = [proc(1, 90, 1), proc(2, 50, 2), proc(3, 1, 999), proc(4, 0, 3)];
    expect(selectTopProcesses(list, 2).map(p => p.pid)).toEqual([1, 2, 3, 4]);
    expect(selectTopProcesses(list, 1).map(p => p.pid)).toEqual([1, 3]);
  });
  test('short lists are only sorted', () => {
    expect(selectTopProcesses([proc(1, 1, 0), proc(2, 5, 0)], 10).map(p => p.pid)).toEqual([2, 1]);
  });
});
