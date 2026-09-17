import { describe, expect, test } from 'bun:test';
import { buildSpawnArgs, computeBackoffDelay, nextBackoffAttempt } from '../src/core/launcher.ts';

describe('back-off', () => {
  test('delay schedule caps at 30s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(computeBackoffDelay))
      .toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  test('quick crashes escalate, a stable run resets', () => {
    let attempt = 0;
    attempt = nextBackoffAttempt(attempt, 500);    expect(attempt).toBe(1);
    attempt = nextBackoffAttempt(attempt, 500);    expect(attempt).toBe(2);
    attempt = nextBackoffAttempt(attempt, 500);    expect(attempt).toBe(3);
    attempt = nextBackoffAttempt(attempt, 60_000); expect(attempt).toBe(1);
  });
});

describe('buildSpawnArgs', () => {
  test('adds --inspect=0 only for node/bun when opted in', () => {
    expect(buildSpawnArgs({ command: 'bun', args: ['run', 'a.ts'], inspect: true })).toEqual(['--inspect=0', 'run', 'a.ts']);
    expect(buildSpawnArgs({ command: 'C:\\tools\\node.exe', args: ['a.js'], inspect: true })).toEqual(['--inspect=0', 'a.js']);
    expect(buildSpawnArgs({ command: 'node', args: ['a.js'] })).toEqual(['a.js']);
    expect(buildSpawnArgs({ command: 'python', args: ['a.py'], inspect: true })).toEqual(['a.py']);
  });

  test('does not duplicate a user-supplied inspect flag', () => {
    expect(buildSpawnArgs({ command: 'node', args: ['--inspect=9229', 'a.js'], inspect: true })).toEqual(['--inspect=9229', 'a.js']);
  });
});

describe('exit codes', () => {
  test('exit 0 is a normal stop, a non-zero exit is a crash', async () => {
    const { createLauncher } = await import('../src/core/launcher.ts');
    const { bus } = await import('../src/core/event-bus.ts');
    const events: string[] = [];
    const unsubs = [
      bus.on('managed:stopped', ({ id }) => events.push(`stopped:${id}`)),
      bus.on('managed:crashed', ({ id, exitCode }) => events.push(`crashed:${id}:${exitCode}`)),
    ];
    const launcher = createLauncher([
      { name: 'done', command: process.execPath, args: ['-e', 'process.exit(0)'], autoRestart: false },
      { name: 'boom', command: process.execPath, args: ['-e', 'process.exit(3)'], autoRestart: false },
    ]);
    try {
      launcher.startAll();
      const deadline = Date.now() + 10_000;
      while (events.length < 2 && Date.now() < deadline) await Bun.sleep(50);
      expect(events.sort()).toEqual(['crashed:boom:3', 'stopped:done']);
      expect(launcher.get('done')?.status).toBe('stopped');
      expect(launcher.get('boom')?.status).toBe('crashed');
    } finally {
      launcher.stopAll();
      for (const u of unsubs) u();
    }
  }, 15_000);
});
