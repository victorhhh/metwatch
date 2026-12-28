// ---------------------------------------------------------------------------
// MCP server (stdio)
//
// `mw mcp` — exposes MetWatch to AI agents and editors. stdout belongs to the
// MCP protocol: nothing else in this process may write to it.
// ---------------------------------------------------------------------------

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig } from '../core/config.ts';
import { ensureInstance } from '../core/daemon.ts';
import { getInstanceInfo, isNoInstanceError, requestAll } from '../core/ipc-client.ts';
import { collectSnapshot, sampleProcesses, type Snapshot } from '../core/snapshot.ts';
import { waitUntilReady } from '../core/wait.ts';
import { disposeSharedPowerShell } from '../services/powershell.ts';
import { getVersion } from '../utils/version.ts';
import {
  MAX_LOG_LINES, MAX_PROCESSES,
  daemonStatus, getEvents, getLogs, getProcessHistory, getSystemMetrics, lifecycle, listManaged, listProcesses, startProcess, waitUntilReadyTool,
  type McpDeps, type ToolResult,
} from './tools.ts';

function toContent(result: ToolResult) {
  return result.ok
    ? { content: [{ type: 'text' as const, text: JSON.stringify(result.data) }] }
    : { content: [{ type: 'text' as const, text: result.error }], isError: true };
}

export function createMcpDeps(opts: { allowExec: boolean; cwd: string }): McpDeps {
  return {
    request:      (req) => requestAll(req),
    isNoInstance: isNoInstanceError,
    instanceInfo: () => getInstanceInfo(),
    ensureInstance,
    snapshot: async (top): Promise<Snapshot> => {
      const [res] = await requestAll({ type: 'snapshot', top }).catch(() => []);
      if (res?.type === 'snapshot') return res.snapshot;
      return collectSnapshot({ top });
    },
    processes:  sampleProcesses,
    wait:       waitUntilReady,
    configDefs: (cwd) => loadConfig(cwd).config.managedProcesses,
    allowExec:  opts.allowExec,
    cwd:        opts.cwd,
  };
}

export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer(
    { name: 'metwatch', version: getVersion() },
    {
      instructions:
        'MetWatch monitors this machine and manages long-running processes (dev servers, workers). ' +
        'Typical flow: start_process → wait_until_ready → get_logs on failure. ' +
        'Managed processes live in a background MetWatch daemon and keep running after this session. ' +
        'Apps of a running PM2 daemon are also managed processes, named "pm2:<app>" (use reload_process for zero-downtime cluster reloads). ' +
        'get_system_metrics, list_processes, list_managed, get_logs, get_process_history and get_events are read-only.',
    },
  );

  server.registerTool('get_system_metrics', {
    title: 'System metrics',
    description: 'CPU, memory, disks, network, top processes by CPU and memory, and managed processes. Takes ~1s when no dashboard is running.',
    inputSchema: { top: z.number().int().min(1).max(25).optional().describe('Processes per ranking (default 5)') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => toContent(await getSystemMetrics(deps, args)));

  server.registerTool('list_processes', {
    title: 'List system processes',
    description: 'All OS processes with CPU% and memory, optionally filtered by name/command substring or exact PID.',
    inputSchema: {
      filter: z.string().max(200).optional().describe('Substring of name or command, or an exact PID'),
      sort: z.enum(['cpu', 'memory', 'name', 'pid']).optional().describe('Default: cpu'),
      limit: z.number().int().min(1).max(MAX_PROCESSES).optional().describe('Default: 20'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => toContent(await listProcesses(deps, args)));

  server.registerTool('list_managed', {
    title: 'List managed processes',
    description: 'Managed processes: MetWatch\'s own and PM2 apps ("pm2:<app>"), with status, pid, restarts, uptime, instances and runtime metrics. Shows config-defined processes when no MetWatch instance runs.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toContent(await listManaged(deps)));

  server.registerTool('get_logs', {
    title: 'Get process logs',
    description: 'Recent stdout/stderr lines of a managed process (or "all"), optionally filtered by time and regex.',
    inputSchema: {
      name: z.string().min(1).describe('Managed process name ("api", "pm2:web"), "all", or "pm2:all"'),
      lines: z.number().int().min(1).max(MAX_LOG_LINES).optional().describe('Most recent lines to return (default 100)'),
      since: z.string().optional().describe('Only lines newer than this duration, e.g. "30s", "5m"'),
      grep: z.string().max(200).optional().describe('Case-insensitive regex the line must match'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => toContent(await getLogs(deps, args)));

  server.registerTool('wait_until_ready', {
    title: 'Wait until ready',
    description: 'Block until a managed process logs a matching line and/or accepts connections on a local port. Fails fast if it crashes.',
    inputSchema: {
      name: z.string().min(1),
      log: z.string().max(200).optional().describe('Regex a log line of the current run must match, e.g. "listening on"'),
      port: z.number().int().min(1).max(65535).optional().describe('Local TCP port that must accept connections'),
      timeoutSec: z.number().int().min(1).max(300).optional().describe('Default 60'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => toContent(await waitUntilReadyTool(deps, args)));

  server.registerTool('start_process', {
    title: 'Start a managed process',
    description: deps.allowExec
      ? 'Start a process in the MetWatch daemon (started automatically if needed). Give only "name" to start a process from metwatch.config.json, or "command" + "args" to run any command.'
      : 'Start a process defined in metwatch.config.json (by name) in the MetWatch daemon, which is started automatically if needed.',
    inputSchema: {
      name: z.string().min(1).max(64),
      command: z.string().min(1).optional().describe(deps.allowExec ? 'Executable, e.g. "bun" or "node"' : 'Disabled unless the server runs with --allow-exec'),
      args: z.array(z.string()).optional(),
      cwd: z.string().optional().describe('Working directory; also where metwatch.config.json is looked up'),
      env: z.record(z.string()).optional(),
      inspect: z.boolean().optional().describe('Node/Bun only: enable heap and event-loop metrics'),
      autoRestart: z.boolean().optional().describe('Default true'),
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => toContent(await startProcess(deps, args)));

  server.registerTool('stop_process', {
    title: 'Stop a managed process',
    description: 'Gracefully stop a managed process ("all" = MetWatch processes, "pm2:all" = PM2 apps). It will not be auto-restarted.',
    inputSchema: { name: z.string().min(1) },
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => toContent(await lifecycle(deps, 'stop', args)));

  server.registerTool('restart_process', {
    title: 'Restart a managed process',
    description: 'Restart a managed process ("all" = MetWatch processes, "pm2:all" = PM2 apps).',
    inputSchema: { name: z.string().min(1) },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args) => toContent(await lifecycle(deps, 'restart', args)));

  server.registerTool('reload_process', {
    title: 'Zero-downtime reload',
    description: 'Reload a PM2 cluster app one instance at a time without dropping traffic. Other processes are restarted.',
    inputSchema: { name: z.string().min(1).describe('e.g. "pm2:web" or "pm2:all"') },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args) => toContent(await lifecycle(deps, 'reload', args)));

  server.registerTool('remove_process', {
    title: 'Remove a managed process',
    description: 'Stop a MetWatch process and take it off the managed list. Use stop_process to only stop it. PM2 apps and containers are refused.',
    inputSchema: { name: z.string().min(1) },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args) => toContent(await lifecycle(deps, 'remove', args)));

  server.registerTool('get_process_history', {
    title: 'Process CPU/memory history',
    description: 'CPU and memory of a managed process over time (one sample per minute, up to 24h), with averages and maxima. Needs a running MetWatch dashboard or daemon.',
    inputSchema: {
      name: z.string().min(1),
      minutes: z.number().int().min(1).max(1440).optional().describe('Window, default 60'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => toContent(await getProcessHistory(deps, args)));

  server.registerTool('get_events', {
    title: 'Lifecycle events and alerts',
    description: 'Recent started/stopped/crashed/restarted events and alerts (crash, crash loop, memory limit). Needs a running MetWatch dashboard or daemon.',
    inputSchema: {
      process: z.string().min(1).optional().describe('Only events of this process'),
      since: z.string().optional().describe('e.g. "30m", "2h"'),
      limit: z.number().int().min(1).max(200).optional().describe('Default 50'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => toContent(await getEvents(deps, args)));

  server.registerTool('daemon_status', {
    title: 'MetWatch instance status',
    description: 'Whether a MetWatch dashboard or daemon is running, with pid, version and working directory.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toContent(await daemonStatus(deps)));

  return server;
}

export async function runMcpServer(opts: { allowExec: boolean }): Promise<void> {
  const server = createMcpServer(createMcpDeps({ allowExec: opts.allowExec, cwd: process.cwd() }));
  const transport = new StdioServerTransport();
  const shutdown = async (): Promise<void> => {
    disposeSharedPowerShell();
    await server.close();
    process.exit(0);
  };
  process.stdin.on('end', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  await server.connect(transport);
}
