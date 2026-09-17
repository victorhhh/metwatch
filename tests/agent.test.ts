import { describe, expect, test } from 'bun:test';
import { parseDuration } from '../src/utils/duration.ts';
import { parseManagedProcessDef } from '../src/core/config.ts';
import { createLauncher } from '../src/core/launcher.ts';
import { topProcesses } from '../src/core/snapshot.ts';
import { probePort } from '../src/core/wait.ts';
import { countProcNetTcp } from '../src/services/network.service.ts';
import { diskIoFromSamples, parseWindowsDiskOutput } from '../src/services/disk.service.ts';
import { parsePageFileOutput } from '../src/services/system.service.ts';
import { formatManagedTable } from '../src/cli/format.ts';
import {
  daemonStatus, getLogs, listManaged, listProcesses, startProcess, type McpDeps,
} from '../src/mcp/tools.ts';
import type { IpcRequest, IpcResponse } from '../src/core/ipc.ts';
import type { ProcessInfo } from '../src/types/process.types.ts';
import type { ManagedProcess } from '../src/types/managed-process.types.ts';
import net from 'net';

test('parseDuration', () => {
  expect(parseDuration('500ms')).toBe(500);
  expect(parseDuration('30s')).toBe(30_000);
  expect(parseDuration('1.5m')).toBe(90_000);
  expect(parseDuration('2h')).toBe(7_200_000);
  expect(parseDuration('10')).toBe(10_000);
  expect(parseDuration('-5s')).toBeNull();
  expect(parseDuration('soon')).toBeNull();
});

test('parseManagedProcessDef', () => {
  expect(parseManagedProcessDef({ name: 'api', command: 'bun' })).toEqual({ def: { name: 'api', command: 'bun', args: [], autoRestart: true } });
  expect(parseManagedProcessDef({ name: 'x'.repeat(65), command: 'bun' })).toHaveProperty('error');
  expect(parseManagedProcessDef({ name: 'api', command: 'bun', autoRestart: 'yes' })).toHaveProperty('error');
  expect(parseManagedProcessDef(null)).toHaveProperty('error');
});

describe('launcher.start', () => {
  test('adds a process at runtime and refuses to start a running name twice', async () => {
    const launcher = createLauncher([]);
    const def = { name: 'sleeper', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], autoRestart: false };
    const first = launcher.start(def);
    expect(first.ok).toBe(true);
    expect(launcher.get('sleeper')?.status).toBe('running');
    expect(launcher.start(def)).toEqual({ ok: false, error: '"sleeper" is already running' });

    launcher.stop('sleeper');
    await Bun.sleep(300);
    expect(launcher.get('sleeper')?.status).toBe('stopped');
    expect(launcher.start(def).ok).toBe(true);
    launcher.stopAll();
    await Bun.sleep(200);
  });
});

function proc(pid: number, name: string, cpu: number, memory: number): ProcessInfo {
  return { pid, name, command: name, cpu, memory, memoryPercent: 0, status: 'running', startedAt: null, ppid: null, user: '', threads: 1, handles: 0 };
}

test('topProcesses ranks by CPU and by memory', () => {
  const list = [proc(1, 'a', 5, 10), proc(2, 'b', 50, 1), proc(3, 'c', 1, 99)];
  const { topCpu, topMemory } = topProcesses(list, 2);
  expect(topCpu.map(p => p.pid)).toEqual([2, 1]);
  expect(topMemory.map(p => p.pid)).toEqual([3, 1]);
});

test('probePort detects a listening socket', async () => {
  const server = net.createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  expect(await probePort(port, '127.0.0.1')).toBe(true);
  await new Promise(r => server.close(r));
  expect(await probePort(port, '127.0.0.1')).toBe(false);
});

describe('platform metric parsers', () => {
  test('countProcNetTcp counts ESTABLISHED and LISTEN states', () => {
    const table = [
      '  sl  local_address                         remote_address                        st ...',
      '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000',
      '   1: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000',
      '   2: 0100007F:1F90 0100007F:D432 01 00000000:00000000 00:00000000 00000000',
      '   3: 0100007F:1F90 0100007F:D433 08 00000000:00000000 00:00000000 00000000',
    ].join('\n');
    expect(countProcNetTcp(table)).toEqual({ established: 2, listening: 1 });
  });

  test('Windows disk counters → rates', () => {
    const a = parseWindowsDiskOutput('1000\t2000\t10\t20\t0')!;
    const b = parseWindowsDiskOutput('5000\t2000\t30\t20\t20000000\r\n')!; // 2 seconds later
    expect(diskIoFromSamples(a, b)).toEqual({ readBytesPerSec: 2000, writeBytesPerSec: 0, readIOPS: 10, writeIOPS: 0 });
    expect(diskIoFromSamples(null, b)).toBeNull();
    expect(diskIoFromSamples(b, a)).toBeNull();
    expect(parseWindowsDiskOutput('garbage')).toBeNull();
  });

  test('Windows page file sizes are MB', () => {
    expect(parsePageFileOutput('26624\t285\r\n1024\t0\r\n')).toEqual({ total: 27648 * 1024 * 1024, used: 285 * 1024 * 1024 });
    expect(parsePageFileOutput('')).toEqual({ total: 0, used: 0 });
  });
});

test('formatManagedTable aligns columns', () => {
  const p: ManagedProcess = { name: 'api', command: 'bun', args: ['run', 'a.ts'], autoRestart: true, pid: 7, status: 'running', restarts: 2, startedAt: 0, exitCode: null };
  const out = formatManagedTable([p], 65_000).split('\n');
  expect(out[0]).toBe('NAME  SOURCE    STATUS   PID  RESTARTS  UPTIME  COMMAND');
  expect(out[1]).toBe('api   metwatch  running    7         2  1m 5s   bun run a.ts');
});

// ── MCP tools ─────────────────────────────────────────────────────────────────

const managed: ManagedProcess = {
  name: 'api', command: 'bun', args: ['run', 'api.ts'], autoRestart: true,
  pid: 10, status: 'running', restarts: 0, startedAt: Date.now() - 5_000, exitCode: null,
};

function fakeDeps(overrides: Partial<McpDeps> = {}, initiallyRunning = true): McpDeps & { sent: IpcRequest[] } {
  const sent: IpcRequest[] = [];
  let running = initiallyRunning;
  const noInstance = Object.assign(new Error('none'), { code: 'none' });
  return {
    sent,
    request: async (req): Promise<IpcResponse[]> => {
      sent.push(req);
      if (!running) throw noInstance;
      switch (req.type) {
        case 'list': return [{ type: 'list', processes: [managed] }];
        case 'start': return [{ type: 'ok', message: 'started', process: { ...managed, ...req.def } }];
        case 'logs': return [
          { type: 'log', line: { id: 'api', stream: 'stdout', line: 'x'.repeat(1_500), timestamp: 0 } },
          { type: 'end' },
        ];
        default: return [{ type: 'error', message: 'unexpected' }];
      }
    },
    isNoInstance: (e) => e === noInstance,
    instanceInfo: async () => (running ? { mode: 'daemon', pid: 1, version: 't', protocol: 2, cwd: '/w', startedAt: 0 } : null),
    ensureInstance: async () => {
      const spawned = !running;
      running = true;
      return { info: { mode: 'daemon', pid: 1, version: 't', protocol: 2, cwd: '/w', startedAt: 0 }, spawned };
    },
    snapshot: async () => { throw new Error('unused'); },
    processes: async () => [proc(1, 'node', 5, 100), proc(2, 'chrome', 50, 900), proc(3, 'node', 1, 50)],
    wait: async () => { throw new Error('unused'); },
    configDefs: () => [{ name: 'api', command: 'bun', args: ['run', 'api.ts'], autoRestart: true }],
    allowExec: false,
    cwd: '/w',
    ...overrides,
  };
}

describe('MCP tools', () => {
  test('list_processes filters, sorts and limits', async () => {
    const r = await listProcesses(fakeDeps(), { filter: 'node', sort: 'memory', limit: 1 });
    expect(r).toEqual({ ok: true, data: { total: 3, matched: 2, processes: [{ pid: 1, name: 'node', cpu: 5, memoryBytes: 100, memoryPercent: 0, threads: 1 }] } });
  });

  test('list_managed falls back to configured processes when nothing runs', async () => {
    const r = await listManaged(fakeDeps({}, false));
    expect(r.ok && (r.data as { instance: unknown; configured: unknown[] })).toMatchObject({ instance: null, configured: [{ name: 'api' }] });
  });

  test('get_logs caps line length and validates since', async () => {
    const r = await getLogs(fakeDeps(), { name: 'api', lines: 9_999 });
    expect(r.ok).toBe(true);
    const data = (r as { data: { lines: Array<{ text: string }> } }).data;
    expect(data.lines[0]!.text.endsWith('[truncated]')).toBe(true);
    expect(data.lines[0]!.text.length).toBeLessThan(1_100);
    expect(await getLogs(fakeDeps(), { name: 'api', since: 'yesterday' })).toMatchObject({ ok: false });
  });

  test('start_process: configured names are allowed, arbitrary commands need --allow-exec', async () => {
    const deps = fakeDeps({}, false);
    expect(await startProcess(deps, { name: 'api' })).toMatchObject({ ok: true, data: { started: true, daemonStarted: true } });
    expect(deps.sent.at(-1)).toMatchObject({ type: 'start', def: { name: 'api', command: 'bun' } });

    expect(await startProcess(fakeDeps(), { name: 'x', command: 'rm', args: ['-rf', '/'] })).toMatchObject({ ok: false });
    expect(await startProcess(fakeDeps(), { name: 'unknown' })).toMatchObject({ ok: false });

    const exec = fakeDeps({ allowExec: true });
    expect(await startProcess(exec, { name: 'web', command: 'node', args: ['srv.js'] })).toMatchObject({ ok: true });
    expect(exec.sent.at(-1)).toMatchObject({ type: 'start', def: { name: 'web', command: 'node', args: ['srv.js'], cwd: '/w' } });
  });

  test('tools that need an instance explain how to get one', async () => {
    const r = await getLogs(fakeDeps({}, false), { name: 'api' });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('start_process');
    expect(await daemonStatus(fakeDeps({}, false))).toMatchObject({ ok: true, data: { running: false } });
  });
});
