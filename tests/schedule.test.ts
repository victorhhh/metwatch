// Scheduled (cron) and file-triggered (watch) restarts.

import { describe, expect, test } from 'bun:test';
import { resolve } from 'path';
import { createScheduler, cronError, watchPaths } from '../src/core/schedule.ts';
import { parseManagedProcessDef } from '../src/core/config.ts';
import { bus } from '../src/core/event-bus.ts';
import type { LauncherHandle } from '../src/core/launcher.ts';
import type { ManagedProcess } from '../src/types/managed-process.types.ts';

function proc(over: Partial<ManagedProcess> = {}): ManagedProcess {
  return {
    name: 'api', command: 'bun', args: ['server.ts'], autoRestart: true,
    pid: 100, status: 'running', restarts: 0, startedAt: Date.now(), exitCode: null,
    ...over,
  };
}

function fakeLauncher(list: ManagedProcess[]): LauncherHandle {
  return {
    startAll: () => undefined,
    restart: () => undefined,
    stop: () => undefined,
    remove: () => false,
    stopAll: () => undefined,
    getAll: () => list,
    get: (id) => list.find(p => p.name === id),
    start: () => ({ ok: false, error: 'no' }),
  };
}

/** Collect restart requests emitted while `fn` runs. */
async function restarts(fn: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const unsub = bus.on('managed:restart:requested', ({ id }) => seen.push(id));
  try {
    await fn();
  } finally {
    unsub();
  }
  return seen;
}

describe('cron expressions', () => {
  test('valid expressions pass, invalid ones explain why', () => {
    expect(cronError('0 4 * * *')).toBeNull();
    expect(cronError('*/15 * * * * *')).toBeNull();
    expect(cronError('every tuesday')).toBeTruthy();
    expect(cronError('99 * * * *')).toBeTruthy();
  });

  test('the config rejects a bad cron and keeps a good one', () => {
    const bad = parseManagedProcessDef({ name: 'api', command: 'bun', cron: 'nope' });
    expect('error' in bad && bad.error).toContain('cron is invalid');

    const ok = parseManagedProcessDef({ name: 'api', command: 'bun', cron: ' 0 4 * * * ' });
    expect('def' in ok && ok.def.cron).toBe('0 4 * * *');
  });

  test('a cron job restarts a running process, and only that one', async () => {
    const list = [proc(), proc({ name: 'idle', cron: undefined })];
    list[0]!.cron = '* * * * * *'; // every second
    const scheduler = createScheduler({ launcher: fakeLauncher(list) });
    try {
      const seen = await restarts(() => Bun.sleep(1_500));
      expect(seen).toContain('api');
      expect(seen).not.toContain('idle');
      expect(scheduler.nextRun('api')).toBeInstanceOf(Date);
      expect(scheduler.nextRun('idle')).toBeNull();
    } finally {
      scheduler.stop();
    }
  });

  test('a stopped process is never resurrected by its schedule', async () => {
    const list = [proc({ status: 'stopped', pid: null, cron: '* * * * * *' })];
    const scheduler = createScheduler({ launcher: fakeLauncher(list) });
    try {
      expect(await restarts(() => Bun.sleep(1_500))).toEqual([]);
    } finally {
      scheduler.stop();
    }
  });
});

describe('watching files', () => {
  test('paths resolve against the process working directory', () => {
    const cwd = process.platform === 'win32' ? 'C:\\srv\\app' : '/srv/app';
    expect(watchPaths({ watch: true, cwd })).toEqual([cwd]);
    expect(watchPaths({ watch: ['src', 'lib'], cwd })).toEqual([resolve(cwd, 'src'), resolve(cwd, 'lib')]);
    expect(watchPaths({ watch: false, cwd })).toEqual([]);
    expect(watchPaths({ cwd })).toEqual([]);
  });

  test('noisy directories are ignored and changes are debounced into one restart', async () => {
    const list = [proc({ watch: ['src'], watchIgnore: ['**/*.tmp'], cwd: process.cwd() })];
    let fire: ((path: string) => void) | null = null;
    let watched: { paths: string[]; ignored: string[] } | null = null;
    let closed = 0;

    const scheduler = createScheduler({
      launcher: fakeLauncher(list),
      debounceMs: 60,
      createWatcher: (paths, ignored, onChange) => {
        watched = { paths, ignored };
        fire = onChange;
        return { close: () => { closed++; } };
      },
    });

    try {
      expect(watched!.paths).toEqual([resolve(process.cwd(), 'src')]);
      expect(watched!.ignored).toContain('**/node_modules/**');
      expect(watched!.ignored).toContain('**/.git/**');
      expect(watched!.ignored).toContain('**/*.tmp');

      const seen = await restarts(async () => {
        fire!('src/a.ts');
        fire!('src/b.ts');
        fire!('src/c.ts');
        await Bun.sleep(200);
      });
      expect(seen).toEqual(['api']);
    } finally {
      scheduler.stop();
    }
    expect(closed).toBe(1);
  });

  test('a change to a stopped process does nothing, and jobs go away with the process', async () => {
    const list = [proc({ status: 'stopped', pid: null, watch: true, cwd: process.cwd() })];
    let fire: ((path: string) => void) | null = null;
    let closed = 0;
    const scheduler = createScheduler({
      launcher: fakeLauncher(list),
      debounceMs: 10,
      createWatcher: (_p, _i, onChange) => { fire = onChange; return { close: () => { closed++; } }; },
    });
    try {
      const seen = await restarts(async () => { fire!('index.ts'); await Bun.sleep(60); });
      expect(seen).toEqual([]);

      // The process is removed (e.g. replaced by `mw start`): the watcher closes.
      list.length = 0;
      scheduler.sync();
      expect(closed).toBe(1);
    } finally {
      scheduler.stop();
    }
  });
});
