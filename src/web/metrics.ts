// ---------------------------------------------------------------------------
// Prometheus metrics (`GET /metrics`, text format 0.0.4).
//
// Lets an existing Prometheus/Grafana/Alertmanager setup scrape MetWatch:
// system load and, per managed process (MetWatch and PM2 alike), CPU, memory,
// restarts, uptime and heap/event-loop when available.
//
// The endpoint needs the same authentication as the rest: the local session
// token, or an API token (`Authorization: Bearer`) on a remote dashboard.
// ---------------------------------------------------------------------------

import type { ServerSummary, SystemState, WebProcess } from './protocol.ts';

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** Escape a Prometheus label value. */
const label = (v: string): string => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');

const line = (name: string, value: number | null | undefined, labels: Record<string, string> = {}): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  const tags = Object.entries(labels).map(([k, v]) => `${k}="${label(v)}"`).join(',');
  return `${name}${tags ? `{${tags}}` : ''} ${value}\n`;
};

interface MetricsInput {
  version: string;
  hostname: string;
  system: SystemState;
  processes: WebProcess[];
  summary: Pick<ServerSummary, 'alertsLastHour'>;
  now?: number;
}

/** The whole exposition document. Pure, so it can be tested directly. */
export function renderMetrics(input: MetricsInput): string {
  const now = input.now ?? Date.now();
  const { system } = input;
  let out = '';

  const help = (name: string, text: string, type: 'gauge' | 'counter'): void => {
    out += `# HELP ${name} ${text}\n# TYPE ${name} ${type}\n`;
  };

  help('metwatch_build_info', 'MetWatch version and host.', 'gauge');
  out += line('metwatch_build_info', 1, { version: input.version, host: input.hostname });

  help('metwatch_cpu_usage_percent', 'CPU usage of the machine (0-100).', 'gauge');
  out += line('metwatch_cpu_usage_percent', system.cpu?.usage);
  help('metwatch_cpu_cores', 'Logical CPUs.', 'gauge');
  out += line('metwatch_cpu_cores', system.cpu?.coreCount);

  help('metwatch_memory_used_bytes', 'Memory in use.', 'gauge');
  out += line('metwatch_memory_used_bytes', system.memory?.used);
  help('metwatch_memory_total_bytes', 'Memory installed.', 'gauge');
  out += line('metwatch_memory_total_bytes', system.memory?.total);

  help('metwatch_disk_used_bytes', 'Disk space in use per mount.', 'gauge');
  for (const m of system.disk?.mounts ?? []) out += line('metwatch_disk_used_bytes', m.used, { mount: m.mount });
  help('metwatch_disk_total_bytes', 'Disk size per mount.', 'gauge');
  for (const m of system.disk?.mounts ?? []) out += line('metwatch_disk_total_bytes', m.total, { mount: m.mount });

  help('metwatch_network_receive_bytes_per_second', 'Network download rate.', 'gauge');
  out += line('metwatch_network_receive_bytes_per_second', system.network?.totalRxBytesPerSec);
  help('metwatch_network_transmit_bytes_per_second', 'Network upload rate.', 'gauge');
  out += line('metwatch_network_transmit_bytes_per_second', system.network?.totalTxBytesPerSec);

  const tags = (p: WebProcess): Record<string, string> => ({ process: p.name, source: p.source ?? 'metwatch' });

  help('metwatch_process_up', 'Managed process running (1) or not (0).', 'gauge');
  for (const p of input.processes) out += line('metwatch_process_up', p.status === 'running' ? 1 : 0, tags(p));

  help('metwatch_process_cpu_percent', 'Managed process CPU, share of the machine.', 'gauge');
  for (const p of input.processes) out += line('metwatch_process_cpu_percent', p.usage?.cpu, tags(p));

  help('metwatch_process_memory_bytes', 'Managed process memory (resident).', 'gauge');
  for (const p of input.processes) out += line('metwatch_process_memory_bytes', p.usage?.memory, tags(p));

  help('metwatch_process_restarts_total', 'Restarts since the process was added.', 'counter');
  for (const p of input.processes) out += line('metwatch_process_restarts_total', p.restarts, tags(p));

  help('metwatch_process_uptime_seconds', 'Seconds since the current run started.', 'gauge');
  for (const p of input.processes) {
    if (p.status === 'running' && p.startedAt) out += line('metwatch_process_uptime_seconds', Math.round((now - p.startedAt) / 1000), tags(p));
  }

  help('metwatch_process_instances', 'Instances of the app (PM2 cluster mode).', 'gauge');
  for (const p of input.processes) out += line('metwatch_process_instances', p.instances ?? 1, tags(p));

  help('metwatch_process_heap_used_bytes', 'Heap in use (Node/Bun with --inspect, or PM2 probes).', 'gauge');
  for (const p of input.processes) out += line('metwatch_process_heap_used_bytes', p.runtime?.heapUsedBytes, tags(p));

  help('metwatch_process_event_loop_lag_seconds', 'Event loop delay.', 'gauge');
  for (const p of input.processes) {
    const lag = p.runtime?.eventLoopLagMs;
    if (lag !== undefined) out += line('metwatch_process_event_loop_lag_seconds', lag / 1000, tags(p));
  }

  help('metwatch_alerts_last_hour', 'Alerts recorded in the last hour.', 'gauge');
  out += line('metwatch_alerts_last_hour', input.summary.alertsLastHour);

  return out;
}
