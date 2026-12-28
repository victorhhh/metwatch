// ---------------------------------------------------------------------------
// Web dashboard protocol — shared by the server (src/web) and the browser app
// (src/web/app). Pure types only: must stay importable from browser code.
// ---------------------------------------------------------------------------

import type { CpuMetrics, DiskMetrics, MemoryMetrics, NetworkMetrics, RuntimeMetrics } from '../types/metrics.types.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';
import type { HistoryPoint, LogLine, MonitorEvent } from '../types/monitor.types.ts';
import type { ProcessInfo } from '../types/process.types.ts';

export type { CpuMetrics, DiskMetrics, HistoryPoint, LogLine, ManagedProcess, MemoryMetrics, MonitorEvent, NetworkMetrics, ProcessInfo, RuntimeMetrics };

/** A managed process enriched with live usage summed over its PIDs. */
export interface WebProcess extends ManagedProcess {
  usage: { cpu: number; memory: number } | null;
}

export interface SystemSample {
  at:      number;
  cpu:     number | null;
  memory:  number | null;
  rx:      number | null;
  tx:      number | null;
}

export interface HostSummary {
  hostname:  string;
  platform:  string;
  bootTime:  number;
  version:   string;
  instance:  { mode: 'tui' | 'daemon'; pid: number; cwd: string; startedAt: number } | null;
  pm2:       boolean;
  /** New processes can be started from the dashboard (--allow-exec). */
  allowExec: boolean;
}

export type { AlertTestResult, ConfiguredProcess } from '../types/monitor.types.ts';
export type { AlertsConfig, AlertWebhook } from '../types/config.types.ts';

export interface SystemState {
  cpu:     CpuMetrics | null;
  memory:  MemoryMetrics | null;
  disk:    DiskMetrics | null;
  network: NetworkMetrics | null;
}

export type ServerMessage =
  | {
      type: 'init';
      host: HostSummary;
      refreshMs: number;
      system: SystemState;
      systemHistory: SystemSample[];
      processes: WebProcess[];
      runtime: RuntimeMetrics[];
      top: ProcessInfo[];
      logs: LogLine[];
      events: MonitorEvent[];
    }
  | { type: 'system'; system: SystemState; sample: SystemSample }
  | { type: 'processes'; processes: WebProcess[] }
  | { type: 'runtime'; runtime: RuntimeMetrics[] }
  | { type: 'top'; top: ProcessInfo[] }
  | { type: 'logs'; lines: LogLine[] }
  | { type: 'event'; event: MonitorEvent }
  | { type: 'connection'; status: 'connected' | 'lost' };

/** Compact health of one server, for dashboards that watch several. */
export interface ServerSummary {
  hostname: string;
  platform: string;
  version:  string;
  uptimeSec: number;
  /** Percentages; null until the first sample after a quiet period. */
  cpu:    number | null;
  memory: number | null;
  /** Fullest disk */
  disk:   number | null;
  processes: { total: number; running: number; stopped: number; crashed: number; restarting: number };
  alertsLastHour: number;
  at: number;
}

/** The signed-in account (remote access) or the local owner. */
export interface Me {
  user: string;
  role: 'admin' | 'viewer';
  via: 'session' | 'token' | 'local';
  remote: boolean;
}

/** A server saved with `mw remote add`, as the central dashboard lists it. */
export interface ServerEntry {
  name: string;
  url: string;
  user: string;
  role: 'admin' | 'viewer';
  online: boolean;
  summary: ServerSummary | null;
  error: string | null;
}

export type ProcessAction = 'restart' | 'stop' | 'reload' | 'remove';

export interface ActionResult {
  ok: boolean;
  message: string;
}
