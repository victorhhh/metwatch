import { afterEach, describe, expect, test } from 'bun:test';
import net from 'net';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { bus } from '../src/core/event-bus.ts';
import { createLauncher } from '../src/core/launcher.ts';
import { createRegistry } from '../src/core/registry.ts';
import { createRequestHandler } from '../src/core/request-handler.ts';
import type { IpcResponse } from '../src/core/ipc.ts';
import type { Snapshot } from '../src/core/snapshot.ts';
import { PM2_RPC_ARGS } from '../src/integrations/pm2/client.ts';
import { mapStatus, parseInstance, parseLogTail, toManagedProcesses } from '../src/integrations/pm2/model.ts';
import { createMessageParser, encodeMessage } from '../src/integrations/pm2/protocol.ts';
import { createPm2Source, type Pm2SourceHandle } from '../src/integrations/pm2/source.ts';

// ── Protocol ──────────────────────────────────────────────────────────────────

describe('AMP protocol', () => {
  test('round-trips strings, JSON and buffers across arbitrary chunk boundaries', () => {
    const msgs: unknown[][] = [];
    const parse = createMessageParser(args => msgs.push(args));
    const bytes = Buffer.concat([
      encodeMessage([{ type: 'call', method: 'getMonitorData', args: [{}] }, 'id:1']),
      encodeMessage(['log:out', { data: 'héllo\n', at: 5 }]),
      encodeMessage([Buffer.from([1, 2, 3])]),
    ]);
    for (let i = 0; i < bytes.length; i += 3) parse(bytes.subarray(i, i + 3));
    expect(msgs[0]).toEqual([{ type: 'call', method: 'getMonitorData', args: [{}] }, 'id:1']);
    expect(msgs[1]).toEqual(['log:out', { data: 'héllo\n', at: 5 }]);
    expect(Buffer.from(msgs[2]![0] as Buffer)).toEqual(Buffer.from([1, 2, 3]));
  });

  test('RPC calls always carry the argument count PM2 expects', () => {
    // Fewer arguments than the method signature crashes the PM2 daemon.
    expect(PM2_RPC_ARGS.getVersion()).toHaveLength(1);
    expect(PM2_RPC_ARGS.getMonitorData()).toHaveLength(1);
    expect(PM2_RPC_ARGS.restartProcessId(3)).toEqual([{ id: 3 }]);
    expect(PM2_RPC_ARGS.reloadProcessId(3)).toEqual([{ id: 3 }]);
    expect(PM2_RPC_ARGS.stopProcessId(3)).toEqual([3]);
  });
});

// ── Model ─────────────────────────────────────────────────────────────────────

function pm2Proc(o: { pmId: number; name: string; pid: number; status?: string; mode?: string; restarts?: number; exitCode?: number; secret?: string }) {
  return {
    pid: o.pid,
    name: o.name,
    pm_id: o.pmId,
    monit: { cpu: 1.5, memory: 50_000_000 },
    pm2_env: {
      name: o.name,
      status: o.status ?? 'online',
      exec_mode: o.mode ?? 'fork_mode',
      restart_time: o.restarts ?? 0,
      pm_uptime: 1_000 + o.pmId,
      exit_code: o.exitCode,
      autorestart: true,
      pm_exec_path: '/srv/app/server.js',
      exec_interpreter: 'node',
      args: ['--port', '3000'],
      pm_cwd: '/srv/app',
      pm_out_log_path: '/nonexistent/out.log',
      pm_err_log_path: '/nonexistent/err.log',
      DATABASE_URL: o.secret ?? 'postgres://user:hunter2@db/prod',
      env: { API_KEY: 'sk-live-secret', PATH: '/usr/bin' },
      axm_monitor: {
        'Used Heap Size': { value: '6.5', unit: 'MiB' },
        'Heap Size': { value: '10', unit: 'MiB' },
        'Event Loop Latency': { value: '4.2', unit: 'ms' },
      },
    },
  };
}

describe('PM2 model', () => {
  test('aggregates cluster instances into one app and never copies the environment', () => {
    const instances = [
      pm2Proc({ pmId: 1, name: 'web', pid: 101, mode: 'cluster_mode', restarts: 1 }),
      pm2Proc({ pmId: 2, name: 'web', pid: 102, mode: 'cluster_mode', restarts: 2 }),
      pm2Proc({ pmId: 3, name: 'jobs', pid: 0, status: 'errored', exitCode: 2 }),
    ].map(parseInstance);
    const apps = toManagedProcesses(instances.filter(i => i !== null));

    expect(apps.map(a => a.name)).toEqual(['pm2:jobs', 'pm2:web']);
    const web = apps[1]!;
    expect(web).toMatchObject({
      source: 'pm2', status: 'running', pid: 101, pids: [101, 102], pmIds: [1, 2],
      execMode: 'cluster', instances: 2, restarts: 3, command: 'node', args: ['/srv/app/server.js', '--port', '3000'],
    });
    expect(web.runtime).toMatchObject({ heapUsedBytes: 2 * Math.round(6.5 * 1024 * 1024), eventLoopLagMs: 4.2, memoryBytes: 100_000_000 });
    expect(apps[0]).toMatchObject({ status: 'crashed', pid: null, exitCode: 2 });
    // PM2's CPU is per core (1.5% × 2 instances); MetWatch reports a share of the machine.
    expect(web.runtime?.cpuPercent).toBe(3);
    expect(toManagedProcesses(instances.filter(i => i !== null), 4)[1]!.runtime?.cpuPercent).toBe(0.8);

    const serialized = JSON.stringify(apps);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('/usr/bin');
  });

  test('status mapping and malformed entries', () => {
    expect(mapStatus('online')).toBe('running');
    expect(mapStatus('launching')).toBe('restarting');
    expect(mapStatus('errored')).toBe('crashed');
    expect(mapStatus('stopped')).toBe('stopped');
    expect(parseInstance({ name: 'x' })).toBeNull();
    expect(parseInstance(null)).toBeNull();
  });

  test('log tails use --time prefixes when present, file mtime otherwise', () => {
    const lines = parseLogTail('partial line\n2026-01-02T03:04:05.000Z: started\nplain\n', 99, true);
    expect(lines).toEqual([
      { line: 'started', timestamp: Date.parse('2026-01-02T03:04:05.000Z') },
      { line: 'plain', timestamp: 99 },
    ]);
  });
});

// ── Fake PM2 daemon ───────────────────────────────────────────────────────────

interface FakePm2 {
  endpoints: { rpc: string; pub: string };
  calls: Array<{ method: string; args: unknown[] }>;
  publish: (topic: string, payload: unknown) => void;
  setProcesses: (list: unknown[]) => void;
  close: () => Promise<void>;
}

async function startFakePm2(initial: unknown[]): Promise<FakePm2> {
  const tag = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const endpoints = process.platform === 'win32'
    ? { rpc: `\\\\.\\pipe\\mw-fake-rpc-${tag}`, pub: `\\\\.\\pipe\\mw-fake-pub-${tag}` }
    : { rpc: join(tmpdir(), `mw-fake-rpc-${tag}.sock`), pub: join(tmpdir(), `mw-fake-pub-${tag}.sock`) };
  let processes = initial;
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const subscribers = new Set<net.Socket>();
  const arity: Record<string, number> = { getVersion: 1, getMonitorData: 1, restartProcessId: 1, reloadProcessId: 1, stopProcessId: 1 };

  const rpc = net.createServer((sock) => {
    sock.on('data', createMessageParser((args) => {
      const id = args.pop();
      const req = args[0] as { method: string; args: unknown[] };
      calls.push({ method: req.method, args: req.args });
      // Mirror PM2: a short argument list would crash the real daemon.
      if (req.args.length < (arity[req.method] ?? 0)) {
        sock.destroy();
        return;
      }
      const result = req.method === 'getVersion' ? ['6.0.0-fake'] : req.method === 'getMonitorData' ? [processes] : [{}];
      sock.write(encodeMessage([{ args: result }, id]));
    }));
  });
  const pub = net.createServer((sock) => {
    subscribers.add(sock);
    sock.on('close', () => subscribers.delete(sock));
  });
  await Promise.all([
    new Promise<void>(r => rpc.listen(endpoints.rpc, () => r())),
    new Promise<void>(r => pub.listen(endpoints.pub, () => r())),
  ]);

  return {
    endpoints,
    calls,
    publish: (topic, payload) => { for (const s of subscribers) s.write(encodeMessage([topic, payload])); },
    setProcesses: (list) => { processes = list; },
    close: async () => {
      for (const s of subscribers) s.destroy();
      await Promise.all([new Promise(r => rpc.close(r)), new Promise(r => pub.close(r))]);
    },
  };
}

describe('PM2 source against a fake daemon', () => {
  let fake: FakePm2 | null = null;
  let source: Pm2SourceHandle | null = null;
  const unsubs: Array<() => void> = [];
  afterEach(async () => {
    source?.stop();
    source = null;
    for (const u of unsubs.splice(0)) u();
    await fake?.close();
    fake = null;
  });

  test('lists apps, forwards logs and lifecycle events, and runs actions per instance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mw-pm2-'));
    const outLog = join(dir, 'web-out.log');
    writeFileSync(outLog, 'old line 1\nold line 2\n');
    const web = (pid: number, restarts: number) => ({
      ...pm2Proc({ pmId: 0, name: 'web', pid, mode: 'cluster_mode', restarts }),
    });
    const withLog = (p: ReturnType<typeof pm2Proc>) => ({ ...p, pm2_env: { ...p.pm2_env, pm_out_log_path: outLog } });

    fake = await startFakePm2([withLog(web(500, 0))]);
    const lines: string[] = [];
    const events: string[] = [];
    unsubs.push(
      bus.on('log:line', l => { if (l.id === 'pm2:web') lines.push(l.line); }),
      bus.on('managed:started', e => events.push(`started:${e.id}`)),
      bus.on('managed:crashed', e => events.push(`crashed:${e.id}:${e.exitCode}`)),
      bus.on('managed:restarted', e => events.push(`restarted:${e.id}`)),
    );

    source = createPm2Source({ pollMs: 60_000, retryMs: 60_000, emitHistoryLines: 10, endpoints: fake.endpoints });
    await source.start();

    expect(source.connected()).toBe(true);
    expect(source.version()).toBe('6.0.0-fake');
    expect(source.getAll().map(p => p.name)).toEqual(['pm2:web']);
    expect(lines).toEqual(['old line 1', 'old line 2']);
    expect(events).toContain('started:pm2:web');

    // Live log line
    fake.publish('log:out', { process: { name: 'web', pm_id: 0 }, data: 'live 1\nlive 2\n', at: 7 });
    await Bun.sleep(50);
    expect(lines.slice(-2)).toEqual(['live 1', 'live 2']);

    // Crash: non-zero exit, then back online with more restarts
    fake.setProcesses([withLog(web(0, 0))].map(p => ({ ...p, pm2_env: { ...p.pm2_env, status: 'errored' } })));
    fake.publish('process:event', { event: 'exit', process: { name: 'web', exit_code: 3 } });
    await Bun.sleep(80);
    fake.setProcesses([withLog(web(501, 1))]);
    fake.publish('process:event', { event: 'online', process: { name: 'web' } });
    await Bun.sleep(80);
    expect(events).toContain('crashed:pm2:web:3');
    expect(events).toContain('restarted:pm2:web');

    // Requested restart on Windows: two exits with code 1 ("stopping", then
    // "stopped") must not count as a crash.
    events.length = 0;
    fake.publish('process:event', { event: 'exit', process: { name: 'web', pm_id: 0, status: 'stopping', exit_code: 1 } });
    fake.publish('process:event', { event: 'exit', process: { name: 'web', pm_id: 0, status: 'stopped', exit_code: 1 } });
    await Bun.sleep(80);
    fake.setProcesses([withLog(web(502, 2))]);
    fake.publish('process:event', { event: 'online', process: { name: 'web', pm_id: 0 } });
    await Bun.sleep(80);
    expect(events.filter(e => e.startsWith('crashed'))).toEqual([]);
    expect(events).toContain('restarted:pm2:web');

    // A crash is a single "stopped" exit with no "stopping" before it.
    events.length = 0;
    fake.publish('process:event', { event: 'exit', process: { name: 'web', pm_id: 0, status: 'stopped', exit_code: 1 } });
    await Bun.sleep(80);
    expect(events).toContain('crashed:pm2:web:1');

    // Actions go through RPC with correct arity (the fake drops short calls)
    expect(await source.reload('pm2:web')).toContain('one instance at a time');
    expect(await source.stopApp('pm2:web')).toContain('Stopping');
    const actions = fake.calls.filter(c => c.method !== 'getMonitorData' && c.method !== 'getVersion');
    expect(actions).toEqual([
      { method: 'reloadProcessId', args: [{ id: 0 }] },
      { method: 'stopProcessId', args: [0] },
    ]);
    await expect(source.restart('pm2:nope')).rejects.toThrow('No PM2 app');
  });

  test('without a daemon it stays disconnected and reports clearly', async () => {
    source = createPm2Source({ pollMs: 60_000, retryMs: 60_000, endpoints: { rpc: '\\\\.\\pipe\\mw-missing-rpc', pub: '\\\\.\\pipe\\mw-missing-pub' } });
    await source.start();
    expect(source.connected()).toBe(false);
    expect(source.getAll()).toEqual([]);
  });

  test('request handler routes pm2: names and "pm2:all" without a MetWatch instance', async () => {
    fake = await startFakePm2([
      pm2Proc({ pmId: 0, name: 'web', pid: 700 }),
      pm2Proc({ pmId: 1, name: 'jobs', pid: 701 }),
    ]);
    source = createPm2Source({ pollMs: 60_000, retryMs: 60_000, endpoints: fake.endpoints });
    await source.start();
    const registry = createRegistry(createLauncher([]), [source]);
    const handle = createRequestHandler({
      registry, logManager: null, monitor: null, info: null,
      snapshot: async () => ({}) as Snapshot,
    });
    const ask = async (req: Parameters<typeof handle>[0]): Promise<IpcResponse[]> => {
      const out: IpcResponse[] = [];
      await handle(req, { send: m => out.push(m), end: () => undefined, stream: () => undefined });
      return out;
    };

    const list = await ask({ type: 'list' });
    expect(list[0]?.type === 'list' && list[0].processes.map(p => p.name)).toEqual(['pm2:jobs', 'pm2:web']);

    const restartAll = await ask({ type: 'restart', name: 'pm2:all' });
    expect(restartAll[0]?.type).toBe('ok');
    expect(fake.calls.filter(c => c.method === 'restartProcessId').map(c => c.args)).toEqual([[{ id: 1 }], [{ id: 0 }]]);

    // Plain names and instance-only requests need a MetWatch instance
    expect((await ask({ type: 'stop', name: 'api' }))[0]).toMatchObject({ type: 'error' });
    expect((await ask({ type: 'info' }))[0]).toMatchObject({ type: 'error' });
    expect((await ask({ type: 'events', limit: 5 }))[0]).toMatchObject({ type: 'error' });
    // "all" never touches PM2 apps
    expect((await ask({ type: 'stop', name: 'all' }))[0]).toMatchObject({ type: 'error' });
    expect(fake.calls.some(c => c.method === 'stopProcessId')).toBe(false);
  });

  test('registry never lets MetWatch create or stop-all PM2 apps', async () => {
    fake = await startFakePm2([pm2Proc({ pmId: 0, name: 'web', pid: 800 })]);
    source = createPm2Source({ pollMs: 60_000, retryMs: 60_000, endpoints: fake.endpoints });
    await source.start();
    const registry = createRegistry(createLauncher([]), [source]);
    expect(registry.start({ name: 'pm2:evil', command: 'node', args: [], autoRestart: true })).toMatchObject({ ok: false });
    registry.stopAll();
    await Bun.sleep(50);
    expect(fake.calls.some(c => c.method === 'stopProcessId')).toBe(false);
  });
});
