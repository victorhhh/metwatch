// ---------------------------------------------------------------------------
// Disk Widget
//
//   ┌─ Disk [d] ─────────── R 1.2 MB/s  W 30 KB/s ─┐
//   │ C:\   ██████████████░░   89%  826G / 930G      │
//   │ /home ████░░░░░░░░░░░░   23%  107G / 465G      │
//   └───────────────────────────────────────────────┘
//
// IO rates live in the title (they are aggregate, not per mount) and are
// omitted where the platform can't provide them.
// ---------------------------------------------------------------------------

import React, { useState, useEffect } from 'react';
import { Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getDiskMetrics } from '../../core/state-manager.ts';
import type { DiskMetrics } from '../../types/metrics.types.ts';
import { fitEnd, formatBytesCompact, formatRate } from '../../utils/formatters.ts';
import { ACCENT, MUTED } from '../theme.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { Meter } from '../components/charts.tsx';

interface Props { width: number; height: number }

export const DiskPanel = React.memo(function DiskPanel({ width, height }: Props): React.ReactElement {
  const [metrics, setMetrics] = useState<DiskMetrics | null>(getDiskMetrics);

  useEffect(() => bus.on('metrics:disk:updated', setMetrics), []);

  const w = innerWidth(width);
  const h = innerHeight(height);

  let body: React.ReactNode = <Text color={MUTED}>Collecting…</Text>;
  let info: string | undefined;

  if (metrics !== null) {
    if (metrics.io) {
      info = `R ${formatRate(metrics.io.readBytesPerSec)}  W ${formatRate(metrics.io.writeBytesPerSec)}`;
    } else if (metrics.ioSupported) {
      info = 'measuring IO…';
    }

    if (metrics.mounts.length === 0) {
      body = <Text color={MUTED}>No mounted filesystems.</Text>;
    } else {
      const labelW = Math.min(12, Math.max(...metrics.mounts.map(m => m.mount.length)));
      const sizes = metrics.mounts.map(m => `${formatBytesCompact(m.used)}/${formatBytesCompact(m.total)}`);
      const sizeW = Math.max(...sizes.map(s => s.length));
      // label + " " + meter + " 100%" + "  " + size
      const showSize = w - labelW - 1 - 5 - 2 - sizeW >= 6;
      const meterW = Math.max(3, w - labelW - 1 - 5 - (showSize ? 2 + sizeW : 0));
      const fits = metrics.mounts.length <= h ? metrics.mounts.length : Math.max(0, h - 1);
      // With room to spare, give each mount a second, dimmed detail line.
      const detailed = metrics.mounts.length * 2 <= h;

      body = (
        <>
          {metrics.mounts.slice(0, fits).map((m, i) => (
            <React.Fragment key={m.mount}>
              <Text wrap="truncate">
                <Text bold>{fitEnd(m.mount, labelW)} </Text>
                <Meter percent={m.percent} width={meterW} />
                <Text>{`${Math.round(m.percent)}%`.padStart(5)}</Text>
                {showSize && <Text color={MUTED}>  {sizes[i]!.padStart(sizeW)}</Text>}
              </Text>
              {detailed && (
                <Text wrap="truncate" color={MUTED}>
                  {' '.repeat(labelW + 1)}{formatBytesCompact(m.free)} free · {m.type}{m.fs !== m.mount ? ` · ${m.fs}` : ''}
                </Text>
              )}
            </React.Fragment>
          ))}
          {fits < metrics.mounts.length && (
            <Text color={MUTED}>+{metrics.mounts.length - fits} more</Text>
          )}
        </>
      );
    }
  }

  return (
    <Panel title="Disk" hotkey="d" info={info} accent={ACCENT.disk} width={width} height={height}>
      {body}
    </Panel>
  );
});
