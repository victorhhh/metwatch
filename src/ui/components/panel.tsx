// ---------------------------------------------------------------------------
// Panel — bordered box with the title embedded in the top border:
//
//   ┌─ CPU ──────────────── AMD Ryzen 7 ─┐
//   │ content (width - 4 columns)        │
//   └────────────────────────────────────┘
//
// Ink has no border titles, so the top edge is drawn as a text line and the
// Box renders the other three sides. Size is always explicit (from layout.ts).
// Content area: innerWidth = width - 4, innerHeight = height - 2.
// ---------------------------------------------------------------------------

import React from 'react';
import { Box, Text } from 'ink';
import { MUTED, type InkColor } from '../theme.ts';

export interface PanelProps {
  title:     string;
  /** Right-aligned text in the top border (dropped first when space is short) */
  info?:     string;
  /** Hotkey shown after the title, e.g. "d" → "Disk [d]" */
  hotkey?:   string;
  accent:    InkColor;
  width:     number;
  height:    number;
  focused?:  boolean;
  children?: React.ReactNode;
}

export function innerWidth(width: number): number {
  return Math.max(0, width - 4);
}

export function innerHeight(height: number): number {
  return Math.max(0, height - 2);
}

/** Split the top border into [title, fill, info] so it spans exactly `width`. Exported for tests. */
export function topBorder(width: number, title: string, info?: string): { title: string; fill: number; info: string } {
  // "┌─" + " title " + fill + " info " + "─┐"
  let t = ` ${title} `;
  let i = info ? ` ${info} ` : '';
  let fill = width - 4 - t.length - i.length;
  if (fill < 1 && i) {
    // Shorten the info first; drop it only if almost nothing would remain.
    const room = width - 4 - t.length - 1 - 3; // keep 1 fill cell, " " + "…" + " "
    i = room >= 6 ? ` ${info!.slice(0, room)}… ` : '';
    fill = width - 4 - t.length - i.length;
  }
  if (fill < 1) {
    t = t.slice(0, Math.max(0, width - 5));
    fill = width - 4 - t.length;
  }
  return { title: t, fill: Math.max(0, fill), info: i };
}

export function Panel({ title, info, hotkey, accent, width, height, focused = false, children }: PanelProps): React.ReactElement | null {
  if (width < 6 || height < 3) return null;
  const border: InkColor = focused ? accent : MUTED;
  const label = hotkey ? `${title} [${hotkey}]` : title;
  const top = topBorder(width, label, info);

  return (
    <Box flexDirection="column" width={width} height={height} flexShrink={0}>
      <Text wrap="truncate">
        <Text color={border}>┌─</Text>
        <Text color={accent} bold>{top.title}</Text>
        <Text color={border}>{'─'.repeat(top.fill)}</Text>
        {top.info !== '' && <Text color={MUTED}>{top.info}</Text>}
        <Text color={border}>─┐</Text>
      </Text>
      <Box
        borderStyle="single"
        borderTop={false}
        borderColor={border}
        width={width}
        height={height - 1}
        paddingX={1}
        flexDirection="column"
        overflow="hidden"
      >
        {children}
      </Box>
    </Box>
  );
}
