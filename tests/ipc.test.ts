import { afterEach, describe, expect, test } from 'bun:test';
import net from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { bus } from '../src/core/event-bus.ts';
import { getIpcEndpoint, parseRequest, type IpcResponse } from '../src/core/ipc.ts';
import { startIpcServer, type IpcServerHandle } from '../src/core/ipc-server.ts';
import { isNoInstanceError, sendIpcRequest } from '../src/cli/ipc-client.ts';
import { createLineSplitter } from '../src/utils/line-splitter.ts';
import type { LauncherHandle } from '../src/core/launcher.ts';
import type { LogManagerHandle, LogLine } from '../src/core/log-manager.ts';
import type { ManagedProcess } from '../src/types/managed-process.types.ts';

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

test('parseRequest validates shape', () => {
  expect(parseRequest('{"type":"list"}')).toEqual({ type: 'list' });
  expect(parseRequest('{"type":"logs","name":"api","lines":10,"follow":true}'))
    .toEqual({ type: 'logs', name: 'api', lines: 10, follow: true });
  expect(parseRequest('{"type":"logs","name":"api","lines":0}')).toBeNull();
  expect(parseRequest('{"type":"stop"}')).toBeNull();
  expect(parseRequest('{"type":"exec"}')).toBeNull();
  expect(parseRequest('not json')).toBeNull();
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
  const stopped: string[] = [];
  const launcher = {
    getAll: () => [proc],
    get:    (id: string) => (id === 'api' ? proc : undefined),
    stop:   (id: string) => { stopped.push(id); },
  } as unknown as LauncherHandle;
  const lines: LogLine[] = [1, 2, 3].map(n => ({ id: 'api', stream: 'stdout', line: `line ${n}`, timestamp: n }));
  const logManager = { getLines: () => lines } as unknown as LogManagerHandle;

  async function request(req: Parameters<typeof sendIpcRequest>[0]): Promise<IpcResponse[]> {
    const got: IpcResponse[] = [];
    await sendIpcRequest(req, m => got.push(m), endpoint);
    return got;
  }

  test('client reports a no-instance error when nothing listens', async () => {
    let caught: unknown;
    try {
      await sendIpcRequest({ type: 'list' }, () => undefined, endpoint);
    } catch (err) {
      caught = err;
    }
    expect(isNoInstanceError(caught)).toBe(true);
  });

  test('list, logs and stop', async () => {
    server = await startIpcServer({ launcher, logManager, endpoint });
    expect(server).not.toBeNull();

    expect(await request({ type: 'list' })).toEqual([{ type: 'list', processes: [proc] }]);

    const logs = await request({ type: 'logs', name: 'api', lines: 2, follow: false });
    expect(logs.map(m => (m.type === 'log' ? m.line.line : m.type))).toEqual(['line 2', 'line 3', 'end']);
    expect((await request({ type: 'logs', name: 'nope', lines: 5, follow: false }))[0]?.type).toBe('error');

    expect(await request({ type: 'stop', name: 'api' })).toEqual([{ type: 'ok', message: 'Stopping "api".' }]);
    expect(stopped).toEqual(['api']);
    expect((await request({ type: 'stop', name: 'nope' }))[0]?.type).toBe('error');
  });

  test('a second server on the same endpoint stays disabled', async () => {
    server = await startIpcServer({ launcher, logManager, endpoint });
    expect(await startIpcServer({ launcher, logManager, endpoint })).toBeNull();
  });

  test('follow streams new lines and unsubscribes when the client disconnects', async () => {
    server = await startIpcServer({ launcher, logManager, endpoint });
    const before = bus.listenerCount('log:line');

    const got: string[] = [];
    const sock = net.connect(endpoint);
    sock.setEncoding('utf8');
    const splitter = createLineSplitter(l => got.push(l));
    sock.on('data', (c: string) => splitter.push(c));
    await new Promise(r => sock.once('connect', r));
    sock.write(JSON.stringify({ type: 'logs', name: 'api', lines: 1, follow: true }) + '\n');
    await Bun.sleep(50);

    bus.emit('log:line', { id: 'other', stream: 'stdout', line: 'ignored', timestamp: 9 });
    bus.emit('log:line', { id: 'api', stream: 'stderr', line: 'live', timestamp: 10 });
    await Bun.sleep(50);
    expect(bus.listenerCount('log:line')).toBe(before + 1);

    sock.destroy();
    await Bun.sleep(50);
    expect(got.map(l => (JSON.parse(l) as { line: LogLine }).line.line)).toEqual(['line 3', 'live']);
    expect(bus.listenerCount('log:line')).toBe(before);
  });
});
