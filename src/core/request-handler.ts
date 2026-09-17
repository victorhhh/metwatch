// ---------------------------------------------------------------------------
// Request handler — answers IpcRequests independently of the transport.
//
// Used by:
//   - ipc-server.ts   inside a host (dashboard or daemon)
//   - local-backend.ts in a CLI/MCP process when no host runs, to serve PM2
//                      apps directly (no log buffers, monitor or instance info)
//
// Name routing: `pm2:*` → PM2 apps, anything else → MetWatch's launcher.
//   `all`     → every MetWatch process (and, for logs, PM2 apps too)
//   `pm2:all` → every PM2 app
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import { FORWARDED_EVENTS, compileGrep, type ForwardedEvent, type InstanceInfo, type IpcRequest, type IpcResponse } from './ipc.ts';
import type { LogLine, LogManagerHandle } from './log-manager.ts';
import type { MonitorHandle } from './monitor.ts';
import type { RegistryHandle } from './registry.ts';
import type { Snapshot } from './snapshot.ts';
import { PM2_PREFIX, isPm2Name, type ManagedProcessDef } from '../types/managed-process.types.ts';
import { CONFIG_FILENAME, parseAlertsStrict, saveAlertsToConfig } from './config.ts';
import { resolve } from 'path';

export interface RequestContext {
  send:   (msg: IpcResponse) => void;
  /** Close the exchange (after the final message). */
  end:    () => void;
  /** Keep the exchange open; `unsubs` run when the client disconnects. */
  stream: (unsubs: Array<() => void>) => void;
}

export interface RequestHandlerDeps {
  registry:   RegistryHandle;
  /** Buffered logs (hosts). Null → PM2 history is read from its log files. */
  logManager: LogManagerHandle | null;
  monitor:    MonitorHandle | null;
  /** Null when this is not a MetWatch instance (local PM2-only backend). */
  info:       (() => InstanceInfo) | null;
  snapshot:   (top: number) => Promise<Snapshot>;
  onShutdown?: () => void;
  /** Message for requests that need a running MetWatch instance. */
  noInstanceMessage?: string;
  /** Host-only features. */
  host?: {
    /** Directory of the instance's metwatch.config.json (alert rules are saved there). */
    configDir:  string;
    /** Processes from the config and `mw save`, whether loaded or not. */
    configured: () => ManagedProcessDef[];
    /** The web dashboard this instance serves: local link with its token, or remote addresses. */
    webLink:    () => { url: string; urls: string[]; remote: boolean; fingerprint: string | null } | null;
  };
}

/** Buffered lines for a logs request, oldest first. Exported for tests. */
export function selectLogLines(
  all: LogLine[],
  opts: { lines: number; since?: number; grep: RegExp | null },
): LogLine[] {
  const since = opts.since;
  const filtered = all.filter(l =>
    (since === undefined || l.timestamp >= since) && (!opts.grep || opts.grep.test(l.line)));
  return filtered.slice(-opts.lines);
}

export function createRequestHandler(deps: RequestHandlerDeps): (req: IpcRequest, ctx: RequestContext) => Promise<void> {
  const { registry } = deps;
  const isHost = deps.info !== null;
  const needsInstance = deps.noInstanceMessage ?? 'This needs a running MetWatch instance (`mw` or `mw daemon start`).';

  const knownNames = (): string[] => registry.getAll().map(p => p.name);

  const unknownName = (name: string): IpcResponse => {
    if (!isHost && !isPm2Name(name)) return { type: 'error', message: `${needsInstance} Only PM2 apps (pm2:<name>) are available without one.` };
    const known = knownNames();
    return {
      type: 'error',
      message: known.length > 0
        ? `No managed process named "${name}". Known: ${known.join(', ')}`
        : isPm2Name(name) && !registry.pm2?.connected()
          ? 'PM2 is not running (no PM2 daemon reachable).'
          : 'There are no managed processes.',
    };
  };

  /** Resolve `all` / `pm2:all` / a single name to target names. */
  const targets = (name: string): string[] | null => {
    const all = registry.getAll();
    if (name === 'all') return all.filter(p => !isPm2Name(p.name)).map(p => p.name);
    if (name === `${PM2_PREFIX}all`) return all.filter(p => isPm2Name(p.name)).map(p => p.name);
    return all.some(p => p.name === name) ? [name] : null;
  };

  return async (req, ctx) => {
    const reply = (msg: IpcResponse): void => { ctx.send(msg); ctx.end(); };

    switch (req.type) {
      case 'info':
        return reply(deps.info ? { type: 'info', info: deps.info() } : { type: 'error', message: needsInstance });

      case 'list':
        return reply({ type: 'list', processes: registry.getAll() });

      case 'snapshot':
        return reply({ type: 'snapshot', snapshot: await deps.snapshot(req.top) });

      case 'start': {
        if (!isHost) return reply({ type: 'error', message: needsInstance });
        const result = registry.start(req.def);
        return reply(result.ok
          ? { type: 'ok', message: `Started "${req.def.name}" (pid ${result.process.pid ?? '?'}).`, process: result.process }
          : { type: 'error', message: result.error });
      }

      case 'stop':
      case 'restart':
      case 'reload': {
        const names = targets(req.name);
        if (!names || names.length === 0) return reply(unknownName(req.name));
        const messages: string[] = [];
        for (const name of names) messages.push(await registry.act(req.type, name));
        return reply({
          type: 'ok',
          message: names.length === 1 ? messages[0]! : `${messages.length} processes: ${messages.join(' ')}`,
          ...(names.length === 1 ? { process: registry.get(names[0]!) } : {}),
        });
      }

      case 'logs': {
        const pm2Scope = req.name === `${PM2_PREFIX}all`;
        if (req.name !== 'all' && !pm2Scope && !knownNames().includes(req.name)) return reply(unknownName(req.name));
        let grep: RegExp | null;
        try {
          grep = compileGrep(req.grep);
        } catch (err) {
          return reply({ type: 'error', message: `Invalid grep pattern: ${err instanceof Error ? err.message : String(err)}` });
        }
        const matchesName = (id: string): boolean =>
          req.name === 'all' || id === req.name || (pm2Scope && isPm2Name(id));

        let history: LogLine[];
        if (deps.logManager) {
          history = (req.name === 'all' || pm2Scope ? deps.logManager.getAllLines() : deps.logManager.getLines(req.name)).filter(l => matchesName(l.id));
        } else {
          const pm2Id = req.name === 'all' ? `${PM2_PREFIX}all` : req.name;
          history = registry.pm2 && isPm2Name(pm2Id) ? await registry.pm2.history(pm2Id, Math.max(req.lines, 1_000)) : [];
        }
        for (const line of selectLogLines(history, { lines: req.lines, since: req.since, grep })) {
          ctx.send({ type: 'log', line });
        }
        if (!req.follow) return reply({ type: 'end' });
        ctx.stream([bus.on('log:line', (line) => {
          if (matchesName(line.id) && (!grep || grep.test(line.line))) ctx.send({ type: 'log', line });
        })]);
        return;
      }

      case 'history': {
        if (!deps.monitor) return reply({ type: 'error', message: `${needsInstance} History is collected by the running instance.` });
        if (!knownNames().includes(req.name)) return reply(unknownName(req.name));
        return reply({ type: 'history', name: req.name, points: deps.monitor.history(req.name, req.minutes) });
      }

      case 'events': {
        if (!deps.monitor) return reply({ type: 'error', message: `${needsInstance} Events are recorded by the running instance.` });
        return reply({ type: 'events', events: deps.monitor.events({ limit: req.limit, since: req.since, process: req.process }) });
      }

      case 'subscribe':
        ctx.stream(FORWARDED_EVENTS.map(name =>
          bus.on(name, (payload) => ctx.send({ type: 'event', event: { name, payload } as ForwardedEvent }))));
        ctx.send({ type: 'ok', message: 'subscribed' });
        return;

      case 'alerts': {
        if (!deps.monitor || !deps.host) return reply({ type: 'error', message: needsInstance });
        return reply({ type: 'alerts', alerts: deps.monitor.alerts(), configFile: resolve(deps.host.configDir, CONFIG_FILENAME) });
      }

      case 'setAlerts': {
        if (!deps.monitor || !deps.host) return reply({ type: 'error', message: needsInstance });
        const parsed = parseAlertsStrict(req.alerts);
        if ('error' in parsed) return reply({ type: 'error', message: `Invalid alert settings: ${parsed.error}` });
        const path = saveAlertsToConfig(deps.host.configDir, parsed.alerts);
        deps.monitor.setAlerts(parsed.alerts);
        return reply({ type: 'ok', message: `Alert settings saved to ${path}.` });
      }

      case 'testAlerts': {
        if (!deps.monitor) return reply({ type: 'error', message: needsInstance });
        return reply({ type: 'alertTest', results: await deps.monitor.testAlerts() });
      }

      case 'configured': {
        if (!deps.host) return reply({ type: 'error', message: needsInstance });
        return reply({
          type: 'configured',
          processes: deps.host.configured().map(d => ({
            name: d.name, command: d.command, args: d.args, ...(d.cwd ? { cwd: d.cwd } : {}),
            status: registry.get(d.name)?.status ?? null,
          })),
        });
      }

      case 'startConfigured': {
        if (!deps.host) return reply({ type: 'error', message: needsInstance });
        const def = deps.host.configured().find(d => d.name === req.name);
        if (!def) return reply({ type: 'error', message: `"${req.name}" is not defined in ${CONFIG_FILENAME} or saved with \`mw save\`.` });
        const loaded = registry.get(def.name);
        if (loaded && loaded.status !== 'stopped' && loaded.status !== 'crashed') {
          return reply({ type: 'error', message: `"${def.name}" is already ${loaded.status}.` });
        }
        if (loaded) return reply({ type: 'ok', message: await registry.act('restart', def.name), process: registry.get(def.name) });
        const result = registry.start(def);
        return reply(result.ok
          ? { type: 'ok', message: `Started "${def.name}" (pid ${result.process.pid ?? '?'}).`, process: result.process }
          : { type: 'error', message: result.error });
      }

      case 'webLink':
        if (!deps.host) return reply({ type: 'error', message: needsInstance });
        {
          const link = deps.host.webLink();
          return reply(link ? { type: 'webLink', ...link } : { type: 'webLink', url: null });
        }

      case 'shutdown':
        if (!deps.onShutdown) return reply({ type: 'error', message: 'This instance can only be closed from its own terminal (press q).' });
        reply({ type: 'ok', message: 'Shutting down.' });
        setTimeout(() => deps.onShutdown?.(), 50);
        return;
    }
  };
}
