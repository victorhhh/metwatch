// Startup entries, saved processes, daemon flags, config `web`, and the host
// requests behind the web dashboard's alert settings and "start" buttons.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { startupPlan, type StartupInput } from '../src/core/startup.ts';
import { daemonArgs, parseDaemonArgs } from '../src/core/daemon.ts';
import { forgetSavedProcess, loadSavedProcesses, mergeDefs, saveProcesses } from '../src/core/saved.ts';
import { resolveConfig, saveAlertsToConfig } from '../src/core/config.ts';
import { parseRequest, type IpcRequest, type IpcResponse } from '../src/core/ipc.ts';
import { createRequestHandler } from '../src/core/request-handler.ts';
import { createRegistry } from '../src/core/registry.ts';
import { createMonitor } from '../src/core/monitor.ts';
import { dataDir } from '../src/utils/paths.ts';
import type { LauncherHandle } from '../src/core/launcher.ts';
import type { Snapshot } from '../src/core/snapshot.ts';
import type { ManagedProcess, ManagedProcessDef } from '../src/types/managed-process.types.ts';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'mw-ops-'));

describe('startup entries', () => {
  const base: StartupInput = {
    platform: 'linux', home: '/home/ana', exec: '/home/ana/.bun/bin/bun', execArgs: ['/opt/mw/bin/mw.ts'],
    cwd: '/srv/my app', path: '/usr/bin:/bin', web: true, logFile: '/home/ana/.local/state/metwatch/launchd.log',
  };

  test('linux: systemd user unit running the daemon in the foreground with resurrect', () => {
    const plan = startupPlan(base);
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.file).toBe(join('/home/ana', '.config', 'systemd', 'user', 'metwatch.service'));
    expect(plan.content).toContain('ExecStart="/home/ana/.bun/bin/bun" "/opt/mw/bin/mw.ts" "__daemon" "--cwd" "/srv/my app" "--web" "--resurrect"');
    expect(plan.content).toContain('WorkingDirectory=/srv/my app\n');
    const pct = startupPlan({ ...base, cwd: '/srv/100%' });
    if ('error' in pct) throw new Error(pct.error);
    expect(pct.content).toContain('WorkingDirectory=/srv/100%%\n');
    expect(plan.content).toContain('Restart=on-failure');
    expect(plan.enable).toContainEqual(['systemctl', '--user', 'enable', '--now', 'metwatch.service']);
    expect(plan.notes.join(' ')).toContain('enable-linger');
  });

  test('windows: Startup folder launcher using daemon start', () => {
    const plan = startupPlan({ ...base, platform: 'win32', home: 'C:\\Users\\Ana', appData: 'C:\\Users\\Ana\\AppData\\Roaming', exec: 'C:\\bun\\bun.exe', execArgs: ['C:\\mw\\bin\\mw.ts'], cwd: 'C:\\apps\\shop', web: false });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.file).toEndWith(join('Start Menu', 'Programs', 'Startup', 'MetWatch.cmd'));
    expect(plan.content).toContain('start "" /min "C:\\bun\\bun.exe" "C:\\mw\\bin\\mw.ts" "daemon" "start" "--resurrect" "--cwd" "C:\\apps\\shop"');
    expect(plan.content).not.toContain('--web');
    expect(plan.content).toContain('\r\n');
  });

  test('macOS: LaunchAgent with escaped arguments', () => {
    const plan = startupPlan({ ...base, platform: 'darwin', home: '/Users/ana', cwd: '/Users/ana/R&D' });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.file).toBe(join('/Users/ana', 'Library', 'LaunchAgents', 'dev.metwatch.daemon.plist'));
    expect(plan.content).toContain('<string>/Users/ana/R&amp;D</string>');
    expect(plan.content).toContain('<key>RunAtLoad</key><true/>');
    expect(plan.enable[0]).toEqual(['launchctl', 'load', '-w', plan.file]);
  });


  test('a compiled binary launches itself, with no script argument', () => {
    const plan = startupPlan({ ...base, exec: '/usr/local/bin/mw', execArgs: [] });
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.content).toContain('ExecStart="/usr/local/bin/mw" "__daemon" "--cwd" "/srv/my app" "--web" "--resurrect"');
  });

  test('unsupported platforms explain the alternative', () => {
    expect(startupPlan({ ...base, platform: 'aix' })).toHaveProperty('error');
  });
});

describe('daemon flags', () => {
  test('round-trip through __daemon arguments', () => {
    const args = daemonArgs('/w', { web: true, webPort: 8080, resurrect: true });
    expect(args).toEqual(['__daemon', '--cwd', '/w', '--web', '--web-port', '8080', '--resurrect']);
    expect(parseDaemonArgs(args.slice(1))).toEqual({ cwd: '/w', web: true, webPort: 8080, resurrect: true });
    expect(parseDaemonArgs(['--cwd', '/x'])).toEqual({ cwd: '/x' });
    expect(parseDaemonArgs(['--cwd', '/x', '--web-port', 'abc'])).toEqual({ cwd: '/x' });
  });
});

describe('saved processes', () => {
  const running = (name: string, extra: Partial<ManagedProcess> = {}): ManagedProcess => ({
    name, command: 'node', args: ['app.js'], autoRestart: true, pid: 1, status: 'running', restarts: 3, startedAt: 1, exitCode: null, ...extra,
  });

  test('save skips PM2 apps and runtime state; load validates', () => {
    const path = join(tmp(), 'processes.json');
    const defs = saveProcesses([
      running('api', { cwd: '/srv/api', env: { PORT: '3000' }, inspect: true }),
      running('pm2:web', { source: 'pm2' }),
    ], path);
    expect(defs).toEqual([{ name: 'api', command: 'node', args: ['app.js'], autoRestart: true, cwd: '/srv/api', env: { PORT: '3000' }, inspect: true }]);
    const loaded = loadSavedProcesses(path);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.defs.map(d => d.name)).toEqual(['api']);
    expect(loaded.defs[0]!.env).toEqual({ PORT: '3000' });
    expect(readFileSync(path, 'utf-8')).not.toContain('restarts');

    writeFileSync(path, JSON.stringify({ version: 1, processes: [{ name: 'ok', command: 'x' }, { name: '' }] }));
    const partial = loadSavedProcesses(path);
    expect(partial.defs.map(d => d.name)).toEqual(['ok']);
    expect(partial.warnings).toHaveLength(1);
    expect(loadSavedProcesses(join(tmp(), 'missing.json'))).toEqual({ defs: [], warnings: [] });
  });

  test('saving keeps scheduled restarts; forgetting drops one entry only', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mw-forget-')), 'processes.json');
    const base = { args: [], autoRestart: true, pid: 1, status: 'running' as const, restarts: 0, startedAt: 1, exitCode: null };
    saveProcesses([
      { ...base, name: 'api', command: 'bun', cron: '0 4 * * *', watch: ['src'], watchIgnore: ['*.tmp'] },
      { ...base, name: 'worker', command: 'bun' },
    ], file);
    expect(loadSavedProcesses(file).defs[0]).toMatchObject({ cron: '0 4 * * *', watch: ['src'], watchIgnore: ['*.tmp'] });
    expect(forgetSavedProcess('nope', file)).toBe(false);
    expect(forgetSavedProcess('worker', file)).toBe(true);
    expect(loadSavedProcesses(file).defs.map(d => d.name)).toEqual(['api']);
    expect(forgetSavedProcess('api', join(tmpdir(), 'mw-no-such-file.json'))).toBe(false);
  });

  test('config definitions win over saved ones with the same name', () => {
    const cfg: ManagedProcessDef[] = [{ name: 'api', command: 'bun', args: [], autoRestart: true }];
    const saved: ManagedProcessDef[] = [{ name: 'api', command: 'node', args: [], autoRestart: true }, { name: 'jobs', command: 'node', args: [], autoRestart: true }];
    expect(mergeDefs(cfg, saved).map(d => `${d.name}:${d.command}`)).toEqual(['api:bun', 'jobs:node']);
  });

  test('data dir follows METWATCH_HOME and platform conventions', () => {
    expect(dataDir({ METWATCH_HOME: '/x' }, 'linux')).toBe('/x');
    expect(dataDir({ XDG_STATE_HOME: '/state' }, 'linux')).toBe(join('/state', 'metwatch'));
    expect(dataDir({ LOCALAPPDATA: 'C:\\L' }, 'win32')).toBe(join('C:\\L', 'metwatch'));
  });
});

describe('config: web section', () => {
  test('defaults, valid values and warnings', () => {
    const defaults = { enabled: false, port: 9615, allowExec: false, remote: false, listen: '0.0.0.0', https: true, tls: null, acme: null, trustProxy: false };
    expect(resolveConfig({}).config.web).toEqual(defaults);
    expect(resolveConfig({ web: { enabled: true, port: 8080 } }).config.web).toEqual({ ...defaults, enabled: true, port: 8080 });
    const bad = resolveConfig({ web: { enabled: 'yes', port: 70000, listen: 'myhost', tls: { cert: 1 } } });
    expect(bad.config.web).toEqual(defaults);
    expect(bad.warnings).toHaveLength(4);
    const remote = resolveConfig({ web: { remote: true, listen: '192.168.1.10', tls: { cert: 'c.pem', key: 'k.pem' }, trustProxy: true } });
    expect(remote.warnings).toEqual([]);
    expect(remote.config.web).toMatchObject({ remote: true, listen: '192.168.1.10', trustProxy: true });
    expect(remote.config.web.tls?.cert).toEndWith('c.pem');
  });

  test('saving alerts keeps other keys and refuses broken files', () => {
    const dir = tmp();
    const path = join(dir, 'metwatch.config.json');
    writeFileSync(path, JSON.stringify({ refreshInterval: 1000, alerts: { crash: false } }));
    const alerts = resolveConfig({ alerts: { memoryMB: 512, webhooks: [{ url: 'https://hooks.slack.com/x', format: 'slack' }] } }).config.alerts;
    saveAlertsToConfig(dir, alerts);
    const saved = JSON.parse(readFileSync(path, 'utf-8'));
    expect(saved.refreshInterval).toBe(1000);
    expect(saved.alerts.memoryMB).toBe(512);
    expect(resolveConfig(saved).config.alerts).toEqual(alerts);

    writeFileSync(path, '{ broken');
    expect(() => saveAlertsToConfig(dir, alerts)).toThrow('not valid JSON');

    const fresh = tmp();
    saveAlertsToConfig(fresh, alerts);
    expect(existsSync(join(fresh, 'metwatch.config.json'))).toBe(true);
  });
});

describe('host requests for the web dashboard', () => {
  test('new requests parse strictly', () => {
    expect(parseRequest('{"type":"alerts"}')).toEqual({ type: 'alerts' });
    expect(parseRequest('{"type":"setAlerts","alerts":{"crash":false}}')).toEqual({ type: 'setAlerts', alerts: { crash: false } });
    expect(parseRequest('{"type":"setAlerts","alerts":[]}')).toBeNull();
    expect(parseRequest('{"type":"startConfigured","name":"api"}')).toEqual({ type: 'startConfigured', name: 'api' });
    expect(parseRequest('{"type":"startConfigured"}')).toBeNull();
    expect(parseRequest('{"type":"webLink"}')).toEqual({ type: 'webLink' });
  });

  const dir = tmp();
  const procs = new Map<string, ManagedProcess>();
  const launcher = {
    getAll: () => [...procs.values()],
    get: (id: string) => procs.get(id),
    stop: () => undefined,
    remove: (id: string) => procs.delete(id),
    restart: (id: string) => { const p = procs.get(id); if (p) p.status = 'running'; },
    start: (def: ManagedProcessDef) => {
      if (procs.has(def.name)) return { ok: false as const, error: 'exists' };
      const p: ManagedProcess = { ...def, pid: 7, status: 'running', restarts: 0, startedAt: 1, exitCode: null };
      procs.set(def.name, p);
      return { ok: true as const, process: p };
    },
  } as unknown as LauncherHandle;
  const monitor = createMonitor({
    managed: { getAll: () => [] }, alerts: resolveConfig({}).config.alerts, hostname: 'box', sampleMs: 3_600_000,
    send: async () => undefined,
  });
  const forgotten: string[] = [];
  let link: { url: string; urls: string[]; remote: boolean; fingerprint: string | null } | null = null;
  const handle = createRequestHandler({
    registry: createRegistry(launcher, []),
    logManager: null,
    monitor,
    info: () => ({ mode: 'daemon', pid: 1, version: 't', protocol: 4, cwd: dir, startedAt: 0 }),
    snapshot: async () => ({}) as Snapshot,
    host: {
      configDir: dir,
      configured: () => [{ name: 'api', command: 'node', args: ['api.js'], autoRestart: true, env: { SECRET: 'x' } }],
      forget: (name) => { forgotten.push(name); return { inConfig: name === 'inconfig' }; },
      webLink: () => link,
    },
  });
  const ask = async (req: IpcRequest): Promise<IpcResponse> => {
    let out: IpcResponse | null = null;
    await handle(req, { send: (m) => { out = m; }, end: () => undefined, stream: () => undefined });
    return out!;
  };

  afterEach(() => { link = null; });

  test('alerts: read, reject invalid, save and apply', async () => {
    const read = await ask({ type: 'alerts' });
    expect(read.type === 'alerts' && read.configFile).toBe(join(dir, 'metwatch.config.json'));

    const bad = await ask({ type: 'setAlerts', alerts: { memoryMB: -1 } });
    expect(bad.type).toBe('error');
    expect(existsSync(join(dir, 'metwatch.config.json'))).toBe(false);

    const ok = await ask({ type: 'setAlerts', alerts: { memoryMB: 256, webhooks: [{ url: 'https://example.com/hook', format: 'json' }] } });
    expect(ok.type).toBe('ok');
    expect(monitor.alerts().memoryMB).toBe(256);
    expect(JSON.parse(readFileSync(join(dir, 'metwatch.config.json'), 'utf-8')).alerts.memoryMB).toBe(256);

    const tested = await ask({ type: 'testAlerts' });
    expect(tested).toEqual({ type: 'alertTest', results: [{ url: 'https://example.com/hook', ok: true }] });
  });

  test('configured processes hide env; start by name once', async () => {
    const list = await ask({ type: 'configured' });
    expect(list).toEqual({ type: 'configured', processes: [{ name: 'api', command: 'node', args: ['api.js'], status: null }] });

    expect((await ask({ type: 'startConfigured', name: 'nope' })).type).toBe('error');
    expect((await ask({ type: 'startConfigured', name: 'api' })).type).toBe('ok');
    expect((await ask({ type: 'startConfigured', name: 'api' })).type).toBe('error');

    procs.get('api')!.status = 'stopped';
    expect((await ask({ type: 'startConfigured', name: 'api' })).type).toBe('ok');
    expect(procs.get('api')!.status).toBe('running');
  });

  test('remove: takes it off the list and says when the config brings it back', async () => {
    procs.set('gone', { ...procs.get('api')!, name: 'gone' });
    procs.set('inconfig', { ...procs.get('api')!, name: 'inconfig' });
    expect(await ask({ type: 'remove', name: 'gone' })).toEqual({ type: 'ok', message: 'Removed "gone".' });
    expect(procs.has('gone')).toBe(false);
    const kept = await ask({ type: 'remove', name: 'inconfig' });
    expect(kept.type === 'ok' && kept.message).toContain('metwatch.config.json');
    expect(forgotten).toEqual(['gone', 'inconfig']);
    // One name at a time: there is no "all" for something that can't be undone.
    expect((await ask({ type: 'remove', name: 'all' })).type).toBe('error');
    expect((await ask({ type: 'remove', name: 'nope' })).type).toBe('error');
  });

  test('web link comes from the host', async () => {
    expect(await ask({ type: 'webLink' })).toEqual({ type: 'webLink', url: null });
    link = { url: 'http://127.0.0.1:9615/?token=abc', urls: [], remote: false, fingerprint: null };
    expect(await ask({ type: 'webLink' })).toEqual({ type: 'webLink', ...link });
  });
});
