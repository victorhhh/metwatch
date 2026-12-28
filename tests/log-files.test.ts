// Managed process output written to disk, with rotation.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createLogFiles, formatLogLine, logFileName } from '../src/core/log-files.ts';
import { DEFAULT_CONFIG } from '../src/types/config.types.ts';
import { bus } from '../src/core/event-bus.ts';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'mw-logs-'));

describe('log files', () => {
  test('file names are safe and say which stream they hold', () => {
    expect(logFileName('api', 'stdout')).toBe('api.out.log');
    expect(logFileName('api', 'stderr')).toBe('api.err.log');
    expect(logFileName('../../etc/passwd', 'stdout')).toBe('.._.._etc_passwd.out.log');
    expect(logFileName('pm2:web', 'stdout')).toBe('pm2_web.out.log');
  });

  test('lines carry an ISO timestamp', () => {
    expect(formatLogLine('hello', Date.parse('2026-09-17T18:00:00.000Z'))).toBe('2026-09-17T18:00:00.000Z: hello\n');
  });

  test('output is written per process and stream, and PM2 / Docker are skipped', async () => {
    const dir = tmp();
    const files = createLogFiles({ ...DEFAULT_CONFIG.logFiles, dir }, dir);
    try {
      bus.emit('log:line', { id: 'api', stream: 'stdout', line: 'listening', timestamp: Date.parse('2026-09-17T18:00:00.000Z') });
      bus.emit('log:line', { id: 'api', stream: 'stderr', line: 'boom', timestamp: Date.parse('2026-09-17T18:00:01.000Z') });
      // These already have files of their own, written by PM2 and the engine.
      bus.emit('log:line', { id: 'pm2:web', stream: 'stdout', line: 'nope', timestamp: Date.now() });
      bus.emit('log:line', { id: 'docker:db', stream: 'stdout', line: 'nope', timestamp: Date.now() });
      await files.close();

      expect(readdirSync(dir).sort()).toEqual(['api.err.log', 'api.out.log']);
      expect(readFileSync(join(dir, 'api.out.log'), 'utf8')).toBe('2026-09-17T18:00:00.000Z: listening\n');
      expect(readFileSync(join(dir, 'api.err.log'), 'utf8')).toBe('2026-09-17T18:00:01.000Z: boom\n');
      expect(files.paths('api').stdout).toBe(join(dir, 'api.out.log'));
    } finally {
      await files.close();
    }
  });

  test('a time window can be read back, both streams in order', async () => {
    const dir = tmp();
    const files = createLogFiles({ ...DEFAULT_CONFIG.logFiles, dir }, dir);
    const at = (s: number): number => Date.parse('2026-09-17T18:00:00.000Z') + s * 1000;
    try {
      bus.emit('log:line', { id: 'api', stream: 'stdout', line: 'first run', timestamp: at(0) });
      bus.emit('log:line', { id: 'api', stream: 'stdout', line: 'listening: 3000', timestamp: at(10) });
      bus.emit('log:line', { id: 'api', stream: 'stderr', line: 'boom', timestamp: at(12) });
      bus.emit('log:line', { id: 'api', stream: 'stdout', line: 'next run', timestamp: at(20) });
      await files.close();
      const lines = await files.read('api', { since: at(5), until: at(15) });
      expect(lines.map(l => `${l.stream} ${l.line}`)).toEqual(['stdout listening: 3000', 'stderr boom']);
      expect(await files.read('other', { since: 0, until: at(99) })).toEqual([]);
    } finally {
      await files.close();
    }
  });

  test('a closed handle stops writing', async () => {
    const dir = tmp();
    const files = createLogFiles({ ...DEFAULT_CONFIG.logFiles, dir }, dir);
    await files.close();
    bus.emit('log:line', { id: 'api', stream: 'stdout', line: 'after close', timestamp: Date.now() });
    expect(readdirSync(dir)).toEqual([]);
  });

  test('rotation settings are validated by the config', async () => {
    const { resolveConfig } = await import('../src/core/config.ts');
    expect(resolveConfig({}).config.logFiles).toEqual(DEFAULT_CONFIG.logFiles);

    const ok = resolveConfig({ logFiles: { enabled: false, maxSize: '50M', maxFiles: 10, compress: false } });
    expect(ok.warnings).toEqual([]);
    expect(ok.config.logFiles).toMatchObject({ enabled: false, maxSize: '50M', maxFiles: 10, compress: false });

    const bad = resolveConfig({ logFiles: { maxSize: 'huge', maxFiles: 1000, enabled: 'yes' } });
    expect(bad.warnings).toHaveLength(3);
    expect(bad.config.logFiles).toEqual(DEFAULT_CONFIG.logFiles);
  });
});
