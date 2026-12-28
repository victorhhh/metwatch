import { afterEach, describe, expect, test } from 'bun:test';
import net from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { bus } from '../src/core/event-bus.ts';
import { compileGrep, getIpcEndpoint, parseRequest, type InstanceInfo, type IpcResponse } from '../src/core/ipc.ts';
import { selectLogLines, startIpcServer, type IpcServerHandle } from '../src/core/ipc-server.ts';
import { getInstanceInfo, isNoInstanceError, openIpcStream, requestAll, requestOne, sendIpcRequest } from '../src/core/ipc-client.ts';
import { createLineSplitter } from '../src/utils/line-splitter.ts';
import type { LauncherHandle } from '../src/core/launcher.ts';
import { createRegistry } from '../src/core/registry.ts';
import type { LogManagerHandle, LogLine } from '../src/core/log-manager.ts';
import type { Snapshot } from '../src/core/snapshot.ts';
import type { ManagedProcess, ManagedProcessDef } from '../src/types/managed-process.types.ts';

test('line splitter holds partial lines across chunks', () => {
  const out: string[] = [];
  const s = createLineSplitter(l => out.push(l));
  s.push('hel');
  s.push('lo\r\nwor');
  s.push('ld\n\n  \nlast');
  expect(out).toEqual(['hello', 'world']);
  s.flush();
  expect(out).toEqual(['hello', 'world', 'last']);
});

describe('parseRequest', () => {
  test('simple requests', () => {
    for (const type of ['info', 'list', 'subscribe', 'shutdown'] as const) {
      expect(parseRequest(JSON.stringify({ type }))).toEqual({ type });
    }
    expect(parseRequest('{"type":"restart","name":"api"}')).toEqual({ type: 'restart', name: 'api' });
  });

  test('logs with filters', () => {
    expect(parseRequest('{"type":"logs","name":"api","lines":10,"follow":true,"since":123,"grep":"err"}'))
      .toEqual({ type: 'logs', name: 'api', lines: 10, follow: true, since: 123, grep: 'err' });
    expect(parseRequest('{"type":"logs","name":"api","lines":0}')).toBeNull();
    expect(parseRequest(JSON.stringify({ type: 'logs', name: 'api', lines: 1, grep: 'x'.repeat(201) }))).toBeNull();
  });

  test('start validates the definition', () => {
    expect(parseRequest(JSON.stringify({ type: 'start', def: { name: 'api', command: 'bun', args: ['run', 'a.ts'] } })))
      .toEqual({ type: 'start', def: { name: 'api', command: 'bun', args: ['run', 'a.ts'], autoRestart: true } });
    expect(parseRequest(JSON.stringify({ type: 'start', def: { name: 'api' } }))).toBeNull();
    expect(parseRequest(JSON.stringify({ type: 'start', def: { name: 'api', command: 'x', args: [1] } }))).toBeNull();
  });

  test('rejects unknown and malformed input', () => {
    expect(parseRequest('{"type":"snapshot","top":0}')).toBeNull();
    expect(parseRequest('{"type":"snapshot","top":500}')).toBeNull();
    expect(parseRequest('{"type":"stop"}')).toBeNull();
    expect(parseRequest('{"type":"exec"}')).toBeNull();
    expect(parseRequest('not json')).toBeNull();
  });
});

test('compileGrep is case-insensitive and rejects invalid patterns', () => {
  expect(compileGrep('ERROR')!.test('an error')).toBe(true);
  expect(compileGrep('')).toBeNull();
  expect(() => compileGrep('(')).toThrow();
});

test('selectLogLines filters by time and pattern, keeping the newest lines', () => {
  const lines: LogLine[] = [1, 2, 3, 4, 5].map(n => ({ id: 'a', stream: 'stdout', line: n % 2 ? `error ${n}` : `ok ${n}`, timestamp: n }));
  expect(selectLogLines(lines, { lines: 2, grep: null }).map(l => l.timestamp)).toEqual([4, 5]);
  expect(selectLogLines(lines, { lines: 10, since: 3, grep: null }).map(l => l.timestamp)).toEqual([3, 4, 5]);
  expect(selectLogLines(lines, { lines: 10, grep: /error/ }).map(l => l.timestamp)).toEqual([1, 3, 5]);
});

test('endpoint is a named pipe on Windows and a socket file elsewhere', () => {
  expect(getIpcEndpoint('win32')).toStartWith('\\\\.\\pipe\\metwatch-');
  expect(getIpcEndpoint('linux')).toEndWith('.sock');
});

describe('server ↔ client', () => {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\metwatch-test-${process.pid}`
    : join(tmpdir(), `metwatch-test-${process.pid}.sock`);

  let server: IpcServerHandle | null = null;
  afterEach(() => { server?.close(); server = null; });

  const proc: ManagedProcess = {
    name: 'api', command: 'bun', args: ['run', 'api.ts'], autoRestart: true,
    pid: 123, status: 'running', restarts: 0, startedAt: 1_000, exitCode: null,
  };
  const calls: string[] = [];
  const launcher = {
    getAll:  () => [proc],
    get:     (id: string) => (id === 'api' ? proc : undefined),
    stop:    (id: string) => { calls.push(`stop:${id}`); },
    restart: (id: string) => { calls.push(`restart:${id}`); },
    start:   (def: ManagedProcessDef) => def.name === 'api'
      ? { ok: false as const, error: '"api" is already running' }
      : { ok: true as const, process: { ...proc, ...def, pid: 999 } },
  } as unknown as LauncherHandle;
  const lines: LogLine[] = [1, 2, 3].map(n => ({ id: 'api', stream: 'stdout', line: `line ${n}`, timestamp: n }));
  const logManager = { getLines: (id: string) => (id === 'api' ? lines : []), getAllLines: () => lines } as unknown as LogManagerHandle;
  const info: InstanceInfo = { mode: 'daemon', pid: 42, version: 'test', protocol: 2, cwd: '/tmp', startedAt: 0 };
  let shutdowns = 0;

  const registry = createRegistry(launcher, []);
  const start = (withShutdown = true): Promise<IpcServerHandle | null> => startIpcServer({
    registry, logManager, monitor: null, endpoint,
    info: () => info,
    snapshot: async (top) => ({ processes: { count: top } }) as unknown as Snapshot,
    ...(withShutdown ? { onShutdown: () => { shutdowns++; } } : {}),
  });

  const request = (req: Parameters<typeof sendIpcRequest>[0]): Promise<IpcResponse[]> => requestAll(req, endpoint);

  test('client reports a no-instance error when nothing listens', async () => {
    let caught: unknown;
    try {
      await sendIpcRequest({ type: 'list' }, () => undefined, endpoint);
    } catch (err) {
      caught = err;
    }
    expect(isNoInstanceError(caught)).toBe(true);
    expect(await getInstanceInfo(endpoint)).toBeNull();
  });

  test('info, list, snapshot', async () => {
    server = await start();
    expect(await getInstanceInfo(endpoint)).toEqual(info);
    expect(await request({ type: 'list' })).toEqual([{ type: 'list', processes: [proc] }]);
    const snap = await requestOne({ type: 'snapshot', top: 7 }, endpoint);
    expect(snap.type === 'snapshot' && snap.snapshot.processes.count).toBe(7);
  });

  test('logs with limits, time and pattern filters', async () => {
    server = await start();
    const logs = await request({ type: 'logs', name: 'api', lines: 2, follow: false });
    expect(logs.map(m => (m.type === 'log' ? m.line.line : m.type))).toEqual(['line 2', 'line 3', 'end']);
    const filtered = await request({ type: 'logs', name: 'all', lines: 10, follow: false, since: 2, grep: 'LINE [13]' });
    expect(filtered.map(m => (m.type === 'log' ? m.line.line : m.type))).toEqual(['line 3', 'end']);
    const windowed = await request({ type: 'logs', name: 'api', lines: 10, follow: false, since: 1, until: 2 });
    expect(windowed.map(m => (m.type === 'log' ? m.line.line : m.type))).toEqual(['line 1', 'line 2', 'end']);
    expect((await request({ type: 'logs', name: 'api', lines: 5, follow: false, grep: '(' }))[0]?.type).toBe('error');
    expect((await request({ type: 'logs', name: 'nope', lines: 5, follow: false }))[0]?.type).toBe('error');
  });

  test('start, stop, restart', async () => {
    server = await start();
    const started = await request({ type: 'start', def: { name: 'web', command: 'node', args: [], autoRestart: true } });
    expect(started[0]).toMatchObject({ type: 'ok', process: { name: 'web', pid: 999 } });
    expect((await request({ type: 'start', def: { name: 'api', command: 'bun', args: [], autoRestart: true } }))[0])
      .toEqual({ type: 'error', message: '"api" is already running' });

    calls.length = 0;
    expect((await request({ type: 'stop', name: 'api' }))[0]?.type).toBe('ok');
    expect((await request({ type: 'restart', name: 'all' }))[0]?.type).toBe('ok');
    expect((await request({ type: 'restart', name: 'nope' }))[0]?.type).toBe('error');
    expect(calls).toEqual(['stop:api', 'restart:api']);
  });

  test('shutdown is refused unless the host allows it', async () => {
    server = await start(false);
    expect((await request({ type: 'shutdown' }))[0]?.type).toBe('error');
    server?.close();
    server = await start(true);
    expect((await request({ type: 'shutdown' }))[0]?.type).toBe('ok');
    await Bun.sleep(80);
    expect(shutdowns).toBe(1);
  });

  test('a second server on the same endpoint stays disabled', async () => {
    server = await start();
    expect(await start()).toBeNull();
  });

  test('follow streams new lines and unsubscribes when the client disconnects', async () => {
    server = await start();
    const before = bus.listenerCount('log:line');

    const got: string[] = [];
    const { connected, stream } = openIpcStream({ type: 'logs', name: 'api', lines: 1, follow: true, grep: 'live|line' }, (m) => {
      if (m.type === 'log') got.push(m.line.line);
    }, endpoint);
    await connected;
    await Bun.sleep(50);

    bus.emit('log:line', { id: 'other', stream: 'stdout', line: 'live elsewhere', timestamp: 9 });
    bus.emit('log:line', { id: 'api', stream: 'stderr', line: 'nope', timestamp: 10 });
    bus.emit('log:line', { id: 'api', stream: 'stderr', line: 'live', timestamp: 11 });
    await Bun.sleep(50);
    expect(bus.listenerCount('log:line')).toBe(before + 1);

    stream.close();
    await Bun.sleep(50);
    expect(got).toEqual(['line 3', 'live']);
    expect(bus.listenerCount('log:line')).toBe(before);
  });

  test('subscribe forwards lifecycle and log events', async () => {
    server = await start();
    const events: string[] = [];
    const sock = net.connect(endpoint);
    sock.setEncoding('utf8');
    const splitter = createLineSplitter((l) => {
      const msg = JSON.parse(l) as IpcResponse;
      if (msg.type === 'event') events.push(msg.event.name);
    });
    sock.on('data', (c: string) => splitter.push(c));
    await new Promise(r => sock.once('connect', r));
    sock.write(JSON.stringify({ type: 'subscribe' }) + '\n');
    await Bun.sleep(50);

    bus.emit('managed:crashed', { id: 'api', exitCode: 1, restarts: 1 });
    bus.emit('log:line', { id: 'api', stream: 'stdout', line: 'x', timestamp: 1 });
    bus.emit('processes:updated', []); // not forwarded
    await Bun.sleep(50);
    sock.destroy();
    await Bun.sleep(30);
    expect(events).toEqual(['managed:crashed', 'log:line']);
  });
});
