// ---------------------------------------------------------------------------
// Managed Widget (toggle: R)
//
//   ╭─ Managed [R] ──────────────────────────────── 2 running · 1 inspected ─╮
//   │ NAME        PID   CPU%   MEM   UPTIME RST  HEAP              LAG       │
//   │ ● api     33520    1.2  110M   12m 4s   0  ████░░  16M/45M   14ms      │
//   │ ✕ worker      -      -     -        -   3                              │
//   ╰────────────────────────────────────────────────────────────────────────╯
//
// One row per managed process — MetWatch's own and PM2 apps (`pm2:web ×4`).
// CPU/MEM come from the process list (summed over PIDs) or PM2's own numbers;
// HEAP/LAG from the inspector (--inspect) or PM2's axm probes. Columns are
// added in priority order while they fit.
// ---------------------------------------------------------------------------

import React, { useState, useEffect } from 'react';
import { Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getAllRuntimeMetrics, getProcesses } from '../../core/state-manager.ts';
import { baseName, sourceTag, type ManagedProcess } from '../../types/managed-process.types.ts';
import { fitEnd, formatBytesCompact, formatUptime, padStartTo } from '../../utils/formatters.ts';
import { ACCENT, MUTED, lagColor, type InkColor } from '../theme.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { Meter } from '../components/charts.tsx';

interface Props {
  width:      number;
  height:     number;
  getManaged: () => ManagedProcess[];
}

const BADGE: Record<ManagedProcess['status'], { glyph: string; color: InkColor }> = {
  running:    { glyph: '●', color: 'green' },
  restarting: { glyph: '↻', color: 'yellow' },
  crashed:    { glyph: '✕', color: 'red' },
  stopped:    { glyph: '■', color: 'gray' },
};

interface Column { key: string; label: string; width: number; priority: number }

const BASE: Column[] = [
  { key: 'name',   label: 'NAME',   width: 18, priority: 0 },
  { key: 'pid',    label: 'PID',    width: 6,  priority: 1 },
  { key: 'cpu',    label: 'CPU%',   width: 5,  priority: 0 },
  { key: 'mem',    label: 'MEM',    width: 6,  priority: 0 },
  { key: 'uptime', label: 'UPTIME', width: 7,  priority: 2 },
  { key: 'rst',    label: 'RST',    width: 3,  priority: 3 },
];
/** Below this the source tag is dropped so the name stays readable. */
const MIN_TAGGED_NAME = 14;
const HEAP_TEXT_W = 11;
const LAG_W = 6;

export const RuntimePanel = React.memo(function RuntimePanel({ width, height, getManaged }: Props): React.ReactElement {
  const [, setTick] = useState(0);

  useEffect(() => {
    const refresh = (): void => setTick(t => t + 1);
    const unsubs = [
      bus.on('metrics:runtime:updated', refresh),
      bus.on('processes:updated', refresh),
      bus.on('managed:started', refresh),
      bus.on('managed:stopped', refresh),
      bus.on('managed:crashed', refresh),
      bus.on('managed:restarted', refresh),
      bus.on('managed:removed', refresh),
    ];
    return () => { for (const u of unsubs) u(); };
  }, []);

  const w = innerWidth(width);
  const h = innerHeight(height);
  const managed = getManaged();
  const inspected = new Map(getAllRuntimeMetrics().map(m => [m.managedId, m]));
  const byPid = new Map(getProcesses().map(p => [p.pid, p]));

  // Heap/lag per process from the inspector, or from PM2's probes.
  const runtimeOf = (p: ManagedProcess): { heapUsed: number; heapTotal: number; lag: number | null } | null => {
    const rt = inspected.get(p.name);
    if (rt) return { heapUsed: rt.heapUsed, heapTotal: rt.heapTotal, lag: rt.eventLoopLag };
    if (p.runtime?.heapUsedBytes !== undefined) {
      return { heapUsed: p.runtime.heapUsedBytes, heapTotal: p.runtime.heapTotalBytes ?? 0, lag: p.runtime.eventLoopLagMs ?? null };
    }
    return null;
  };
  // CPU/memory summed over the process's PIDs, else PM2's own figures.
  const usageOf = (p: ManagedProcess): { cpu: number; memory: number } | null => {
    const pids = p.pids && p.pids.length > 0 ? p.pids : p.pid !== null ? [p.pid] : [];
    const seen = pids.map(pid => byPid.get(pid)).filter((x): x is NonNullable<typeof x> => x !== undefined);
    if (seen.length > 0) return { cpu: seen.reduce((n, x) => n + x.cpu, 0), memory: seen.reduce((n, x) => n + x.memory, 0) };
    if (p.runtime?.memoryBytes !== undefined) return { cpu: p.runtime.cpuPercent ?? 0, memory: p.runtime.memoryBytes };
    return null;
  };
  const withRuntime = managed.filter(p => runtimeOf(p) !== null).length;
  const hasRuntime = withRuntime > 0;

  // Fit base columns (dropping low priority first). When a process is
  // inspected, heap meter + lag are worth more than PID / RST / UPTIME, so
  // reserve room for them before keeping those.
  const MIN_METER = 6;
  const runtimeRoom = hasRuntime ? 1 + LAG_W + 1 + MIN_METER : 0;
  let cols = [...BASE];
  const used = (list: Column[]): number => list.reduce((s, c) => s + c.width + 1, 0) - 1;
  for (const c of [...BASE].filter(c => c.priority > 0).sort((a, b) => b.priority - a.priority)) {
    if (used(cols) + runtimeRoom <= w) break;
    cols = cols.filter(x => x !== c);
  }
  let rest = w - used(cols);
  const showLag = hasRuntime && rest >= runtimeRoom;
  if (showLag) rest -= 1 + LAG_W;
  const showHeapText = hasRuntime && rest >= 1 + HEAP_TEXT_W + 1 + MIN_METER;
  if (showHeapText) rest -= 1 + HEAP_TEXT_W;
  const meterW = hasRuntime && rest >= 1 + MIN_METER ? Math.min(16, rest - 1) : 0;

  const header =
    cols.map(c => (c.key === 'name' ? c.label.padEnd(c.width) : c.label.padStart(c.width))).join(' ') +
    (meterW > 0 ? ' ' + 'HEAP'.padEnd(meterW) : '') +
    (showHeapText ? ' ' + ''.padEnd(HEAP_TEXT_W) : '') +
    (showLag ? ' ' + 'LAG'.padStart(LAG_W) : '');

  const running = managed.filter(p => p.status === 'running').length;
  const pm2Count = managed.filter(p => p.source === 'pm2').length;
  const dockerCount = managed.filter(p => p.source === 'docker').length;
  const info = [
    `${running} running`,
    pm2Count > 0 ? `${pm2Count} pm2` : null,
    dockerCount > 0 ? `${dockerCount} docker` : null,
    hasRuntime ? `${withRuntime} with runtime` : null,
  ].filter(Boolean).join(' · ');
  const rows = Math.max(0, h - 1);
  const visible = managed.slice(0, managed.length > rows ? Math.max(0, rows - 1) : rows);
  const now = Date.now();

  return (
    <Panel title="Managed" hotkey="R" info={managed.length > 0 ? info : undefined} accent={ACCENT.runtime} width={width} height={height}>
      {managed.length === 0 ? (
        <>
          <Text color={MUTED} wrap="truncate">No managed processes.</Text>
          <Text color={MUTED} wrap="truncate">{'Start one with: mw start <file> [--detach]'}</Text>
          <Text color={MUTED} wrap="truncate">PM2 apps and Docker containers appear here automatically.</Text>
        </>
      ) : (
        <>
          <Text color={MUTED} wrap="truncate">{header}</Text>
          {visible.map((p) => {
            const usage = usageOf(p);
            const rt = runtimeOf(p);
            const badge = BADGE[p.status];
            // PM2 apps and containers: the app name with a dim source tag
            // instead of the long prefix.
            const tag = sourceTag(p.source);
            const short = baseName(p.name);
            const label = (p.instances ?? 1) > 1 ? `${short} ×${p.instances}` : short;
            const heapKnown = rt !== null && rt.heapTotal > 0;
            const heapPct = rt && heapKnown ? (rt.heapUsed / rt.heapTotal) * 100 : 0;
            return (
              <Text key={p.name} wrap="truncate">
                {cols.map((c, i) => {
                  const sep = i > 0 ? ' ' : '';
                  switch (c.key) {
                    case 'name':
                      // The tag is dropped in a narrow panel: the name matters more,
                      // and the panel header already counts each source.
                      if (tag && c.width - 2 - (tag.length + 1) >= MIN_TAGGED_NAME) {
                        const nameW = c.width - 2 - (tag.length + 1); // badge + space, " <tag>"
                        return <Text key={c.key}><Text color={badge.color}>{badge.glyph}</Text> <Text bold>{fitEnd(label, nameW)}</Text><Text color={MUTED}> {tag}</Text></Text>;
                      }
                      return <Text key={c.key}><Text color={badge.color}>{badge.glyph}</Text> <Text bold>{fitEnd(label, c.width - 2)}</Text></Text>;
                    case 'pid':
                      return <Text key={c.key} color={MUTED}>{sep}{padStartTo(p.pid !== null ? String(p.pid) : '-', c.width)}</Text>;
                    case 'cpu':
                      return <Text key={c.key}>{sep}{padStartTo(usage && p.status === 'running' ? usage.cpu.toFixed(1) : '-', c.width)}</Text>;
                    case 'mem':
                      return <Text key={c.key}>{sep}{padStartTo(usage && p.status === 'running' ? formatBytesCompact(usage.memory) : '-', c.width)}</Text>;
                    case 'uptime': {
                      const up = p.status === 'running' && p.startedAt !== null
                        ? formatUptime(Math.floor((now - p.startedAt) / 1000)).split(' ').slice(0, 2).join(' ')
                        : '-';
                      return <Text key={c.key} color={MUTED}>{sep}{padStartTo(up, c.width)}</Text>;
                    }
                    case 'rst':
                      return <Text key={c.key} color={p.restarts > 0 ? 'yellow' : MUTED}>{sep}{padStartTo(String(p.restarts), c.width)}</Text>;
                    default:
                      return null;
                  }
                })}
                {meterW > 0 && (
                  <Text>
                    {' '}
                    {heapKnown && rt ? <Meter percent={heapPct} width={meterW} /> : <Text color={MUTED}>{fitEnd(rt ? 'total n/a' : '', meterW)}</Text>}
                  </Text>
                )}
                {showHeapText && (
                  <Text>
                    {' '}
                    {padStartTo(rt ? (heapKnown ? `${formatBytesCompact(rt.heapUsed)}/${formatBytesCompact(rt.heapTotal)}` : formatBytesCompact(rt.heapUsed)) : '', HEAP_TEXT_W)}
                  </Text>
                )}
                {showLag && (
                  <Text>
                    {' '}
                    <Text color={rt?.lag != null ? lagColor(rt.lag) : MUTED}>{padStartTo(rt?.lag != null ? `${Math.round(rt.lag)}ms` : '', LAG_W)}</Text>
                  </Text>
                )}
              </Text>
            );
          })}
          {visible.length < managed.length && <Text color={MUTED}>+{managed.length - visible.length} more</Text>}
        </>
      )}
    </Panel>
  );
});
