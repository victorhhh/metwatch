import { expect, test } from 'bun:test';
import { extractInspectorUrl, toRuntimeMetrics, type TargetSample } from '../src/core/runtime-manager.ts';

test('extractInspectorUrl handles Node and Bun banners', () => {
  expect(extractInspectorUrl('Debugger listening on ws://127.0.0.1:9229/c2650262-83eb-46e6-b7fc-0324bc265ec6'))
    .toBe('ws://127.0.0.1:9229/c2650262-83eb-46e6-b7fc-0324bc265ec6');
  expect(extractInspectorUrl('  ws://localhost:53071/ia6en4d5grr')).toBe('ws://localhost:53071/ia6en4d5grr');
  expect(extractInspectorUrl('  https://debug.bun.sh/#localhost:53071/ia6en4d5grr')).toBeNull();
  expect(extractInspectorUrl('connecting to ws://example.com:80/x')).toBeNull();
  expect(extractInspectorUrl('Debugger ending on ws://127.0.0.1:9229/c2650262')).toBeNull();
  expect(extractInspectorUrl('fetching ws://localhost:3000/socket')).toBeNull();
});

const MB = 1024 * 1024;
const sample = (heapUsed: number): TargetSample => ({
  rss: 1, heapUsed, heapTotal: 100 * MB, external: 0, arrayBuffers: 0, handles: 2, requests: 0, uptime: 5, lag: 3,
});

test('toRuntimeMetrics counts a GC when heap drops by more than 15%', () => {
  const ps = { id: 'api', pid: 7, gcState: { lastHeap: 0, count: 0, totalMs: 0, lastPauseMs: null as number | null } };
  expect(toRuntimeMetrics(ps, sample(80 * MB)).gc.count).toBe(0);
  expect(toRuntimeMetrics(ps, sample(78 * MB)).gc.count).toBe(0);
  const m = toRuntimeMetrics(ps, sample(40 * MB));
  expect(m.gc.count).toBe(1);
  expect(m).toMatchObject({ managedId: 'api', pid: 7, eventLoopLag: 3, activeHandles: 2 });
});

test('toRuntimeMetrics reports an impossible heapTotal (below heapUsed) as unknown', () => {
  const ps = { id: 'b', pid: 1, gcState: { lastHeap: 0, count: 0, totalMs: 0, lastPauseMs: null as number | null } };
  expect(toRuntimeMetrics(ps, { ...sample(9 * MB), heapTotal: 7 * MB }).heapTotal).toBe(0);
});
