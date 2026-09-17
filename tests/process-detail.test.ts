import { describe, expect, test } from 'bun:test';
import { createUsageHistory, niceCeil, sampleFor } from '../src/ui/widgets/process-detail.widget.tsx';
import type { ProcessInfo } from '../src/types/process.types.ts';
import type { ManagedProcess } from '../src/types/managed-process.types.ts';

const proc = (pid: number, cpu: number, memory: number): ProcessInfo =>
  ({ pid, name: 'node', command: 'node app.js', cpu, memory, memoryPercent: 0, threads: 1, user: '' }) as ProcessInfo;

const managed = (name: string, pids: number[]): ManagedProcess => ({
  name, command: 'node', args: [], autoRestart: true,
  pid: pids[0] ?? null, pids, status: 'running', restarts: 0, startedAt: 0, exitCode: null,
});

describe('process detail sampling', () => {
  test('sums every pid of an app and ignores others', () => {
    const list = [proc(1, 10, 100), proc(2, 5, 50), proc(3, 99, 999)];
    expect(sampleFor(list, new Set([1, 2]))).toEqual({ cpu: 15, memory: 150 });
  });

  test('returns null when no pid is alive', () => {
    expect(sampleFor([proc(1, 1, 1)], new Set([42]))).toBeNull();
  });

  test('usage history records managed apps and drops removed ones', () => {
    let apps = [managed('api', [1]), managed('pm2:worker', [2, 3])];
    const history = createUsageHistory(() => apps);

    history.sample([proc(1, 10, 100), proc(2, 1, 10), proc(3, 2, 20)]);
    history.sample([proc(1, 30, 120), proc(2, 1, 10)]);

    expect(history.get('api')!.cpu.last(10)).toEqual([10, 30]);
    expect(history.get('api')!.peak).toEqual({ cpu: 30, memory: 120 });
    expect(history.get('pm2:worker')!.mem.last(10)).toEqual([30, 10]);

    apps = [managed('api', [1])];
    history.sample([proc(1, 5, 90)]);
    expect(history.get('pm2:worker')).toBeUndefined();
    expect(history.get('api')!.cpu.count).toBe(3);
  });

  test('a stopped app records zero without touching its peak', () => {
    const history = createUsageHistory(() => [managed('api', [])]);
    history.sample([proc(1, 50, 500)]);
    expect(history.get('api')!.cpu.last(1)).toEqual([0]);
    expect(history.get('api')!.peak.cpu).toBe(0);
  });

  test('chart scales round up and respect a floor', () => {
    expect(niceCeil(0.24, 1)).toBe(1);
    expect(niceCeil(3.1, 1)).toBe(5);
    expect(niceCeil(12, 1)).toBe(20);
    expect(niceCeil(211, 1)).toBe(250);
    expect(niceCeil(0, 1)).toBe(1);
  });
});
