// ---------------------------------------------------------------------------
// Process Table Widget
//
//   ╭─ Processes [p] ─────────────────────────────────────────── 1–18 of 94 ─╮
//   │  ALL   WATCHED   sort CPU   filter /node                                │
//   │     PID  CPU%▼            MEM  MEM%  THR STATUS       NAME              │
//   │       —     —               —     —    — ■ stopped    worker  bun …    │
//   │   43596  23.1 ━━────────  918M   2.9   31 ● running    api  node        │
//   ╰────────────────────────────────────────────────────────────────────────╯
//
// Managed processes are matched by PID (the OS process is "node"/"bun", the
// managed name is e.g. "api"). Managed apps that aren't running have no OS
// process, so they get a row of their own, pinned on top: that is where they
// are started again. Selection follows the process (by PID), not
// the row index, so the cursor doesn't jump when the list re-sorts; for a
// managed app it follows the app across stops and restarts. Keyboard input is only
// handled while `active` (focused and no modal open in App).
// ---------------------------------------------------------------------------

import React, { useState, useEffect, useRef } from 'react';
import { Box, Text, useInput } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getProcesses } from '../../core/state-manager.ts';
import type { ProcessInfo, ProcessList, ProcessViewMode, ProcessSortKey } from '../../types/process.types.ts';
import type { ResolvedConfig } from '../../types/config.types.ts';
import type { ManagedProcess } from '../../types/managed-process.types.ts';
import { fitEnd, formatBytesCompact, padStartTo } from '../../utils/formatters.ts';
import { ACCENT, MUTED, type InkColor } from '../theme.ts';
import { processColumns, type ProcessColumn } from '../layout.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { Meter } from '../components/charts.tsx';
import { STATUS_BADGE } from './process-detail.widget.tsx';
import { isAppActionKey, notManagedMessage, removeRefusal, requestAppAction, type FlashTone } from '../app-actions.ts';

export type { FlashTone };

interface Props {
  config:         ResolvedConfig;
  width:          number;
  height:         number;
  focused:        boolean;
  /** Keyboard handling enabled (focused and no modal open) */
  active:         boolean;
  filter:         string;
  /** Live lookup of the managed process running with this PID, if any */
  findManaged:    (pid: number) => ManagedProcess | undefined;
  /** Every managed app, running or not (read on each render: its figures change) */
  getManaged:     () => ManagedProcess[];
  onKillRequest:  (proc: ProcessInfo) => void;
  /** Enter: open the detail view for the selected process */
  onOpen:         (proc: ProcessInfo, managedName: string | undefined) => void;
  onFlash:        (text: string, tone: FlashTone) => void;
  /** D: ask before taking a managed app off the list */
  onRemoveRequest: (name: string) => void;
  /** The managed app under the cursor changed (drives the key hints) */
  onSelectApp:    (name: string | null) => void;
}

const SORT_ORDER: ProcessSortKey[] = ['cpu', 'memory', 'name', 'pid'];
const SORT_LABEL: Record<ProcessSortKey, string> = { cpu: 'CPU', memory: 'MEM', name: 'NAME', pid: 'PID' };
const SORT_COLUMN: Record<ProcessSortKey, ProcessColumn['key']> = { cpu: 'cpu', memory: 'memory', name: 'name', pid: 'pid' };

const MANAGED_BADGE = STATUS_BADGE;

/** Filter by view mode + text, then sort. Exported for tests. */
export function selectRows(
  raw: ProcessList,
  opts: {
    mode: ProcessViewMode; sort: ProcessSortKey; filter: string; watched: string[];
    /** Managed name by PID: always part of the watched view, and filterable by name */
    managed: ReadonlyMap<number, string>;
  },
): ProcessList {
  const text = opts.filter.trim().toLowerCase();
  const watched = opts.watched.map(w => w.toLowerCase());

  const rows = raw.filter((p) => {
    const name = p.name.toLowerCase();
    const managedName = opts.managed.get(p.pid)?.toLowerCase();
    if (opts.mode === 'watched' && managedName === undefined && !watched.some(w => name.includes(w))) {
      return false;
    }
    if (text === '') return true;
    return name.includes(text)
      || (managedName?.includes(text) ?? false)
      || p.command.toLowerCase().includes(text)
      || String(p.pid).startsWith(text);
  });

  return rows.sort((a, b) => {
    switch (opts.sort) {
      case 'cpu':    return b.cpu - a.cpu || b.memory - a.memory;
      case 'memory': return b.memory - a.memory;
      case 'name':   return a.name.localeCompare(b.name) || a.pid - b.pid;
      case 'pid':    return a.pid - b.pid;
    }
  });
}

/**
 * Rows for managed apps with no process in the OS list: stopped or crashed
 * ones, and containers whose processes live inside a VM. They get negative
 * PIDs, which never reach the OS. Exported for tests.
 */
export function rowsWithoutProcess(apps: ManagedProcess[], raw: ProcessList): Array<{ row: ProcessInfo; app: ManagedProcess }> {
  const alive = new Set(raw.map(p => p.pid));
  return apps.flatMap((app, i) => {
    const pids = app.pids ?? (app.pid !== null ? [app.pid] : []);
    if (app.status !== 'stopped' && pids.some(pid => alive.has(pid))) return [];
    const row: ProcessInfo = {
      pid: -(i + 1), name: app.name, command: [app.command, ...app.args].join(' ').trim(),
      cpu: app.runtime?.cpuPercent ?? 0, memory: app.runtime?.memoryBytes ?? 0, memoryPercent: 0,
      status: app.status === 'running' ? 'running' : 'stopped', startedAt: app.startedAt, ppid: null, user: '', threads: 0, handles: 0,
    };
    return [{ row, app }];
  });
}

/** Process CPU% is a share of the whole machine, so lower thresholds than system load. */
function cpuColor(cpu: number): InkColor | undefined {
  if (cpu >= 50) return 'red';
  if (cpu >= 20) return 'yellow';
  return undefined;
}

function cell(text: string, col: ProcessColumn): string {
  return col.align === 'right' ? padStartTo(text, col.width) : fitEnd(text, col.width);
}

export const ProcessTablePanel = React.memo(function ProcessTablePanel(props: Props): React.ReactElement {
  const { config, width, height, focused, active, filter, findManaged, getManaged, onKillRequest, onOpen, onFlash, onRemoveRequest, onSelectApp } = props;
  const managedApps = getManaged();
  const hasManaged = managedApps.length > 0;

  const [mode, setMode]     = useState<ProcessViewMode>('all');
  const [sort, setSort]     = useState<ProcessSortKey>('cpu');
  const [raw, setRaw]       = useState<ProcessList>(getProcesses);
  const [selection, setSelection] = useState<{ pid: number; app: string | undefined } | null>(null);
  const [, setTick]         = useState(0);
  const scrollTop = useRef(0);

  useEffect(() => {
    const unsubs = [
      bus.on('processes:updated', setRaw),
      // Managed status changes don't change the process list, but do change badges.
      bus.on('managed:started',   () => setTick(t => t + 1)),
      bus.on('managed:stopped',   () => setTick(t => t + 1)),
      bus.on('managed:crashed',   () => setTick(t => t + 1)),
      bus.on('managed:restarted', () => setTick(t => t + 1)),
      bus.on('managed:removed',   () => setTick(t => t + 1)),
    ];
    return () => { for (const u of unsubs) u(); };
  }, []);

  const managedByPid = new Map<number, ManagedProcess>();
  if (hasManaged) {
    for (const p of raw) {
      const m = findManaged(p.pid);
      if (m) managedByPid.set(p.pid, m);
    }
  }
  // Before the first poll there is nothing to compare against yet.
  const extra = raw.length > 0 ? rowsWithoutProcess(managedApps, raw) : [];
  for (const { row, app } of extra) managedByPid.set(row.pid, app);
  const select = (list: ProcessList, by: ProcessSortKey): ProcessList => selectRows(list, {
    mode, sort: by, filter,
    watched: config.watchedProcesses.map(w => w.name),
    managed: new Map([...managedByPid].map(([pid, m]) => [pid, m.name])),
  });
  const isUp = (app: ManagedProcess): boolean => app.status === 'running';
  const rows = [
    ...select(extra.filter(e => !isUp(e.app)).map(e => e.row), 'name'),
    ...select([...raw, ...extra.filter(e => isUp(e.app)).map(e => e.row)], sort),
  ];

  const w = innerWidth(width);
  const h = innerHeight(height);
  const bodyRows = Math.max(1, h - 2); // toolbar + header

  const byPid = selection === null ? -1 : rows.findIndex(p => p.pid === selection.pid && managedByPid.get(p.pid)?.name === selection.app);
  const found = byPid === -1 && selection?.app !== undefined
    ? rows.findIndex(p => managedByPid.get(p.pid)?.name === selection.app)
    : byPid;
  const selectedIdx = rows.length === 0 ? -1 : found === -1 ? 0 : found;
  const selected = selectedIdx >= 0 ? rows[selectedIdx] : undefined;
  const selectedApp = selected ? managedByPid.get(selected.pid) : undefined;
  const selectedAppName = selectedApp?.name ?? null;
  useEffect(() => { onSelectApp(selectedAppName); }, [selectedAppName, onSelectApp]);

  // Keep the selection inside the viewport, scrolling as little as possible.
  if (selectedIdx >= 0) {
    if (selectedIdx < scrollTop.current) scrollTop.current = selectedIdx;
    if (selectedIdx >= scrollTop.current + bodyRows) scrollTop.current = selectedIdx - bodyRows + 1;
  }
  scrollTop.current = Math.max(0, Math.min(scrollTop.current, Math.max(0, rows.length - bodyRows)));
  const visible = rows.slice(scrollTop.current, scrollTop.current + bodyRows);

  const moveTo = (idx: number): void => {
    if (rows.length === 0) return;
    const clamped = Math.max(0, Math.min(rows.length - 1, idx));
    const pid = rows[clamped]!.pid;
    setSelection({ pid, app: managedByPid.get(pid)?.name });
  };

  useInput((input, key) => {
    if (!active) return;
    const idx = Math.max(0, selectedIdx);

    if (key.upArrow   || input === 'k') return moveTo(idx - 1);
    if (key.downArrow || input === 'j') return moveTo(idx + 1);
    if (key.pageUp)   return moveTo(idx - bodyRows);
    if (key.pageDown) return moveTo(idx + bodyRows);
    if (input === 'g' || (key as { home?: boolean }).home) return moveTo(0);
    if (input === 'G' || (key as { end?: boolean }).end)   return moveTo(rows.length - 1);

    if (input === 'a') return setMode('all');
    if (input === 'f') return setMode('watched');
    if (input === 'c') return setSort('cpu');
    if (input === 'm') return setSort('memory');
    if (input === 'o') return setSort(s => SORT_ORDER[(SORT_ORDER.indexOf(s) + 1) % SORT_ORDER.length]!);

    if (!selected) return;
    if (input === 'K') {
      if (selected.pid < 0) return onFlash(`${selected.name} has no process to kill here`, 'info');
      return onKillRequest(selected);
    }
    if (key.return) return onOpen(selected, selectedApp?.name);
    if (!isAppActionKey(input) && input !== 'D') return;
    if (!selectedApp) return onFlash(notManagedMessage(selected.name, selected.pid), 'error');
    // Keep the cursor on this app while it stops, starts or gets a new PID.
    setSelection({ pid: selected.pid, app: selectedApp.name });
    if (input === 'D') {
      const refusal = removeRefusal(selectedApp.name);
      return refusal ? onFlash(refusal, 'info') : onRemoveRequest(selectedApp.name);
    }
    const { text, tone } = requestAppAction(input, selectedApp);
    onFlash(text, tone);
  });

  const columns = processColumns(w, {
    showUser:   raw.some(p => p.user !== ''),
    showStatus: hasManaged,
  });
  const sortCol = SORT_COLUMN[sort];

  const header = (
    <Text wrap="truncate">
      {columns.map((c, i) => {
        const label = c.key === sortCol ? `${c.label}${sort === 'name' || sort === 'pid' ? '▲' : '▼'}` : c.label;
        return (
          <Text key={c.key} color={c.key === sortCol ? ACCENT.processes : MUTED} bold={c.key === sortCol}>
            {i > 0 ? ' ' : ''}{cell(label, c)}
          </Text>
        );
      })}
    </Text>
  );

  const renderRow = (p: ProcessInfo, isSelected: boolean): React.ReactElement => {
    // Inverted greys would leave the cursor row in patches.
    const dim = isSelected && focused ? undefined : MUTED;
    const managed = managedByPid.get(p.pid);
    // No OS process: only the figures the app itself reports, if any.
    const down = p.pid < 0 && (managed?.status !== 'running' || managed.runtime?.memoryBytes === undefined);
    const noPid = p.pid < 0;
    return (
      <Text key={p.pid} wrap="truncate" inverse={isSelected && focused} bold={isSelected}>
        {columns.map((c, i) => {
          const sep = i > 0 ? ' ' : '';
          switch (c.key) {
            case 'pid':
              return <Text key={c.key} color={dim}>{sep}{cell(noPid ? '—' : String(p.pid), c)}</Text>;
            case 'name': {
              // Managed: "api  node args…"; otherwise "node  args…" (extra text dimmed)
              const label = managed ? managed.name : p.name;
              const command = p.command !== p.name ? p.command : '';
              const extra = (managed && !noPid ? `${p.name} ${command}` : command).trim();
              const labelText = fitEnd(label, Math.min(c.width, label.length));
              const rest = c.width - labelText.length;
              const extraText = extra !== '' && rest > 3 ? `  ${fitEnd(extra, rest - 2)}` : ''.padEnd(rest);
              return (
                <Text key={c.key}>
                  {sep}<Text color={managed ? ACCENT.processes : undefined} bold={managed !== undefined}>{labelText}</Text>
                  <Text color={dim}>{extraText}</Text>
                </Text>
              );
            }
            case 'cpu':
              return <Text key={c.key} color={down ? dim : cpuColor(p.cpu)}>{sep}{cell(down ? '—' : p.cpu.toFixed(1), c)}</Text>;
            case 'cpuBar':
              // Same thresholds as the number beside it; nothing to draw when it isn't running.
              return <Text key={c.key}>{sep}{down ? ''.padEnd(c.width) : <Meter percent={p.cpu} width={c.width} color={cpuColor(p.cpu) ?? 'green'} />}</Text>;
            case 'memory':
              return <Text key={c.key} color={down ? dim : undefined}>{sep}{cell(down ? '—' : formatBytesCompact(p.memory), c)}</Text>;
            case 'memoryPercent':
              return <Text key={c.key} color={noPid ? dim : undefined}>{sep}{cell(noPid ? '—' : p.memoryPercent.toFixed(1), c)}</Text>;
            case 'threads':
              return <Text key={c.key} color={dim}>{sep}{cell(p.threads > 0 ? String(p.threads) : '—', c)}</Text>;
            case 'user':
              return <Text key={c.key} color={dim}>{sep}{cell(p.user || '—', c)}</Text>;
            case 'status': {
              if (!managed) return <Text key={c.key}>{sep}{''.padEnd(c.width)}</Text>;
              const badge = MANAGED_BADGE[managed.status] ?? { glyph: '◆', color: 'white' as InkColor };
              const text = `${managed.status}${managed.restarts > 0 ? ` x${managed.restarts}` : ''}`;
              return (
                <Text key={c.key}>
                  {sep}<Text color={badge.color}>{badge.glyph}</Text> {fitEnd(text, c.width - 2)}
                </Text>
              );
            }
          }
        })}
      </Text>
    );
  };

  const tab = (label: string, on: boolean): React.ReactElement => (
    <Text inverse={on} color={on ? ACCENT.processes : MUTED} bold={on}> {label} </Text>
  );

  const range = rows.length === 0
    ? '0 processes'
    : `${scrollTop.current + 1}–${scrollTop.current + visible.length} of ${rows.length}`;

  return (
    <Panel title="Processes" hotkey="p" info={range} accent={ACCENT.processes} width={width} height={height} focused={focused}>
      <Box width={w} gap={1}>
        {tab('ALL', mode === 'all')}
        {tab('WATCHED', mode === 'watched')}
        <Text color={MUTED}> sort <Text color="white" bold>{SORT_LABEL[sort]}</Text></Text>
        {filter !== '' && <Text color={MUTED}> filter <Text color="white" bold>/{filter}</Text></Text>}
      </Box>
      {header}
      {rows.length === 0 ? (
        <Text color={MUTED}>
          {raw.length === 0
            ? 'Collecting processes…'
            : mode === 'watched' && filter === ''
              ? 'No watched processes running. Add names to "watchedProcesses" in metwatch.config.json.'
              : `No processes match "${filter}".`}
        </Text>
      ) : (
        visible.map((p, i) => renderRow(p, scrollTop.current + i === selectedIdx))
      )}
    </Panel>
  );
});
