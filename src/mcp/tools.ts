// ---------------------------------------------------------------------------
// MCP tool handlers
//
// Plain async functions over injected dependencies, so they can be unit
// tested without the MCP SDK or a real MetWatch instance. server.ts wires
// them to the SDK with zod input schemas.
//
// Output discipline for agents: bounded sizes (line counts, line lengths,
// process counts), compact JSON, and errors that say what to do next.
// ---------------------------------------------------------------------------

import type { InstanceInfo, IpcRequest, IpcResponse } from '../core/ipc.ts';
import type { Snapshot } from '../core/snapshot.ts';
import type { WaitOptions, WaitResult } from '../core/wait.ts';
import type { ManagedProcess, ManagedProcessDef } from '../types/managed-process.types.ts';
import type { ProcessInfo } from '../types/process.types.ts';
import type { LogLine } from '../core/log-manager.ts';
import { parseDuration } from '../utils/duration.ts';

export const MAX_LOG_LINES = 500;
export const MAX_LINE_LENGTH = 1_000;
export const MAX_PROCESSES = 100;

export interface McpDeps {
  /** Send an IPC request to the running instance (throws a no-instance error if none). */
  request:        (req: IpcRequest) => Promise<IpcResponse[]>;
  isNoInstance:   (err: unknown) => boolean;
  instanceInfo:   () => Promise<InstanceInfo | null>;
  ensureInstance: (cwd: string) => Promise<{ info: InstanceInfo; spawned: boolean }>;
  snapshot:       (top: number) => Promise<Snapshot>;
  processes:      () => Promise<ProcessInfo[]>;
  wait:           (opts: WaitOptions) => Promise<WaitResult>;
  /** Managed process definitions from metwatch.config.json in `cwd` */
  configDefs:     (cwd: string) => ManagedProcessDef[];
  allowExec:      boolean;
  cwd:            string;
}

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

const ok = (data: unknown): ToolResult => ({ ok: true, data });
const err = (error: string): ToolResult => ({ ok: false, error });

const NO_INSTANCE_HINT =
  'No MetWatch instance is running. Start processes with start_process (it launches a background daemon), ' +
  'or ask the user to run `mw` or `mw daemon start`.';

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function single(deps: McpDeps, req: IpcRequest): Promise<IpcResponse> {
  const [res] = await deps.request(req);
  if (!res) throw new Error('MetWatch closed the connection without replying.');
  if (res.type === 'error') throw new Error(res.message);
  return res;
}

async function guarded(deps: McpDeps, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    return err(deps.isNoInstance(e) ? NO_INSTANCE_HINT : errorMessage(e));
  }
}

function compactProcess(p: ProcessInfo): Record<string, unknown> {
  return { pid: p.pid, name: p.name, cpu: p.cpu, memoryBytes: p.memory, memoryPercent: p.memoryPercent, threads: p.threads };
}

function compactManaged(p: ManagedProcess, now = Date.now()): Record<string, unknown> {
  return {
    name: p.name,
    source: p.source ?? 'metwatch',
    ...(p.instances !== undefined ? { instances: p.instances, execMode: p.execMode } : {}),
    ...(p.runtime && Object.keys(p.runtime).length > 0 ? { runtime: p.runtime } : {}),
    status: p.status,
    pid: p.pid,
    restarts: p.restarts,
    uptimeSec: p.status === 'running' && p.startedAt !== null ? Math.round((now - p.startedAt) / 1000) : null,
    exitCode: p.exitCode,
    command: [p.command, ...p.args].join(' '),
    cwd: p.cwd ?? null,
    inspect: p.inspect ?? false,
  };
}

// ── Tools ─────────────────────────────────────────────────────────────────────

export async function getSystemMetrics(deps: McpDeps, args: { top?: number }): Promise<ToolResult> {
  return guarded(deps, async () => {
    const s = await deps.snapshot(Math.min(Math.max(args.top ?? 5, 1), 25));
    return ok({
      timestamp: new Date(s.timestamp).toISOString(),
      host: s.host,
      cpu: s.cpu && { usagePercent: s.cpu.usage, threads: s.cpu.coreCount, model: s.cpu.model, loadAvg: s.cpu.loadAvg },
      memory: s.memory && {
        usedPercent: s.memory.percent, usedBytes: s.memory.used, totalBytes: s.memory.total, availableBytes: s.memory.free,
        swapUsedBytes: s.memory.swapUsed, swapTotalBytes: s.memory.swapTotal,
      },
      disks: s.disk?.mounts.map(m => ({ mount: m.mount, usedPercent: m.percent, freeBytes: m.free, totalBytes: m.total })) ?? null,
      diskIo: s.disk?.io ?? null,
      network: s.network && {
        rxBytesPerSec: s.network.totalRxBytesPerSec,
        txBytesPerSec: s.network.totalTxBytesPerSec,
        tcp: s.network.tcp,
      },
      processes: {
        sampled: s.processes.count,
        topCpu: s.processes.topCpu.map(compactProcess),
        topMemory: s.processes.topMemory.map(compactProcess),
      },
      managed: s.managed.map(p => compactManaged(p, s.timestamp)),
    });
  });
}

export async function listProcesses(
  deps: McpDeps,
  args: { sort?: 'cpu' | 'memory' | 'name' | 'pid'; filter?: string; limit?: number },
): Promise<ToolResult> {
  return guarded(deps, async () => {
    const all = await deps.processes();
    const text = args.filter?.trim().toLowerCase() ?? '';
    const matched = text === ''
      ? all
      : all.filter(p => p.name.toLowerCase().includes(text) || p.command.toLowerCase().includes(text) || String(p.pid) === text);
    const sort = args.sort ?? 'cpu';
    matched.sort((a, b) =>
      sort === 'cpu' ? b.cpu - a.cpu
      : sort === 'memory' ? b.memory - a.memory
      : sort === 'name' ? a.name.localeCompare(b.name)
      : a.pid - b.pid);
    const limit = Math.min(Math.max(args.limit ?? 20, 1), MAX_PROCESSES);
    return ok({ total: all.length, matched: matched.length, processes: matched.slice(0, limit).map(compactProcess) });
  });
}

export async function listManaged(deps: McpDeps): Promise<ToolResult> {
  try {
    const res = await single(deps, { type: 'list' });
    const info = await deps.instanceInfo();
    return ok({
      instance: info && { mode: info.mode, pid: info.pid, cwd: info.cwd },
      processes: res.type === 'list' ? res.processes.map(p => compactManaged(p)) : [],
      // Without an instance only PM2 apps are live; show what MetWatch could start.
      ...(info ? {} : {
        configured: deps.configDefs(deps.cwd).map(d => ({ name: d.name, command: [d.command, ...d.args].join(' ') })),
        hint: NO_INSTANCE_HINT,
      }),
    });
  } catch (e) {
    if (!deps.isNoInstance(e)) return err(errorMessage(e));
    return ok({
      instance: null,
      processes: [],
      configured: deps.configDefs(deps.cwd).map(d => ({ name: d.name, command: [d.command, ...d.args].join(' ') })),
      hint: NO_INSTANCE_HINT,
    });
  }
}

export async function getLogs(
  deps: McpDeps,
  args: { name: string; lines?: number; since?: string; grep?: string },
): Promise<ToolResult> {
  return guarded(deps, async () => {
    const lines = Math.min(Math.max(args.lines ?? 100, 1), MAX_LOG_LINES);
    const req: IpcRequest = { type: 'logs', name: args.name, lines, follow: false };
    if (args.since) {
      const ms = parseDuration(args.since);
      if (ms === null) return err(`"since" must be a duration like 30s, 5m or 2h`);
      req.since = Date.now() - ms;
    }
    if (args.grep) req.grep = args.grep;

    const out: LogLine[] = [];
    for (const msg of await deps.request(req)) {
      if (msg.type === 'error') return err(msg.message);
      if (msg.type === 'log') out.push(msg.line);
    }
    return ok({
      name: args.name,
      count: out.length,
      lines: out.map(l => ({
        time: new Date(l.timestamp).toISOString(),
        ...(args.name === 'all' ? { process: l.id } : {}),
        stream: l.stream,
        text: l.line.length > MAX_LINE_LENGTH ? `${l.line.slice(0, MAX_LINE_LENGTH)}… [truncated]` : l.line,
      })),
    });
  });
}

export async function waitUntilReadyTool(
  deps: McpDeps,
  args: { name: string; log?: string; port?: number; timeoutSec?: number },
): Promise<ToolResult> {
  return guarded(deps, async () => {
    const timeoutMs = Math.min(Math.max(args.timeoutSec ?? 60, 1), 300) * 1000;
    const r = await deps.wait({ name: args.name, log: args.log, port: args.port, timeoutMs });
    return ok({
      ready: r.ready,
      name: r.name,
      elapsedMs: r.elapsedMs,
      reason: r.reason ?? null,
      matchedLine: r.matchedLine ?? null,
      process: r.process ? compactManaged(r.process) : null,
    });
  });
}

export async function startProcess(
  deps: McpDeps,
  args: {
    name: string; command?: string; args?: string[]; cwd?: string;
    env?: Record<string, string>; inspect?: boolean; autoRestart?: boolean;
  },
): Promise<ToolResult> {
  return guarded(deps, async () => {
    const cwd = args.cwd ?? deps.cwd;
    let def: ManagedProcessDef;

    if (args.command === undefined) {
      const configured = deps.configDefs(cwd).find(d => d.name === args.name);
      if (!configured) {
        const names = deps.configDefs(cwd).map(d => d.name);
        return err(
          `No process named "${args.name}" in ${cwd}/metwatch.config.json` +
          (names.length > 0 ? ` (configured: ${names.join(', ')})` : '') +
          (deps.allowExec ? '. Pass "command" to start an arbitrary command.' : '.'),
        );
      }
      def = configured;
    } else {
      if (!deps.allowExec) {
        return err(
          'Starting arbitrary commands is disabled. Define the process in metwatch.config.json and start it by name, ' +
          'or ask the user to run the MCP server with `mw mcp --allow-exec`.',
        );
      }
      def = { name: args.name, command: args.command, args: args.args ?? [], autoRestart: args.autoRestart ?? true, cwd };
      if (args.env) def.env = args.env;
      if (args.inspect !== undefined) def.inspect = args.inspect;
    }

    const { info, spawned } = await deps.ensureInstance(cwd);
    const res = await single(deps, { type: 'start', def });
    return ok({
      started: true,
      daemonStarted: spawned,
      instance: { mode: info.mode, pid: info.pid },
      process: res.type === 'ok' && res.process ? compactManaged(res.process) : null,
      next: 'Use wait_until_ready to wait for a log line or port, and get_logs to inspect output.',
    });
  });
}

export async function lifecycle(deps: McpDeps, kind: 'stop' | 'restart' | 'reload' | 'remove', args: { name: string }): Promise<ToolResult> {
  return guarded(deps, async () => {
    const res = await single(deps, { type: kind, name: args.name });
    return ok({
      ok: true,
      message: res.type === 'ok' ? res.message : '',
      process: res.type === 'ok' && res.process ? compactManaged(res.process) : null,
    });
  });
}

export async function getProcessHistory(deps: McpDeps, args: { name: string; minutes?: number }): Promise<ToolResult> {
  return guarded(deps, async () => {
    const minutes = Math.min(Math.max(args.minutes ?? 60, 1), 24 * 60);
    const res = await single(deps, { type: 'history', name: args.name, minutes });
    if (res.type !== 'history') return err('Unexpected reply from MetWatch.');
    const cpu = res.points.map(p => p.cpu).filter((c): c is number => c !== null);
    const mem = res.points.map(p => p.memory).filter((m): m is number => m !== null);
    const avg = (xs: number[]): number | null => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    // Keep agent context small: summary + at most 60 evenly spaced points.
    const step = Math.max(1, Math.ceil(res.points.length / 60));
    return ok({
      name: args.name,
      minutes,
      samples: res.points.length,
      cpuPercent: { avg: avg(cpu), max: cpu.length > 0 ? Math.max(...cpu) : null },
      memoryBytes: { avg: avg(mem), max: mem.length > 0 ? Math.max(...mem) : null, last: mem.at(-1) ?? null },
      points: res.points.filter((_, i) => i % step === 0).map(p => ({ time: new Date(p.at).toISOString(), cpu: p.cpu, memoryBytes: p.memory })),
    });
  });
}

export async function getEvents(deps: McpDeps, args: { process?: string; since?: string; limit?: number }): Promise<ToolResult> {
  return guarded(deps, async () => {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    let since: number | undefined;
    if (args.since) {
      const ms = parseDuration(args.since);
      if (ms === null) return err(`"since" must be a duration like 30m or 2h`);
      since = Date.now() - ms;
    }
    const res = await single(deps, { type: 'events', limit, ...(since !== undefined ? { since } : {}), ...(args.process ? { process: args.process } : {}) });
    if (res.type !== 'events') return err('Unexpected reply from MetWatch.');
    return ok({
      count: res.events.length,
      events: res.events.map(e => ({ time: new Date(e.at).toISOString(), kind: e.kind, ...(e.alert ? { alert: e.alert } : {}), process: e.process, message: e.message })),
    });
  });
}

export async function daemonStatus(deps: McpDeps): Promise<ToolResult> {
  return guarded(deps, async () => {
    const info = await deps.instanceInfo();
    return ok(info
      ? { running: true, mode: info.mode, pid: info.pid, version: info.version, cwd: info.cwd, uptimeSec: Math.round((Date.now() - info.startedAt) / 1000) }
      : { running: false, hint: NO_INSTANCE_HINT });
  });
}
