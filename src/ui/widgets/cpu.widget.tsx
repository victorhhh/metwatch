// ---------------------------------------------------------------------------
// CPU Widget
//
//   ╭─ CPU ─────────────────────── AMD Ryzen 7 5700G ─╮
//   │ Total ██████░░░░░░░ 34%  ▂▃▅▃▂▁▂▃▅▆▅▃           │  meter + history
//   │  0 ████░  22%   1 ██░░░  12%   2 █████  51%     │  per-core grid
//   ╰─────────────────────────────────────────────────╯
//
// Cores are laid out in as many columns as needed to fit the panel height.
// As cells get narrower the grid degrades from meters to compact cells
// ("15▆ 99%") to bare blocks, whose height and status color encode load.
// Load is never color-only: meters and compact cells show the percent, and
// block height carries the value.
// ---------------------------------------------------------------------------

import React, { useState, useEffect, useRef } from 'react';
import { Box, Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getCpuMetrics, getProcesses } from '../../core/state-manager.ts';
import type { CpuMetrics } from '../../types/metrics.types.ts';
import { ACCENT, MUTED, statusColor } from '../theme.ts';
import { coreGrid } from '../layout.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { Meter, sparkString } from '../components/charts.tsx';
import { RingBuffer } from '../components/ring-buffer.ts';

const HISTORY = 240;
const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

function pct(n: number): string {
  return `${Math.round(n)}%`.padStart(4);
}

interface Props { width: number; height: number }

export const CpuPanel = React.memo(function CpuPanel({ width, height }: Props): React.ReactElement {
  const [metrics, setMetrics] = useState<CpuMetrics | null>(getCpuMetrics);
  const history = useRef(new RingBuffer(HISTORY));

  useEffect(() => bus.on('metrics:cpu:updated', (m) => {
    history.current.push(m.usage);
    setMetrics(m);
  }), []);

  const w = innerWidth(width);
  const h = innerHeight(height);

  let body: React.ReactNode;
  if (metrics === null) {
    body = <Text color={MUTED}>Collecting…</Text>;
  } else {
    // Total line: "Total " + meter + " 34%" + "  " + history
    const meterW = Math.max(6, Math.min(24, Math.floor((w - 11) * 0.45)));
    const sparkW = Math.max(0, w - 6 - meterW - 4 - 2);
    const grid = coreGrid(metrics.cores.length, w, Math.max(1, h - 1));

    const coreRows: React.ReactNode[] = [];
    if (grid.mode === 'meters') {
      const cellMeter = grid.cellWidth - 8; // "15 " + meter + " 99%"; 100% borrows one cell of the meter
      for (let r = 0; r < grid.rows; r++) {
        const cells = metrics.cores.slice(r * grid.columns, (r + 1) * grid.columns);
        coreRows.push(
          <Box key={r} gap={1}>
            {cells.map(core => (
              <Text key={core.index}>
                <Text color={MUTED}>{String(core.index).padStart(2)} </Text>
                <Meter percent={core.usage} width={Math.round(core.usage) >= 100 ? cellMeter - 1 : cellMeter} />
                <Text>{Math.round(core.usage) >= 100 ? ' 100%' : pct(core.usage)}</Text>
              </Text>
            ))}
          </Box>,
        );
      }
    } else if (grid.mode === 'compact') {
      for (let r = 0; r < grid.rows; r++) {
        const cells = metrics.cores.slice(r * grid.columns, (r + 1) * grid.columns);
        coreRows.push(
          <Box key={r} gap={1}>
            {cells.map(core => (
              <Text key={core.index}>
                <Text color={MUTED}>{String(core.index).padStart(2)}</Text>
                <Text color={statusColor(core.usage)}>{BLOCKS[Math.min(7, Math.floor((core.usage / 100) * 8))]}</Text>
                <Text>{`${Math.round(core.usage)}%`.padStart(Math.max(4, grid.cellWidth - 3))}</Text>
              </Text>
            ))}
          </Box>,
        );
      }
    } else {
      for (let r = 0; r < grid.rows; r++) {
        const cells = metrics.cores.slice(r * grid.columns, (r + 1) * grid.columns);
        coreRows.push(
          <Text key={r} wrap="truncate">
            {cells.map((core, i) => (
              <Text key={core.index} color={statusColor(core.usage)}>
                {BLOCKS[Math.min(7, Math.floor((core.usage / 100) * 8))]}{i < cells.length - 1 ? ' ' : ''}
              </Text>
            ))}
          </Text>,
        );
      }
    }
    const hidden = Math.max(0, grid.rows - (h - 1));
    // Spare rows below the grid show the busiest processes (from the process poll).
    const spare = Math.max(0, h - 1 - grid.rows);
    const busiest = spare > 0 ? [...getProcesses()].sort((a, b) => b.cpu - a.cpu).filter(p => p.cpu > 0).slice(0, 4) : [];

    body = (
      <>
        <Text wrap="truncate">
          <Text bold>Total </Text>
          <Meter percent={metrics.usage} width={meterW} />
          <Text bold>{pct(metrics.usage)}</Text>
          {sparkW > 4 && <Text color={ACCENT.cpu}>  {sparkString(history.current.last(sparkW), sparkW, 100)}</Text>}
        </Text>
        {coreRows.slice(0, hidden > 0 ? h - 2 : h - 1)}
        {hidden > 0 && <Text color={MUTED}>+{hidden + 1} rows of cores hidden</Text>}
        {busiest.length > 0 && (
          <Text wrap="truncate">
            <Text color={MUTED}>top </Text>
            {busiest.map((p, i) => (
              <Text key={p.pid}>{i > 0 ? <Text color={MUTED}> · </Text> : null}{p.name} <Text color={MUTED}>{p.cpu.toFixed(1)}%</Text></Text>
            ))}
          </Text>
        )}
      </>
    );
  }

  return (
    <Panel
      title="CPU"
      info={metrics
        ? metrics.loadAvg
          ? `load ${metrics.loadAvg.map(n => n.toFixed(2)).join(' ')} · ${metrics.model}`
          : `${metrics.model} · ${metrics.coreCount} threads`
        : undefined}
      accent={ACCENT.cpu}
      width={width}
      height={height}
    >
      {body}
    </Panel>
  );
});
