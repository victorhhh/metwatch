// ---------------------------------------------------------------------------
// Network Widget
//
//   ╭─ Network [n] ─────────────────────────────────── peak 1.2 MB/s ─╮
//   │ ↓ RX   4.3 KB/s   │ ▁▂▅▇▅▂          ▂▃                          │
//   │ ↑ TX  14.4 KB/s   │ ────────────────────────────────────────────│
//   │                   │ ▀▀▔       ▀█▀                                │
//   │ Wi-Fi  ↓4.3K ↑14K │                                              │
//   ╰──────────────────────────────────────────────────────────────────╯
//
// One magnitude scale for both directions: download grows up, upload grows
// down. Series colors come from theme SERIES (not status green/red); the
// ↓/↑ glyphs keep identity readable without color.
// ---------------------------------------------------------------------------

import React, { useState, useEffect, useRef } from 'react';
import { Box, Text } from 'ink';
import { bus } from '../../core/event-bus.ts';
import { getNetworkMetrics } from '../../core/state-manager.ts';
import type { NetworkMetrics } from '../../types/metrics.types.ts';
import { fitEnd, formatBytesCompact, formatRate } from '../../utils/formatters.ts';
import { ACCENT, MUTED, SERIES } from '../theme.ts';
import { Panel, innerWidth, innerHeight } from '../components/panel.tsx';
import { MirrorChart } from '../components/charts.tsx';
import { RingBuffer } from '../components/ring-buffer.ts';

const HISTORY = 240;
const SIDE_W = 24;

interface Props { width: number; height: number }

export const NetworkPanel = React.memo(function NetworkPanel({ width, height }: Props): React.ReactElement {
  const [metrics, setMetrics] = useState<NetworkMetrics | null>(getNetworkMetrics);
  const rx = useRef(new RingBuffer(HISTORY));
  const tx = useRef(new RingBuffer(HISTORY));

  useEffect(() => bus.on('metrics:network:updated', (m) => {
    rx.current.push(m.totalRxBytesPerSec);
    tx.current.push(m.totalTxBytesPerSec);
    setMetrics(m);
  }), []);

  const w = innerWidth(width);
  const h = innerHeight(height);
  const showSide = w >= SIDE_W + 20;
  // side + gap + divider + gap
  const chartW = showSide ? w - SIDE_W - 3 : w;
  const peak = Math.max(rx.current.maxOfLast(chartW), tx.current.maxOfLast(chartW));

  let body: React.ReactNode = <Text color={MUTED}>Collecting…</Text>;

  if (metrics !== null) {
    // Interfaces worth showing: up, or currently carrying traffic.
    const active = metrics.interfaces.filter(i => i.operstate === 'up' || i.rxBytesPerSec + i.txBytesPerSec > 0);
    const tcpRow = metrics.tcp !== null && h >= 4;
    const ifaceRows = Math.max(0, h - 3 - (tcpRow ? 1 : 0));

    const side = (
      <Box flexDirection="column" width={SIDE_W} flexShrink={0}>
        <Text wrap="truncate">
          <Text color={SERIES.rx} bold>↓ </Text><Text color={MUTED}>RX </Text>
          <Text bold>{formatRate(metrics.totalRxBytesPerSec).padStart(12)}</Text>
        </Text>
        <Text wrap="truncate">
          <Text color={SERIES.tx} bold>↑ </Text><Text color={MUTED}>TX </Text>
          <Text bold>{formatRate(metrics.totalTxBytesPerSec).padStart(12)}</Text>
        </Text>
        {tcpRow && metrics.tcp && (
          <Text wrap="truncate">
            <Text color={MUTED}>TCP </Text>
            <Text bold>{metrics.tcp.established}</Text><Text color={MUTED}> est · </Text>
            <Text bold>{metrics.tcp.listening}</Text><Text color={MUTED}> listen</Text>
          </Text>
        )}
        {ifaceRows > 0 && <Text> </Text>}
        {active.slice(0, ifaceRows).map(i => (
          <Text key={i.iface} wrap="truncate">
            <Text>{fitEnd(i.iface, 9)} </Text>
            <Text color={SERIES.rx}>↓</Text><Text>{formatBytesCompact(i.rxBytesPerSec).padEnd(5)} </Text>
            <Text color={SERIES.tx}>↑</Text><Text>{formatBytesCompact(i.txBytesPerSec)}</Text>
          </Text>
        ))}
        {active.length === 0 && ifaceRows > 0 && <Text color={MUTED}>No active interfaces</Text>}
      </Box>
    );

    body = (
      <Box flexDirection="row" gap={1}>
        {showSide && side}
        {showSide && (
          <Box flexDirection="column" width={1} flexShrink={0}>
            {Array.from({ length: h }, (_, i) => <Text key={i} color={MUTED}>│</Text>)}
          </Box>
        )}
        <MirrorChart
          up={rx.current.last(chartW)}
          down={tx.current.last(chartW)}
          width={chartW}
          height={h}
          max={peak}
          upColor={SERIES.rx}
          downColor={SERIES.tx}
        />
      </Box>
    );
  }

  return (
    <Panel
      title="Network"
      hotkey="n"
      info={metrics
        ? showSide
          ? `↓↑ scale ${formatRate(peak)}`
          : `↓ ${formatRate(metrics.totalRxBytesPerSec)}  ↑ ${formatRate(metrics.totalTxBytesPerSec)}`
        : undefined}
      accent={ACCENT.network}
      width={width}
      height={height}
    >
      {body}
    </Panel>
  );
});
