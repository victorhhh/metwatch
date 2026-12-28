// ---------------------------------------------------------------------------
// Process Detail — opened with Enter on a process row.
//
//   ╭─ api · Process ───────────────────────────────────── Esc back ─╮
//   │ ● running  MetWatch  pid 4120  up 5m 12s  restarts 2            │
//   │ node server.js                                                  │
//   │                                                                 │
//   │ CPU  12.3%  peak 40.1%            Memory  145 MB  peak 150 MB   │
//   │ ▁▂▃▅▇▅▃▂▁▁▂▃▅▆▇█▇▅▃               ▅▅▅▅▅▅▅▆▆▆▆▆▆▆▆▆▆▆▆▆          │
//   │                                                                 │
//   │ Logs                                                  following │
//   │ 14:02:11 listening on :3000                                     │
//   ╰─────────────────────────────────────────────────────────────────╯
//
// Samples come from the process poller (every PID of the app, summed, so a
// PM2 cluster shows its total). Managed apps are sampled all the time by a
// UsageHistory owned by App, so their charts are full when the view opens;
// other processes start sampling on open. Managed apps also show their logs
// and accept r / s / u; any process accepts K.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getProcesses } from '../../core/state-manager.ts';
import type { LogManagerHandle } from '../../core/log-manager.ts';
import type { ProcessList } from '../../types/process.types.ts';
import { baseName, sourceLabel, type ManagedProcess } from '../../types/managed-process.types.ts';
import { fitEnd, formatBytes, formatUptime } from '../../utils/formatters.ts';
import { ACCENT, MUTED, lagColor, type InkColor } from '../theme.ts';
import { Panel, innerHeight, innerWidth } from '../components/panel.tsx';
import { AreaChart } from '../components/charts.tsx';
import { RingBuffer } from '../components/ring-buffer.ts';
import { appHints } from '../app-actions.ts';

const HISTORY = 600;

export interface DetailTarget {
  /** OS PID the view was opened on (used when the process isn't managed) */
  pid:      number;
  /** OS process name, e.g. "node" */
  name:     string;
  command:  string;
  /** Managed name when the process belongs to MetWatch or PM2 */
  managed?: string;
}

export const STATUS_BADGE: Record<string, { glyph: string; color: InkColor }> = {
  running:    { glyph: '●', color: 'green' },
  restarting: { glyph: '↻', color: 'yellow' },
  crashed:    { glyph: '✕', color: 'red' },
  stopped:    { glyph: '■', color: 'gray' },
};

/** CPU and memory summed over `pids`; null when none of them is alive. Exported for tests. */
export function sampleFor(list: ProcessList, pids: ReadonlySet<number>): { cpu: number; memory: number } | null {
  let cpu = 0;
  let memory = 0;
  let seen = false;
  for (const p of list) {
    if (!pids.has(p.pid)) continue;
    cpu += p.cpu;
    memory += p.memory;
    seen = true;
  }
  return seen ? { cpu, memory } : null;
}

export interface UsageSeries {
  cpu:  RingBuffer;
  mem:  RingBuffer;
  peak: { cpu: number; memory: number };
}

function newSeries(): UsageSeries {
  return { cpu: new RingBuffer(HISTORY), mem: new RingBuffer(HISTORY), peak: { cpu: 0, memory: 0 } };
}

function record(series: UsageSeries, s: { cpu: number; memory: number } | null): void {
  series.cpu.push(s?.cpu ?? 0);
  series.mem.push(s?.memory ?? 0);
  if (s) {
    series.peak.cpu = Math.max(series.peak.cpu, s.cpu);
    series.peak.memory = Math.max(series.peak.memory, s.memory);
  }
}

/**
 * Background CPU/memory history for managed apps (a handful of small ring
 * buffers). Apps that disappear are dropped. Exported for tests.
 */
export function createUsageHistory(getManaged: () => ManagedProcess[]): {
  sample: (list: ProcessList) => void;
  get: (name: string) => UsageSeries | undefined;
} {
  const byName = new Map<string, UsageSeries>();
  return {
    sample(list) {
      const managed = getManaged();
      const alive = new Set<string>();
      for (const m of managed) {
        alive.add(m.name);
        let series = byName.get(m.name);
        if (!series) { series = newSeries(); byName.set(m.name, series); }
        const pids = m.pids ?? (m.pid !== null ? [m.pid] : []);
        record(series, sampleFor(list, new Set(pids)));
      }
      for (const name of byName.keys()) if (!alive.has(name)) byName.delete(name);
    },
    get: name => byName.get(name),
  };
}

/** Smallest 1 / 2 / 2.5 / 5 × 10^n at or above `v`, never below `floor`. Exported for tests. */
export function niceCeil(v: number, floor: number): number {
  if (!(v > floor)) return floor;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * exp;
}

function pidsOf(target: DetailTarget, managed: ManagedProcess | undefined): Set<number> {
  if (!managed) return new Set([target.pid]);
  const pids = managed.pids ?? (managed.pid !== null ? [managed.pid] : []);
  return new Set(pids);
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
}

interface Props {
  target:      DetailTarget;
  width:       number;
  height:      number;
  getManaged:  () => ManagedProcess[];
  logManager:  LogManagerHandle;
  /** Background history for managed apps */
  history:     ReturnType<typeof createUsageHistory>;
}

export function ProcessDetailPanel({ target, width, height, getManaged, logManager, history }: Props): React.ReactElement {
  const own = useRef<UsageSeries | null>(null);
  const [current, setCurrent] = useState<{ cpu: number; memory: number } | null>(() => {
    const m = target.managed ? getManaged().find(p => p.name === target.managed) : undefined;
    return sampleFor(getProcesses(), pidsOf(target, m));
  });
  const [, setTick] = useState(0);

  useEffect(() => {
    const onProcesses = (list: ProcessList): void => {
      const m = target.managed ? getManaged().find(p => p.name === target.managed) : undefined;
      const s = sampleFor(list, pidsOf(target, m));
      // Managed apps are recorded by the shared history; others by this view.
      if (!target.managed) {
        own.current ??= newSeries();
        record(own.current, s);
      }
      setCurrent(s);
    };
    const bump = (): void => setTick(t => t + 1);
    const unsubs = [
      bus.on('processes:updated', onProcesses),
      bus.on('managed:started', bump),
      bus.on('managed:stopped', bump),
      bus.on('managed:crashed', bump),
      bus.on('managed:restarted', bump),
    ];
    // Logs change often; redraw at most a few times per second.
    let logTimer: ReturnType<typeof setTimeout> | null = null;
    if (target.managed) {
      unsubs.push(bus.on('log:line', ({ id }) => {
        if (id !== target.managed || logTimer !== null) return;
        logTimer = setTimeout(() => { logTimer = null; bump(); }, 250);
      }));
    }
    return () => {
      for (const u of unsubs) u();
      if (logTimer !== null) clearTimeout(logTimer);
    };
  }, [target, getManaged]);

  const w = innerWidth(width);
  const h = innerHeight(height);
  const managed = target.managed ? getManaged().find(p => p.name === target.managed) : undefined;
  const label = managed ? baseName(managed.name) : target.name;

  // ── Facts ─────────────────────────────────────────────────────────────────
  const badge = managed ? (STATUS_BADGE[managed.status] ?? { glyph: '◆', color: 'white' as InkColor }) : null;
  const pids = [...pidsOf(target, managed)];
  const facts: Array<[string, string]> = [];
  if (pids.length > 0) facts.push([pids.length > 1 ? 'pids' : 'pid', pids.length > 3 ? `${pids.slice(0, 3).join(', ')} +${pids.length - 3}` : pids.join(', ')]);
  if (managed?.status === 'running' && managed.startedAt) facts.push(['up', formatUptime(Math.floor((Date.now() - managed.startedAt) / 1000))]);
  if (managed) facts.push(['restarts', String(managed.restarts)]);
  if (managed?.execMode) facts.push(['mode', managed.execMode === 'cluster' ? `cluster ×${managed.instances ?? pids.length}` : 'fork']);
  if (!managed && current === null) facts.push(['state', 'exited']);
  const command = managed ? [managed.command, ...managed.args].join(' ') : target.command || target.name;

  // ── Charts ────────────────────────────────────────────────────────────────
  const series = (target.managed ? history.get(target.managed) : own.current) ?? (own.current ??= newSeries());
  const hasLogs = managed !== undefined;
  const headerRows = 3; // facts, command, gap
  const room = h - headerRows;
  const chartRows = Math.max(2, Math.min(10, hasLogs ? Math.floor((room - 2) * 0.45) - 1 : room - 3));
  const twoUp = w >= 60;
  const chartW = twoUp ? Math.floor((w - 3) / 2) : w;
  const cpuVals = series.cpu.last(chartW);
  const memVals = series.mem.last(chartW);
  // 0-based scales that fit the visible data, so low usage still shows a shape.
  const cpuMax = niceCeil(Math.max(series.cpu.maxOfLast(chartW), current?.cpu ?? 0) * 1.2, 1);
  const MB = 1024 * 1024;
  const memMax = niceCeil((Math.max(series.mem.maxOfLast(chartW), current?.memory ?? 0) * 1.2) / MB, 1) * MB;

  const chartTitle = (name: string, value: string, peakText: string, scaleText: string, color: InkColor): React.ReactElement => (
    <Text wrap="truncate">
      <Text color={color} bold>{name}</Text>
      <Text bold>  {value}</Text>
      <Text color={MUTED}>  peak {peakText} · scale 0–{scaleText}</Text>
    </Text>
  );
  const cpuBlock = (
    <Box flexDirection="column" width={chartW}>
      {chartTitle('CPU', current ? `${current.cpu.toFixed(1)}%` : '—', `${Math.max(series.peak.cpu, current?.cpu ?? 0).toFixed(1)}%`, `${cpuMax}%`, ACCENT.cpu)}
      <AreaChart values={cpuVals} width={chartW} height={chartRows} max={cpuMax} color={ACCENT.cpu} />
    </Box>
  );
  const memBlock = (
    <Box flexDirection="column" width={chartW}>
      {chartTitle('Memory', current ? formatBytes(current.memory) : '—', formatBytes(Math.max(series.peak.memory, current?.memory ?? 0)), formatBytes(memMax, 0), ACCENT.memory)}
      <AreaChart values={memVals} width={chartW} height={chartRows} max={memMax} color={ACCENT.memory} />
    </Box>
  );
  const chartsHeight = twoUp ? chartRows + 1 : (chartRows + 1) * 2;

  // ── Runtime line (PM2 axm / inspector metrics) ────────────────────────────
  const rt = managed?.runtime;
  const runtimeLine = rt && (rt.heapUsedBytes !== undefined || rt.eventLoopLagMs !== undefined) ? (
    <Text wrap="truncate" color={MUTED}>
      {rt.heapUsedBytes !== undefined && <>heap <Text color="white">{formatBytes(rt.heapUsedBytes)}</Text>{rt.heapTotalBytes ? ` of ${formatBytes(rt.heapTotalBytes)}` : ''}   </>}
      {rt.eventLoopLagMs !== undefined && <>loop lag <Text color={lagColor(rt.eventLoopLagMs)}>{rt.eventLoopLagMs.toFixed(1)} ms</Text></>}
    </Text>
  ) : null;

  // ── Logs ──────────────────────────────────────────────────────────────────
  const logRows = Math.max(0, h - headerRows - chartsHeight - 2); // blank + title
  const logs = hasLogs && logRows > 0 ? logManager.getLines(managed.name).slice(-logRows) : [];

  const keys = [...(managed ? appHints(managed).map(k => `${k.key} ${k.label}`) : []), 'K kill', 'Esc back'].join(' · ');

  return (
    <Panel title={`${label} · Process`} info={keys} accent={ACCENT.processes} width={width} height={height} focused>
      <Text wrap="truncate">
        {badge && managed && <><Text color={badge.color}>{badge.glyph} </Text><Text bold>{managed.status}</Text><Text>  </Text></>}
        {managed && <Text inverse color={managed.source && managed.source !== 'metwatch' ? ACCENT.runtime : ACCENT.processes}> {sourceLabel(managed.source)} </Text>}
        {facts.map(([k, v], i) => <Text key={k}><Text color={MUTED}>{i > 0 || managed ? '  ' : ''}{k} </Text><Text>{v}</Text></Text>)}
      </Text>
      <Text wrap="truncate" color={MUTED}>{fitEnd(command, w)}</Text>
      {runtimeLine ?? <Text> </Text>}

      <Box flexDirection={twoUp ? 'row' : 'column'} gap={twoUp ? 3 : 0} height={chartsHeight} flexShrink={0}>
        {cpuBlock}
        {memBlock}
      </Box>

      {hasLogs && logRows > 0 && (
        <>
          <Text> </Text>
          <Text wrap="truncate"><Text bold color={ACCENT.logs}>Logs</Text><Text color={MUTED}>  last {logRows} lines · Tab in the dashboard for the full log</Text></Text>
          {logs.length === 0
            ? <Text color={MUTED}>No output yet.</Text>
            : logs.map((l, i) => (
              <Text key={`${l.timestamp}-${i}`} wrap="truncate">
                <Text color={MUTED}>{fmtTime(l.timestamp)} </Text>
                {l.stream === 'stderr' ? <Text><Text color="red" bold>! </Text>{l.line}</Text> : <Text>{l.line}</Text>}
              </Text>
            ))}
        </>
      )}
      {!hasLogs && (
        <Text color={MUTED} wrap="truncate">Not managed by MetWatch or PM2 — logs and restart are available for managed apps.</Text>
      )}
    </Panel>
  );
}
