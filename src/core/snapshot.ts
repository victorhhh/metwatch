// ---------------------------------------------------------------------------
// Snapshot — one self-contained reading of the whole system.
//
// Used by `mw snapshot`, the `get_system_metrics` MCP tool and non-TTY `mw`.
// Values already polled by a running dashboard (state-manager) are reused when
// fresh. Otherwise the rate-based metrics (CPU %, network rates, per-process
// CPU) need two samples, so collection takes about SAMPLE_GAP_MS.
// ---------------------------------------------------------------------------

import os from 'os';
import {
  getCpuMetrics, getMemoryMetrics, getDiskMetrics, getNetworkMetrics, getProcesses, getAllRuntimeMetrics,
} from './state-manager.ts';
import { fetchCpuMetrics, fetchMemoryMetrics } from '../services/system.service.ts';
import { fetchDiskMetrics } from '../services/disk.service.ts';
import { fetchNetworkMetrics } from '../services/network.service.ts';
import { fetchProcessList } from '../services/process.service.ts';
import type { CpuMetrics, DiskMetrics, MemoryMetrics, NetworkMetrics, RuntimeMetrics } from '../types/metrics.types.ts';
import type { ProcessInfo, ProcessList } from '../types/process.types.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';

const SAMPLE_GAP_MS = 1_000;
const FRESH_MS = 10_000;
/** Collect effectively every process so `processes.count` is real. */
const ALL_PROCESSES = 100_000;

export interface Snapshot {
  timestamp: number;
  host: { hostname: string; platform: NodeJS.Platform; uptimeSec: number };
  cpu:     CpuMetrics | null;
  memory:  MemoryMetrics | null;
  disk:    DiskMetrics | null;
  network: NetworkMetrics | null;
  processes: {
    count: number;
    topCpu:    ProcessInfo[];
    topMemory: ProcessInfo[];
  };
  managed: ManagedProcess[];
  runtime: RuntimeMetrics[];
}

export interface SnapshotOptions {
  top: number;
  managed?: ManagedProcess[];
}

function fresh<T extends { timestamp: number }>(value: T | null, now: number): T | null {
  return value && now - value.timestamp < FRESH_MS ? value : null;
}

/** Top-N by CPU and by memory from a process list. Exported for tests. */
export function topProcesses(list: ProcessList, top: number): { topCpu: ProcessInfo[]; topMemory: ProcessInfo[] } {
  return {
    topCpu:    [...list].sort((a, b) => b.cpu - a.cpu).slice(0, top),
    topMemory: [...list].sort((a, b) => b.memory - a.memory).slice(0, top),
  };
}

async function settled<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/**
 * Every process with a meaningful CPU% (two samples SAMPLE_GAP_MS apart
 * unless a dashboard in this process polled recently).
 */
export async function sampleProcesses(): Promise<ProcessList> {
  if (fresh(getCpuMetrics(), Date.now()) && getProcesses().length > 0) {
    // A dashboard is polling in this process, but its list is capped; fetch all.
    return fetchProcessList(ALL_PROCESSES);
  }
  await settled(fetchProcessList(ALL_PROCESSES));
  await new Promise(resolve => setTimeout(resolve, SAMPLE_GAP_MS));
  return fetchProcessList(ALL_PROCESSES);
}

export async function collectSnapshot({ top, managed = [] }: SnapshotOptions): Promise<Snapshot> {
  const now = Date.now();
  const pinned = new Set(managed.flatMap(p => (p.pid !== null ? [p.pid] : [])));

  let cpu = fresh(getCpuMetrics(), now);
  let network = fresh(getNetworkMetrics(), now);
  let processes: ProcessList | null = getProcesses().length > 0 && cpu ? getProcesses() : null;

  // Rate metrics: prime a baseline, wait, then read the real values.
  if (!cpu || !network || !processes) {
    await Promise.all([
      cpu ? null : settled(fetchCpuMetrics()),
      network ? null : settled(fetchNetworkMetrics()),
      processes ? null : settled(fetchProcessList(ALL_PROCESSES, pinned)),
    ]);
    await new Promise(resolve => setTimeout(resolve, SAMPLE_GAP_MS));
    [cpu, network, processes] = await Promise.all([
      cpu ?? settled(fetchCpuMetrics()),
      network ?? settled(fetchNetworkMetrics()),
      processes ?? settled(fetchProcessList(ALL_PROCESSES, pinned)),
    ]);
  }

  const [memory, disk] = await Promise.all([
    fresh(getMemoryMetrics(), now) ?? settled(fetchMemoryMetrics()),
    fresh(getDiskMetrics(), now) ?? settled(fetchDiskMetrics()),
  ]);

  const list = processes ?? [];
  return {
    timestamp: Date.now(),
    host: { hostname: os.hostname(), platform: process.platform, uptimeSec: Math.round(os.uptime()) },
    cpu,
    memory,
    disk,
    network,
    processes: { count: list.length, ...topProcesses(list, top) },
    managed,
    runtime: getAllRuntimeMetrics(),
  };
}
