import { expect, test } from 'bun:test';
import { createPoller } from '../src/core/poller.ts';

test('never runs the task concurrently, even when it is slower than the interval', async () => {
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const poller = createPoller({
    intervalMs: 5,
    task: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(20);
      active--;
      runs++;
    },
  });
  poller.start();
  await Bun.sleep(110);
  poller.stop();
  await Bun.sleep(30);
  expect(maxActive).toBe(1);
  expect(runs).toBeGreaterThanOrEqual(3);
});

test('errors are reported, polling continues, and stop halts further runs', async () => {
  const errors: string[] = [];
  let runs = 0;
  const poller = createPoller({
    intervalMs: 5,
    task: async () => { runs++; throw new Error(`boom ${runs}`); },
    onError: (e) => errors.push(e.message),
  });
  poller.start();
  await Bun.sleep(40);
  poller.stop();
  const after = runs;
  await Bun.sleep(30);
  expect(errors.length).toBeGreaterThanOrEqual(2);
  expect(runs).toBe(after);
});

test('trigger joins an in-flight run instead of starting another', async () => {
  let runs = 0;
  const poller = createPoller({ intervalMs: 1000, task: async () => { runs++; await Bun.sleep(20); } });
  await Promise.all([poller.trigger(), poller.trigger()]);
  expect(runs).toBe(1);
});
