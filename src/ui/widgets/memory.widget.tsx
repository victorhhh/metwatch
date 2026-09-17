// ---------------------------------------------------------------------------
// Memory Widget
//
//   ╭─ Memory ──────────── 31.3 GB ─╮
//   │ RAM  ████████████░░░░░   71%  │
//   │ used 22.1G  avail 9.2G        │
//   │ Swap ██░░░░░░░░░░░░░░░    8%  │  (only when swap exists)
//   │ ▁▂▂▃▃▃▃▄▄▅▅▅▅▅▅▆▆▆▆▆▆▆▆▆▆▆▆▆▆ │  RAM % history, fills spare rows
//   ╰───────────────────────────────╯
// ---------------------------------------------------------------------------

import React, { useState, useEffect, useRef } from 'react';
import { Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getMemoryMetrics, getProcesses } from '../../core/state-manager.ts';
import type { MemoryMetrics } from '../../types/metrics.types.ts';
import { formatBytes, formatBytesCompact } from '../../utils/formatters.ts';
import { ACCENT, MUTED } from '../theme.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { AreaChart, Meter } from '../components/charts.tsx';
import { RingBuffer } from '../components/ring-buffer.ts';

const HISTORY = 240;

interface Props { width: number; height: number }

function MeterLine({ label, percent, width }: { label: string; percent: number; width: number }): React.ReactElement {
  const meterW = Math.max(4, width - 5 - 5);
  return (
    <Text wrap="truncate">
      <Text bold>{label.padEnd(5)}</Text>
      <Meter percent={percent} width={meterW} />
      <Text bold>{`${Math.round(percent)}%`.padStart(5)}</Text>
    </Text>
  );
}

export const MemoryPanel = React.memo(function MemoryPanel({ width, height }: Props): React.ReactElement {
  const [metrics, setMetrics] = useState<MemoryMetrics | null>(getMemoryMetrics);
  const history = useRef(new RingBuffer(HISTORY));

  useEffect(() => bus.on('metrics:memory:updated', (m) => {
    history.current.push(m.percent);
    setMetrics(m);
  }), []);

  const w = innerWidth(width);
  const h = innerHeight(height);

  let body: React.ReactNode = <Text color={MUTED}>Collecting…</Text>;
  if (metrics !== null) {
    const hasSwap = metrics.swapTotal > 0;
    const swapPct = hasSwap ? (metrics.swapUsed / metrics.swapTotal) * 100 : 0;
    const detail = [
      `used ${formatBytesCompact(metrics.used)}`,
      `avail ${formatBytesCompact(metrics.free)}`,
      ...(metrics.cached > 0 ? [`cache ${formatBytesCompact(metrics.cached)}`] : []),
    ].join('  ');
    // Top consumers take a line only when the history chart keeps >= 3 rows.
    const top = [...getProcesses()].sort((a, b) => b.memory - a.memory).slice(0, 4);
    const showTop = top.length > 0 && h - (2 + (hasSwap ? 1 : 0)) >= 4;
    const textRows = 2 + (hasSwap ? 1 : 0) + (showTop ? 1 : 0);
    const chartRows = Math.max(0, h - textRows);

    body = (
      <>
        <MeterLine label="RAM" percent={metrics.percent} width={w} />
        <Text wrap="truncate" color={MUTED}>{detail}</Text>
        {hasSwap && <MeterLine label="Swap" percent={swapPct} width={w} />}
        {showTop && (
          <Text wrap="truncate">
            <Text color={MUTED}>top </Text>
            {top.map((p, i) => (
              <Text key={p.pid}>{i > 0 ? <Text color={MUTED}> · </Text> : null}{p.name} <Text color={MUTED}>{formatBytesCompact(p.memory)}</Text></Text>
            ))}
          </Text>
        )}
        {chartRows > 0 && (
          <AreaChart values={history.current.last(w)} width={w} height={chartRows} max={100} color={ACCENT.memory} />
        )}
      </>
    );
  }

  return (
    <Panel title="Memory" info={metrics ? formatBytes(metrics.total) : undefined} accent={ACCENT.memory} width={width} height={height}>
      {body}
    </Panel>
  );
});
