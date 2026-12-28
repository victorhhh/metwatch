// Docker integration: the hand-written HTTP client, the engine → MetWatch
// model, and the source (driven by a fake client, so no engine is needed).

import { describe, expect, test } from 'bun:test';
import { decodeChunked, demuxLogs, parseHead } from '../src/integrations/docker/http.ts';
import { dockerSocketPath } from '../src/integrations/docker/client.ts';
import {
  containerName, mapState, parseContainer, parseCounters, parseDetails, parseLogText,
  toManagedProcess, usageBetween,
} from '../src/integrations/docker/model.ts';
import { createDockerSource } from '../src/integrations/docker/source.ts';
import type { DockerClient } from '../src/integrations/docker/client.ts';
import { createRegistry } from '../src/core/registry.ts';
import { createLauncher } from '../src/core/launcher.ts';
import { bus } from '../src/core/event-bus.ts';

// ── HTTP ─────────────────────────────────────────────────────────────────────

describe('minimal HTTP client', () => {
  test('parses a response head and keeps the body bytes', () => {
    const raw = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nbody');
    const head = parseHead(raw)!;
    expect(head.status).toBe(200);
    expect(head.headers['content-type']).toBe('application/json');
    expect(head.headers['transfer-encoding']).toBe('chunked');
    expect(head.rest.toString()).toBe('body');
  });

  test('returns null until the head is complete', () => {
    expect(parseHead(Buffer.from('HTTP/1.1 200 OK\r\nContent-'))).toBeNull();
  });

  test('decodes chunked bodies, including split and terminated ones', () => {
    const whole = decodeChunked(Buffer.from('5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n'));
    expect(whole.body.toString()).toBe('hello world');
    expect(whole.done).toBe(true);

    const partial = decodeChunked(Buffer.from('5\r\nhello\r\n6\r\n wor'));
    expect(partial.body.toString()).toBe('hello');
    expect(partial.done).toBe(false);
    expect(partial.rest.toString()).toBe('6\r\n wor');
  });

  test('demultiplexes the framed log stream and keeps a partial frame', () => {
    const frame = (type: number, text: string): Buffer => {
      const payload = Buffer.from(text);
      const header = Buffer.alloc(8);
      header[0] = type;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };
    const out = demuxLogs(Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n'), frame(1, 'cut').subarray(0, 9)]));
    expect(out.lines).toEqual([{ stream: 'stdout', text: 'out\n' }, { stream: 'stderr', text: 'err\n' }]);
    expect(out.rest.length).toBe(9);
  });

  test('a TTY container has no framing, so the text is passed through', () => {
    const out = demuxLogs(Buffer.from('plain terminal output\n'));
    expect(out.lines).toEqual([{ stream: 'stdout', text: 'plain terminal output\n' }]);
  });

  test('the socket path follows DOCKER_HOST, with a per-OS default', () => {
    const prev = process.env['DOCKER_HOST'];
    try {
      process.env['DOCKER_HOST'] = 'unix:///var/run/other.sock';
      expect(dockerSocketPath()).toBe('/var/run/other.sock');
      process.env['DOCKER_HOST'] = 'npipe:////./pipe/other_engine';
      expect(dockerSocketPath()).toBe('\\\\.\\pipe\\other_engine');
      delete process.env['DOCKER_HOST'];
      expect(dockerSocketPath()).toBe(process.platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock');
    } finally {
      if (prev === undefined) delete process.env['DOCKER_HOST'];
      else process.env['DOCKER_HOST'] = prev;
    }
  });
});

// ── Model ────────────────────────────────────────────────────────────────────

const CONTAINER = {
  Id: 'abc123def456',
  Names: ['/api'],
  Image: 'node:22-alpine',
  State: 'running',
  Status: 'Up 2 hours',
  Command: 'node server.js',
  Created: 1_700_000_000,
};

const INSPECT = {
  State: { Pid: 4321, Status: 'running', StartedAt: '2026-09-17T10:00:00.000Z', ExitCode: 0 },
  RestartCount: 2,
  HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
  Config: {
    Entrypoint: ['docker-entrypoint.sh'],
    Cmd: ['node', 'server.js'],
    // Environments hold secrets; the model must never copy them.
    Env: ['DATABASE_URL=postgres://user:hunter2@db/app', 'API_KEY=super-secret'],
    Labels: { 'com.example.token': 'secret-label' },
  },
};

describe('engine payloads → managed processes', () => {
  test('a container becomes docker:<name> without environment or labels', () => {
    const container = parseContainer(CONTAINER)!;
    const details = parseDetails(INSPECT)!;
    const p = toManagedProcess(container, details, null);

    expect(p.name).toBe('docker:api');
    expect(p.source).toBe('docker');
    expect(p.status).toBe('running');
    expect(p.pid).toBe(4321);
    expect(p.pids).toEqual([4321]);
    expect(p.restarts).toBe(2);
    expect(p.autoRestart).toBe(true);
    expect(p.image).toBe('node:22-alpine');
    expect(p.containerId).toBe('abc123def456');
    expect(p.command).toBe('docker-entrypoint.sh');
    expect(p.args).toEqual(['node', 'server.js']);
    expect(p.startedAt).toBe(Date.parse('2026-09-17T10:00:00.000Z'));

    const serialized = JSON.stringify(p);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('API_KEY');
    expect(serialized).not.toContain('secret-label');
  });

  test('names lose the leading slash and fall back to the id', () => {
    expect(containerName(['/db'], 'deadbeefcafe00')).toBe('db');
    expect(containerName([], 'deadbeefcafe00')).toBe('deadbeefcafe');
  });

  test('state maps to MetWatch status, with non-zero exits counted as crashes', () => {
    expect(mapState('running', null)).toBe('running');
    expect(mapState('restarting', null)).toBe('restarting');
    expect(mapState('exited', 0)).toBe('stopped');
    expect(mapState('exited', 137)).toBe('crashed');
    expect(mapState('dead', null)).toBe('crashed');
    expect(mapState('paused', null)).toBe('stopped');
    expect(mapState('created', null)).toBe('stopped');
  });

  test('inline scripts stay on one line', () => {
    const container = parseContainer({ ...CONTAINER, Command: 'sh' })!;
    const details = parseDetails({ ...INSPECT, Config: { Entrypoint: [], Cmd: ['sh', '-c', 'cat <<EOF\nline\nEOF'] } })!;
    const p = toManagedProcess(container, details, null);
    expect([p.command, ...p.args].join(' ')).toBe('sh -c cat <<EOF line EOF');
  });

  test('a stopped container reports its exit code and no pid', () => {
    const container = parseContainer({ ...CONTAINER, State: 'exited', Status: 'Exited (1) 3 minutes ago' })!;
    const details = parseDetails({ ...INSPECT, State: { ...INSPECT.State, Pid: 0, ExitCode: 1, Status: 'exited' } })!;
    const p = toManagedProcess(container, details, null);
    expect(p.status).toBe('crashed');
    expect(p.exitCode).toBe(1);
    expect(p.pid).toBeNull();
    expect(p.startedAt).toBeNull();
  });

  test('CPU comes from the delta between samples and memory excludes the cache', () => {
    const sample = (total: number, system: number) => ({
      cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system, online_cpus: 8 },
      precpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system },
      memory_stats: { usage: 200 * 1024 * 1024, limit: 2 * 1024 * 1024 * 1024, stats: { inactive_file: 50 * 1024 * 1024 } },
    });
    const first = parseCounters(sample(1_000, 100_000));
    const second = parseCounters(sample(3_000, 300_000));

    // A one-shot read repeats its own counters, so there is no delta yet.
    expect(usageBetween(null, first).cpuPercent).toBeNull();
    // 2_000 / 200_000 = 1% of the whole machine (not multiplied by core count).
    expect(usageBetween(first, second).cpuPercent).toBe(1);
    expect(usageBetween(first, second).memoryBytes).toBe(150 * 1024 * 1024);
    expect(usageBetween(first, second).memoryLimit).toBe(2 * 1024 * 1024 * 1024);
  });

  test('counters that went backwards (a restart) give no sample', () => {
    const counters = (total: number, system: number) => parseCounters({
      cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system },
      precpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system },
      memory_stats: { usage: 1024 },
    });
    expect(usageBetween(counters(5_000, 900_000), counters(10, 1_000)).cpuPercent).toBeNull();
  });

  test('log lines use the engine timestamp when asked for one', () => {
    const lines = parseLogText('2026-09-17T18:20:08.977Z hello\nno timestamp here\n', 1_700_000_000_000);
    expect(lines).toEqual([
      { line: 'hello', timestamp: Date.parse('2026-09-17T18:20:08.977Z') },
      { line: 'no timestamp here', timestamp: 1_700_000_000_000 },
    ]);
  });
});

// ── Source ───────────────────────────────────────────────────────────────────

interface FakeState {
  containers: Array<Record<string, unknown>>;
  inspects: Record<string, unknown>;
  actions: string[];
}

function fakeClient(state: FakeState): DockerClient {
  return {
    socketPath: 'fake',
    ping: async () => true,
    version: async () => '29.0.0',
    list: async () => state.containers,
    inspect: async (id) => state.inspects[id],
    stats: async () => ({}),
    logs: async (id) => [{ stream: 'stdout' as const, text: `2026-09-17T18:00:00.000Z log from ${id}\n` }],
    followLogs: () => ({ close: () => {} }),
    followStats: () => ({ close: () => {} }),
    stop: async (id) => { state.actions.push(`stop ${id}`); },
    restart: async (id) => { state.actions.push(`restart ${id}`); },
  };
}

function collectEvents(): { events: string[]; stop: () => void } {
  const events: string[] = [];
  const unsubs = [
    bus.on('managed:started', e => events.push(`started ${e.id}`)),
    bus.on('managed:stopped', e => events.push(`stopped ${e.id}`)),
    bus.on('managed:crashed', e => events.push(`crashed ${e.id} ${e.exitCode}`)),
    bus.on('managed:restarted', e => events.push(`restarted ${e.id}`)),
  ];
  return { events, stop: () => { for (const u of unsubs) u(); } };
}

describe('docker source', () => {
  test('lists containers, emits lifecycle events and forwards actions', async () => {
    const state: FakeState = {
      containers: [{ ...CONTAINER }],
      inspects: { abc123def456: INSPECT },
      actions: [],
    };
    const source = createDockerSource({ pollMs: 60_000, client: fakeClient(state), followLogs: false, stats: false });
    const { events, stop } = collectEvents();
    try {
      await source.start();
      expect(source.connected()).toBe(true);
      expect(source.version()).toBe('29.0.0');
      expect(source.getAll().map(p => p.name)).toEqual(['docker:api']);
      expect(events).toEqual(['started docker:api']);

      // The container exits with an error between polls.
      state.containers = [{ ...CONTAINER, State: 'exited', Status: 'Exited (1)' }];
      state.inspects['abc123def456'] = { ...INSPECT, State: { ...INSPECT.State, Pid: 0, ExitCode: 1, Status: 'exited' } };
      await source.refresh();
      expect(source.get('docker:api')?.status).toBe('crashed');
      expect(events).toEqual(['started docker:api', 'crashed docker:api 1']);

      // ...and comes back with a higher restart count.
      state.containers = [{ ...CONTAINER }];
      state.inspects['abc123def456'] = { ...INSPECT, RestartCount: 3 };
      await source.refresh();
      expect(events.at(-1)).toBe('restarted docker:api');

      expect(await source.restart('docker:api')).toContain('Restarting container "api"');
      expect(await source.stopApp('docker:api')).toContain('Stopping container "api"');
      expect(await source.reload('docker:api')).toContain('no zero-downtime reload');
      expect(state.actions).toEqual(['restart abc123def456', 'stop abc123def456', 'restart abc123def456']);
    } finally {
      stop();
      source.stop();
    }
  });

  test('a removed container is reported as stopped, not crashed', async () => {
    const state: FakeState = { containers: [{ ...CONTAINER }], inspects: { abc123def456: INSPECT }, actions: [] };
    const source = createDockerSource({ pollMs: 60_000, client: fakeClient(state), followLogs: false, stats: false });
    const { events, stop } = collectEvents();
    try {
      await source.start();
      state.containers = [];
      await source.refresh();
      expect(source.getAll()).toEqual([]);
      expect(events).toEqual(['started docker:api', 'stopped docker:api']);
    } finally {
      stop();
      source.stop();
    }
  });

  test('unknown names and a missing engine give clear errors', async () => {
    const state: FakeState = { containers: [], inspects: {}, actions: [] };
    const offline = createDockerSource({
      pollMs: 60_000, retryMs: 60_000, followLogs: false, stats: false,
      client: { ...fakeClient(state), ping: async () => false },
    });
    await offline.start();
    expect(offline.connected()).toBe(false);
    expect(offline.restart('docker:api')).rejects.toThrow('Docker is not running');
    offline.stop();

    const source = createDockerSource({ pollMs: 60_000, client: fakeClient(state), followLogs: false, stats: false });
    await source.start();
    expect(source.stopApp('docker:ghost')).rejects.toThrow('No container named "ghost"');
    source.stop();
  });

  test('history is tagged with the container name and sorted', async () => {
    const state: FakeState = { containers: [{ ...CONTAINER }], inspects: { abc123def456: INSPECT }, actions: [] };
    const source = createDockerSource({ pollMs: 60_000, client: fakeClient(state), followLogs: false, stats: false });
    await source.start();
    const lines = await source.history('docker:all', 10);
    expect(lines).toEqual([{
      id: 'docker:api',
      stream: 'stdout',
      line: 'log from abc123def456',
      timestamp: Date.parse('2026-09-17T18:00:00.000Z'),
    }]);
    source.stop();
  });

  test('the registry routes docker: names and never creates or stops containers', async () => {
    const state: FakeState = { containers: [{ ...CONTAINER }], inspects: { abc123def456: INSPECT }, actions: [] };
    const source = createDockerSource({ pollMs: 60_000, client: fakeClient(state), followLogs: false, stats: false });
    await source.start();
    const launcher = createLauncher([]);
    const registry = createRegistry(launcher, [null, source]);
    try {
      expect(registry.getAll().map(p => p.name)).toEqual(['docker:api']);
      expect(registry.get('docker:api')?.source).toBe('docker');
      expect(registry.sourceFor('docker:api')?.label).toBe('Docker');
      expect(registry.sourceFor('pm2:web')).toBeNull();

      const created = registry.start({ name: 'docker:new', command: 'bun', args: [], autoRestart: false });
      expect(created.ok).toBe(false);
      expect(created.ok === false && created.error).toContain('reserved for containers');

      // Quitting MetWatch stops MetWatch's own processes only.
      registry.stopAll();
      expect(state.actions).toEqual([]);
      expect(await registry.act('restart', 'docker:api')).toContain('Restarting container');
    } finally {
      source.stop();
    }
  });
});
