import { expect, test } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// With no instance running, the reading happens in the command itself; on
// Windows a PowerShell session left open kept it from ever returning.
test('mw snapshot prints one reading and exits', async () => {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'bin', 'mw.ts'), 'snapshot', '--json', '--top', '2'], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, METWATCH_HOME: mkdtempSync(join(tmpdir(), 'mw-snap-')) },
  });
  const out = new Response(proc.stdout).text();
  const timer = setTimeout(() => proc.kill(), 45_000);
  const code = await proc.exited;
  clearTimeout(timer);
  expect(code).toBe(0);
  expect(JSON.parse(await out).processes.topCpu.length).toBeLessThanOrEqual(2);
}, 60_000);
