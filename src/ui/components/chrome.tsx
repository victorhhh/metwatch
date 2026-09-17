// ---------------------------------------------------------------------------
// Chrome — header bar, footer key hints, help overlay.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { getCpuMetrics, getMemoryMetrics, getProcesses } from '../../core/state-manager.ts';
import { formatBytes, formatUptime } from '../../utils/formatters.ts';
import { ACCENT, MUTED, statusColor, type InkColor } from '../theme.ts';

export interface HostInfo {
  hostname: string;
  platform: string;
  /** Unix ms when the machine booted */
  bootTime: number;
}

// ── Header ────────────────────────────────────────────────────────────────────

export function Header({ host, width, managedCount }: { host: HostInfo; width: number; managedCount: number }): React.ReactElement {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const cpu = getCpuMetrics();
  const mem = getMemoryMetrics();
  const clock = new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

  const facts = [
    host.hostname,
    host.platform,
    `up ${formatUptime(Math.floor((now - host.bootTime) / 1000))}`,
    cpu ? `${cpu.coreCount} threads` : null,
    mem ? formatBytes(mem.total, 0) : null,
    `${getProcesses().length} procs`,
    managedCount > 0 ? `${managedCount} managed` : null,
  ].filter((f): f is string => f !== null);

  // Right block: gap + "cpu  57%  " + "mem  73%  " + "20:27:23 "
  const rightWidth = 2 + (cpu ? 10 : 0) + (mem ? 10 : 0) + 9;

  return (
    <Box width={width} justifyContent="space-between">
      <Box width={Math.max(0, width - rightWidth)} flexShrink={0}>
        <Text wrap="truncate">
          <Text inverse bold color={ACCENT.cpu}> MetWatch </Text>
          <Text color={MUTED}> {facts.join('  ·  ')}</Text>
        </Text>
      </Box>
      <Text>
        {cpu && <Text color={MUTED}>cpu <Text color={statusColor(cpu.usage)} bold>{`${Math.round(cpu.usage)}%`.padStart(4)}</Text>  </Text>}
        {mem && <Text color={MUTED}>mem <Text color={statusColor(mem.percent)} bold>{`${Math.round(mem.percent)}%`.padStart(4)}</Text>  </Text>}
        <Text bold>{clock} </Text>
      </Text>
    </Box>
  );
}

// ── Footer ────────────────────────────────────────────────────────────────────

export interface Hint { key: string; label: string }

export function Footer({ width, hints, message }: {
  width: number;
  hints: Hint[];
  message?: { text: string; color: InkColor } | null;
}): React.ReactElement {
  if (message) {
    return (
      <Box width={width}>
        <Text wrap="truncate" color={message.color} bold> {message.text}</Text>
      </Box>
    );
  }
  return (
    <Box width={width}>
      <Text wrap="truncate">
        {hints.map((h, i) => (
          <Text key={h.key + h.label}>
            {i > 0 ? '  ' : ' '}
            <Text inverse bold> {h.key} </Text>
            <Text color={MUTED}> {h.label}</Text>
          </Text>
        ))}
      </Text>
    </Box>
  );
}

// ── Help overlay ──────────────────────────────────────────────────────────────

const HELP: Array<[string, Array<[string, string]>]> = [
  ['Global', [
    ['Tab', 'switch focus: processes ⇄ logs'],
    ['d n R p', 'toggle Disk / Network / Runtime / Processes'],
    ['?', 'toggle this help'],
    ['q  Ctrl+C', 'quit'],
  ]],
  ['Processes', [
    ['↑↓ j k', 'move selection'],
    ['PgUp PgDn g G', 'page / jump to top or bottom'],
    ['/', 'filter by name, command or PID (Esc clears)'],
    ['c m o', 'sort by CPU / memory / cycle columns'],
    ['a f', 'all / watched processes'],
    ['K', 'kill selected (asks to confirm)'],
    ['r s', 'restart / stop managed process'],
  ]],
  ['Logs', [
    ['↑↓ PgUp PgDn', 'scroll (pauses following)'],
    ['G End', 'follow new output'],
    ['← →', 'filter by process'],
  ]],
];

export function HelpOverlay({ width, height }: { width: number; height: number }): React.ReactElement {
  const boxW = Math.min(64, width - 4);
  const inner = boxW - 2; // inside the border; lines carry their own 1-space margins
  const KEY_W = 16; // includes the leading margin space

  // Ink doesn't paint empty cells, so an overlay must write every cell itself:
  // each line is padded to the full inner width, blank lines included.
  const lines: React.ReactElement[] = [];
  const blank = (key: string): void => { lines.push(<Text key={key}>{' '.repeat(inner)}</Text>); };
  lines.push(<Text key="title" bold color={ACCENT.cpu}>{' Keyboard shortcuts'.padEnd(inner)}</Text>);
  for (const [section, keys] of HELP) {
    blank(`gap-${section}`);
    lines.push(<Text key={section} bold>{` ${section}`.padEnd(inner)}</Text>);
    for (const [k, label] of keys) {
      const room = inner - KEY_W - 1; // trailing margin space
      const text = label.length > room ? label.slice(0, room - 1) + '…' : label;
      lines.push(
        <Text key={section + k}>
          <Text color={ACCENT.cpu}>{` ${k}`.padEnd(KEY_W)}</Text>
          <Text>{text.padEnd(inner - KEY_W)}</Text>
        </Text>,
      );
    }
  }
  blank('end');

  const top = Math.max(0, Math.floor((height - lines.length - 2) / 2));
  return (
    <Box position="absolute" marginLeft={Math.max(0, Math.floor((width - boxW) / 2))} marginTop={top}>
      <Box borderStyle="single" borderColor={ACCENT.cpu} flexDirection="column" width={boxW}>
        {lines}
      </Box>
    </Box>
  );
}
