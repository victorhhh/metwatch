// ---------------------------------------------------------------------------
// Logs Widget
//
//   ╭─ Logs [l] ───────────────────────────── all ←→ · following ─╮
//   │ 14:02:11 api  │ listening on :3000                           │
//   │ 14:02:12 jobs │ ! connection refused                          │
//   ╰──────────────────────────────────────────────────────────────╯
//
// Keys while focused: ↑↓ / PgUp PgDn scroll (pauses following), End or G
// resumes following, ←/→ cycle the source filter (all → each process).
// Incoming lines are batched (FLUSH_INTERVAL_MS) so a chatty process can't
// force a re-render per line.
// ---------------------------------------------------------------------------

import React, { useState, useEffect, useRef } from 'react';
import { Text, useInput } from 'ink';
import { bus } from '../../core/event-bus.ts';
import type { LogManagerHandle } from '../../core/log-manager.ts';
import { fitEnd } from '../../utils/formatters.ts';
import { ACCENT, MUTED, categoricalColor, type InkColor } from '../theme.ts';
import { Panel, innerHeight } from '../components/panel.tsx';

const MAX_LINES = 1000;
const FLUSH_INTERVAL_MS = 100;

interface Props {
  logManager: LogManagerHandle;
  /** Managed process names, in config order (drives source colors) */
  sources:    string[];
  width:      number;
  height:     number;
  focused:    boolean;
  active:     boolean;
}

interface LogLine {
  id:        string;
  stream:    'stdout' | 'stderr';
  text:      string;
  timestamp: number;
  kind:      'log' | 'system';
  tone?:     'muted' | 'warning' | 'error';
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
}

export const LogsPanel = React.memo(function LogsPanel({ logManager, sources, width, height, focused, active }: Props): React.ReactElement {
  const [lines, setLines] = useState<LogLine[]>(() =>
    logManager.getAllLines().slice(-MAX_LINES).map(l => ({
      id: l.id, stream: l.stream, text: l.line, timestamp: l.timestamp, kind: 'log' as const,
    })));
  // 0 = following the tail; > 0 = paused this many lines above the tail
  const [scrollOffset, setScrollOffset] = useState(0);
  const [sourceIdx, setSourceIdx] = useState(0); // 0 = all
  const pending = useRef<LogLine[]>([]);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pausedRef = useRef(false);
  pausedRef.current = scrollOffset > 0;

  useEffect(() => {
    const push = (line: LogLine): void => {
      pending.current.push(line);
      if (flushTimer.current !== null) return;
      flushTimer.current = setTimeout(() => {
        flushTimer.current = null;
        const batch = pending.current;
        pending.current = [];
        setLines(prev => {
          const next = prev.concat(batch);
          return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
        });
        // Keep a paused view anchored on the same lines while new ones arrive.
        if (pausedRef.current) setScrollOffset(o => o + batch.length);
      }, FLUSH_INTERVAL_MS);
    };
    const system = (id: string, text: string, tone: LogLine['tone']): void =>
      push({ id, stream: 'stdout', text, timestamp: Date.now(), kind: 'system', tone });

    const unsubs = [
      bus.on('log:line', ({ id, stream, line, timestamp }) => push({ id, stream, text: line, timestamp, kind: 'log' })),
      bus.on('managed:started',   ({ id, pid }) => system(id, `started (pid ${pid})`, 'muted')),
      bus.on('managed:crashed',   ({ id, exitCode, restarts }) => system(id, `crashed (exit ${exitCode ?? '?'}), restart #${restarts} scheduled`, 'error')),
      bus.on('managed:restarted', ({ id, pid, restarts }) => system(id, `restarted (pid ${pid}, #${restarts})`, 'warning')),
      bus.on('managed:stopped',   ({ id }) => system(id, 'stopped', 'muted')),
    ];
    return () => {
      for (const u of unsubs) u();
      if (flushTimer.current !== null) clearTimeout(flushTimer.current);
    };
  }, []);

  const h = innerHeight(height);
  const source = sourceIdx === 0 ? null : sources[sourceIdx - 1] ?? null;
  const shown = source === null ? lines : lines.filter(l => l.id === source);
  const maxOffset = Math.max(0, shown.length - h);
  const offset = Math.min(scrollOffset, maxOffset);
  const start = Math.max(0, shown.length - h - offset);
  const visible = shown.slice(start, start + h);

  useInput((input, key) => {
    if (!active) return;
    if (key.upArrow || input === 'k') setScrollOffset(Math.min(maxOffset, offset + 1));
    if (key.downArrow || input === 'j') setScrollOffset(Math.max(0, offset - 1));
    if (key.pageUp)   setScrollOffset(Math.min(maxOffset, offset + h));
    if (key.pageDown) setScrollOffset(Math.max(0, offset - h));
    if (input === 'G' || (key as { end?: boolean }).end) setScrollOffset(0);
    if (input === 'g' || (key as { home?: boolean }).home) setScrollOffset(maxOffset);
    if (key.leftArrow || key.rightArrow) {
      const n = sources.length + 1;
      setSourceIdx(i => (i + (key.rightArrow ? 1 : n - 1)) % n);
      setScrollOffset(0);
    }
  });

  const showSource = sources.length > 1 && source === null;
  const sourceW = showSource ? Math.min(12, Math.max(...sources.map(s => s.length))) : 0;
  const colorOf = (id: string): InkColor => categoricalColor(Math.max(0, sources.indexOf(id)));
  const toneColor: Record<NonNullable<LogLine['tone']>, InkColor> = { muted: MUTED, warning: 'yellow', error: 'red' };

  const info = [
    sources.length > 1 ? `${source ?? 'all'} ←→` : null,
    offset > 0 ? `paused ↑${offset}` : 'following',
  ].filter(Boolean).join(' · ');

  return (
    <Panel title="Logs" hotkey="l" info={info} accent={ACCENT.logs} width={width} height={height} focused={focused}>
      {visible.length === 0 ? (
        <Text color={MUTED}>{sources.length === 0 ? 'No managed processes.' : 'Waiting for output…'}</Text>
      ) : (
        visible.map((line, i) => (
          <Text key={start + i} wrap="truncate">
            <Text color={MUTED}>{fmtTime(line.timestamp)} </Text>
            {showSource && <Text color={colorOf(line.id)}>{fitEnd(line.id, sourceW)} </Text>}
            {line.kind === 'system' ? (
              <Text color={toneColor[line.tone ?? 'muted']}>── {showSource ? '' : `${line.id} `}{line.text}</Text>
            ) : line.stream === 'stderr' ? (
              <Text><Text color="red" bold>! </Text>{line.text}</Text>
            ) : (
              <Text>{line.text}</Text>
            )}
          </Text>
        ))
      )}
    </Panel>
  );
});
