import { describe, expect, test } from 'bun:test';
import { bar, colorPercent, formatBytes, formatPercent, formatUptime, truncate } from '../src/utils/formatters.ts';

describe('formatBytes', () => {
  test('zero and negative', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
  });
  test('unit selection', () => {
    expect(formatBytes(512)).toBe('512.0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 ** 3 * 2, 0)).toBe('2 GB');
  });
  test('caps at TB', () => {
    expect(formatBytes(1024 ** 5)).toBe('1024.0 TB');
  });
});

test('formatPercent', () => {
  expect(formatPercent(73.456)).toBe('73.5%');
});

test('formatUptime', () => {
  expect(formatUptime(-1)).toBe('—');
  expect(formatUptime(42)).toBe('42s');
  expect(formatUptime(3723)).toBe('1h 2m 3s');
  expect(formatUptime(90061)).toBe('1d 1h 1m');
});

test('truncate pads, keeps or shortens', () => {
  expect(truncate('abc', 5)).toBe('abc  ');
  expect(truncate('abcde', 5)).toBe('abcde');
  expect(truncate('hello world', 8)).toBe('hello...');
});

test('bar clamps to 0–100', () => {
  expect(bar(50, 4)).toBe('██  ');
  expect(bar(150, 4)).toBe('████');
  expect(bar(-10, 4)).toBe('    ');
});

test('colorPercent thresholds', () => {
  expect(colorPercent(59.9)).toBe('green');
  expect(colorPercent(60)).toBe('yellow');
  expect(colorPercent(85)).toBe('red');
});
