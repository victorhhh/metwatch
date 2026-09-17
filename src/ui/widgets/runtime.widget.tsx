// ---------------------------------------------------------------------------
// Runtime Widget
//
//   ┌─ Runtime [R] ─────────────────────────── 2 inspected ─┐
//   │ NAME       HEAP                         RSS    LAG  GC │
//   │ api        ████░░░░   17M/48M  36%     122M   14ms   3 │
//   │ jobs       ██████░░    9M/14M  64%     112M    2ms   0 │
//   └───────────────────────────────────────────────────────┘
//
// One row per inspected managed process; columns drop from the right when
// the panel is narrow.
// ---------------------------------------------------------------------------

import React, { useState, useEffect } from 'react';
import { Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getAllRuntimeMetrics } from '../../core/state-manager.ts';
import type { RuntimeMetrics } from '../../types/metrics.types.ts';
import { fitEnd, formatBytesCompact } from '../../utils/formatters.ts';
import { ACCENT, MUTED, lagColor } from '../theme.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { Meter } from '../components/charts.tsx';

interface Props { width: number; height: number }

const NAME_W = 10;
const HEAP_TEXT_W = 11; // "4.0M/39.6M" right-aligned
const PCT_W = 4;
const RSS_W = 6;
const LAG_W = 7;
const GC_W = 5;

export const RuntimePanel = React.memo(function RuntimePanel({ width, height }: Props): React.ReactElement {
  const [all, setAll] = useState<RuntimeMetrics[]>(getAllRuntimeMetrics);

  useEffect(() => {
    const refresh = (): void => setAll(getAllRuntimeMetrics());
    const unsubs = [
      bus.on('metrics:runtime:updated', refresh),
      bus.on('managed:stopped', refresh),
      bus.on('managed:crashed', refresh),
    ];
    return () => { for (const u of unsubs) u(); };
  }, []);

  const w = innerWidth(width);
  const h = innerHeight(height);

  // Base: name + " " + meter(>=4) + " " + pct. Optional columns are added in
  // priority order while they still leave room for a 4-cell meter.
  const MIN_METER = 4;
  let used = NAME_W + 1 + MIN_METER + 1 + PCT_W;
  const take = (cols: number): boolean => {
    if (used + cols > w) return false;
    used += cols;
    return true;
  };
  const showLag  = take(1 + LAG_W);
  const showHeap = take(1 + HEAP_TEXT_W);
  const showRss  = take(1 + RSS_W);
  const showGc   = take(1 + GC_W);
  const meterW = Math.max(MIN_METER, MIN_METER + (w - used));

  let body: React.ReactNode;
  if (all.length === 0) {
    body = (
      <>
        <Text color={MUTED} wrap="truncate">No runtime data yet.</Text>
        <Text color={MUTED} wrap="truncate">Start Node/Bun scripts with --inspect</Text>
        <Text color={MUTED} wrap="truncate">or set "inspect": true in the config.</Text>
      </>
    );
  } else {
    const rows = Math.max(0, h - 1);
    const visible = all.slice(0, all.length > rows ? Math.max(0, rows - 1) : rows);
    const header =
      'NAME'.padEnd(NAME_W) + ' ' +
      'HEAP'.padEnd(meterW + (showHeap ? 1 + HEAP_TEXT_W : 0) + 1 + PCT_W) +
      (showRss ? ' ' + 'RSS'.padStart(RSS_W) : '') +
      (showLag ? ' ' + 'LAG'.padStart(LAG_W) : '') +
      (showGc  ? ' ' + 'GC'.padStart(GC_W) : '');

    body = (
      <>
        <Text color={MUTED} wrap="truncate">{header}</Text>
        {visible.map((m) => {
          const known = m.heapTotal > 0;
          const heapPct = known ? (m.heapUsed / m.heapTotal) * 100 : 0;
          const heapText = known ? `${formatBytesCompact(m.heapUsed)}/${formatBytesCompact(m.heapTotal)}` : formatBytesCompact(m.heapUsed);
          return (
            <Text key={m.managedId} wrap="truncate">
              <Text bold>{fitEnd(m.managedId, NAME_W)} </Text>
              {known ? <Meter percent={heapPct} width={meterW} /> : <Text color={MUTED}>{fitEnd('total n/a', meterW)}</Text>}
              {showHeap && <Text> {heapText.padStart(HEAP_TEXT_W)}</Text>}
              <Text> {(known ? `${Math.round(heapPct)}%` : '—').padStart(PCT_W)}</Text>
              {showRss && <Text> {formatBytesCompact(m.rss).padStart(RSS_W)}</Text>}
              {showLag && (
                <Text>
                  {' '}<Text color={lagColor(m.eventLoopLag)}>{`${Math.round(m.eventLoopLag)}ms`.padStart(LAG_W)}</Text>
                </Text>
              )}
              {showGc && <Text> {String(m.gc.count).padStart(GC_W)}</Text>}
            </Text>
          );
        })}
        {visible.length < all.length && <Text color={MUTED}>+{all.length - visible.length} more</Text>}
      </>
    );
  }

  return (
    <Panel
      title="Runtime"
      hotkey="R"
      info={all.length > 0 ? `${all.length} inspected` : undefined}
      accent={ACCENT.runtime}
      width={width}
      height={height}
    >
      {body}
    </Panel>
  );
});
