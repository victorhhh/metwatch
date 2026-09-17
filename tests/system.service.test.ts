import { expect, test } from 'bun:test';
import { computeCoreUsage } from '../src/services/system.service.ts';
import { buildDiskIo } from '../src/services/disk.service.ts';

test('computeCoreUsage from cumulative os.cpus() times', () => {
  const prev = [{ idle: 1000, total: 2000 }, { idle: 500, total: 500 }];
  const curr = [{ idle: 1500, total: 3000 }, { idle: 1500, total: 1500 }];
  expect(computeCoreUsage(prev, curr)).toEqual([50, 0]);
});

test('computeCoreUsage handles missing baseline and zero deltas', () => {
  expect(computeCoreUsage([], [{ idle: 1, total: 2 }])).toEqual([0]);
  expect(computeCoreUsage([{ idle: 1, total: 2 }], [{ idle: 1, total: 2 }])).toEqual([0]);
});

test('buildDiskIo uses fsStats bytes/sec and disksIO ops/sec', () => {
  expect(buildDiskIo({ rx_sec: 2048.4, wx_sec: 1024 }, { rIO_sec: 10.6, wIO_sec: 3 })).toEqual({
    readBytesPerSec: 2048, writeBytesPerSec: 1024, readIOPS: 11, writeIOPS: 3,
  });
});

test('buildDiskIo is null when byte rates are unavailable', () => {
  expect(buildDiskIo(null, { rIO_sec: 5, wIO_sec: 5 })).toBeNull();
  expect(buildDiskIo({ rx_sec: null, wx_sec: null }, null)).toBeNull();
});
