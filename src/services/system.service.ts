// ---------------------------------------------------------------------------
// System Service
//
// Pure async functions that fetch CPU and memory data and normalize it into
// MetWatch domain types.
//
// Platform strategy:
//   Windows      → Node's `os` module (os.cpus / os.totalmem / os.freemem).
//                  These are in-process syscalls; systeminformation's
//                  si.mem() spawns PowerShell on Windows on every call.
//   macOS/Linux  → systeminformation (reads /proc or sysctl — cheap, and
//                  gives accurate active/cached memory).
// ---------------------------------------------------------------------------

import os from 'os';
import si from 'systeminformation';
import type { CpuMetrics, MemoryMetrics } from '../types/metrics.types.ts';

const USE_OS_MODULE = process.platform === 'win32';

// ── CPU (os module) ───────────────────────────────────────────────────────────

export interface CpuTimes {
  idle:  number;
  total: number;
}

export function readCpuTimes(cpus: os.CpuInfo[] = os.cpus()): CpuTimes[] {
  return cpus.map(({ times }) => ({
    idle:  times.idle,
    total: times.user + times.nice + times.sys + times.idle + times.irq,
  }));
}

/** Per-core busy percentage between two samples of `readCpuTimes()`. */
export function computeCoreUsage(prev: CpuTimes[], curr: CpuTimes[]): number[] {
  return curr.map((c, i) => {
    const p = prev[i];
    if (!p) return 0;
    const total = c.total - p.total;
    const idle  = c.idle  - p.idle;
    if (total <= 0) return 0;
    return Math.min(100, Math.max(0, ((total - idle) / total) * 100));
  });
}

let _prevCpuTimes: CpuTimes[] | null = null;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function fetchCpuMetricsOs(): CpuMetrics {
  const cpus = os.cpus();
  const curr = readCpuTimes(cpus);
  // First sample has no baseline — report 0 rather than since-boot averages.
  const cores = _prevCpuTimes ? computeCoreUsage(_prevCpuTimes, curr) : curr.map(() => 0);
  _prevCpuTimes = curr;

  const usage = cores.length > 0 ? cores.reduce((a, b) => a + b, 0) / cores.length : 0;
  return {
    usage:     round1(usage),
    cores:     cores.map((u, index) => ({ index, usage: round1(u) })),
    model:     cpus[0]?.model.trim() || 'Unknown CPU',
    coreCount: cpus.length,
    timestamp: Date.now(),
  };
}

// ── CPU (systeminformation) ───────────────────────────────────────────────────

// Cache CPU model to avoid redundant si.cpu() calls on every tick
let _cpuModelCache: string | null = null;

async function resolveCpuModel(): Promise<string> {
  if (_cpuModelCache) return _cpuModelCache;
  try {
    const info = await si.cpu();
    _cpuModelCache = `${info.manufacturer} ${info.brand}`.trim() || 'Unknown CPU';
  } catch {
    _cpuModelCache = 'Unknown CPU';
  }
  return _cpuModelCache;
}

async function fetchCpuMetricsSi(): Promise<CpuMetrics> {
  const [load, model] = await Promise.all([si.currentLoad(), resolveCpuModel()]);

  return {
    usage: round1(load.currentLoad),
    cores: load.cpus.map((core, index) => ({
      index,
      usage: round1(core.load),
    })),
    model,
    coreCount: load.cpus.length,
    timestamp: Date.now(),
  };
}

export async function fetchCpuMetrics(): Promise<CpuMetrics> {
  return USE_OS_MODULE ? fetchCpuMetricsOs() : fetchCpuMetricsSi();
}

// ── Memory ────────────────────────────────────────────────────────────────────

export async function fetchMemoryMetrics(): Promise<MemoryMetrics> {
  if (USE_OS_MODULE) {
    const total = os.totalmem();
    const free  = os.freemem();
    const used  = total - free;
    return {
      total,
      used,
      free,
      percent:   total > 0 ? round1((used / total) * 100) : 0,
      active:    used,
      cached:    0, // not exposed by the os module
      swapTotal: 0, // page file size would need PowerShell/WMI
      swapUsed:  0,
      timestamp: Date.now(),
    };
  }

  const mem = await si.mem();

  const used = mem.active; // active is more accurate than total - free
  const percent = mem.total > 0 ? round1((used / mem.total) * 100) : 0;

  return {
    total: mem.total,
    used,
    free: mem.available,
    percent,
    active: mem.active,
    cached: mem.cached,
    swapTotal: mem.swaptotal,
    swapUsed: mem.swapused,
    timestamp: Date.now(),
  };
}
