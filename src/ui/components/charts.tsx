// ---------------------------------------------------------------------------
// Charts — terminal marks built from block glyphs.
//
//   Meter        ━━━━━━────   usage bar, status-colored (value shown beside it)
//   sparkString  ▁▂▅▇▅▂▁      single-row history
//   AreaChart    multi-row history growing up from a baseline
//   MirrorChart  two series on one scale: one grows up, the other down
//
// All widths/heights are exact column/row counts; nothing wraps.
// ---------------------------------------------------------------------------

import React from 'react';
import { Box, Text } from 'ink';
import { MUTED, statusColor, type InkColor } from '../theme.ts';

const UP_BLOCKS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

// ── Meter ─────────────────────────────────────────────────────────────────────

export function meterCells(percent: number, width: number): number {
  const p = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  return Math.round((p / 100) * Math.max(0, width));
}

/**
 * Lines rather than full blocks: a full block fills its whole cell, so the bars
 * of neighbouring rows used to run into one another.
 */
export function Meter({ percent, width, color }: { percent: number; width: number; color?: InkColor }): React.ReactElement {
  const filled = meterCells(percent, width);
  return (
    <Text>
      <Text color={color ?? statusColor(percent)}>{'━'.repeat(filled)}</Text>
      <Text color={MUTED}>{'─'.repeat(Math.max(0, width - filled))}</Text>
    </Text>
  );
}

// ── Sparkline (single row) ────────────────────────────────────────────────────

/** One glyph per value, scaled to `max`; left-padded with spaces to `width`. */
export function sparkString(values: number[], width: number, max: number): string {
  const vals = values.slice(-width);
  const chars = vals.map((v) => {
    if (!(max > 0) || !(v > 0)) return '▁';
    const idx = Math.max(1, Math.min(8, Math.round((v / max) * 8)));
    return UP_BLOCKS[idx]!;
  });
  return ' '.repeat(Math.max(0, width - chars.length)) + chars.join('');
}

// ── Grid helpers ──────────────────────────────────────────────────────────────

interface Segment { text: string; color: InkColor | null }

function toSegments(chars: string[], colors: Array<InkColor | null>): Segment[] {
  const segs: Segment[] = [];
  for (let i = 0; i < chars.length; i++) {
    const last = segs[segs.length - 1];
    if (last && last.color === colors[i]) last.text += chars[i];
    else segs.push({ text: chars[i]!, color: colors[i] ?? null });
  }
  return segs;
}

function Row({ segments }: { segments: Segment[] }): React.ReactElement {
  return (
    <Text wrap="truncate">
      {segments.map((s, i) => (s.color ? <Text key={i} color={s.color}>{s.text}</Text> : <Text key={i}>{s.text}</Text>))}
    </Text>
  );
}

/**
 * Glyph for row `rowFromBase` (0 = row touching the baseline) of a bar whose
 * height is `level` rows. Exported for tests.
 */
export function barGlyph(level: number, rowFromBase: number, direction: 'up' | 'down'): string {
  const part = level - rowFromBase;
  if (part <= 0) return ' ';
  if (part >= 1) return '█';
  if (direction === 'up') return UP_BLOCKS[Math.max(1, Math.round(part * 8))]!;
  // Only a few top-anchored partial blocks exist.
  return part < 0.375 ? '▔' : part < 0.75 ? '▀' : '█';
}

// ── AreaChart ─────────────────────────────────────────────────────────────────

export function AreaChart({ values, width, height, max, color }: {
  values: number[]; width: number; height: number; max: number; color: InkColor;
}): React.ReactElement {
  const vals = values.slice(-width);
  const offset = width - vals.length;
  const rows: React.ReactElement[] = [];
  for (let r = 0; r < height; r++) {
    const rowFromBase = height - 1 - r;
    const chars: string[] = [];
    const colors: Array<InkColor | null> = [];
    for (let c = 0; c < width; c++) {
      const v = c < offset ? 0 : vals[c - offset]!;
      const level = max > 0 ? Math.min(height, (v / max) * height) : 0;
      const g = barGlyph(level, rowFromBase, 'up');
      chars.push(g === ' ' && rowFromBase === 0 ? '▁' : g);
      colors.push(g === ' ' ? MUTED : color);
    }
    rows.push(<Row key={r} segments={toSegments(chars, colors)} />);
  }
  return <Box flexDirection="column">{rows}</Box>;
}

// ── MirrorChart ───────────────────────────────────────────────────────────────

export function MirrorChart({ up, down, width, height, max, upColor, downColor }: {
  up: number[]; down: number[]; width: number; height: number; max: number;
  upColor: InkColor; downColor: InkColor;
}): React.ReactElement {
  const upRows = Math.ceil(height / 2);
  const downRows = height - upRows;
  const u = up.slice(-width);
  const d = down.slice(-width);
  const uOff = width - u.length;
  const dOff = width - d.length;

  const rows: React.ReactElement[] = [];
  for (let r = 0; r < upRows; r++) {
    const rowFromBase = upRows - 1 - r;
    const chars: string[] = [];
    const colors: Array<InkColor | null> = [];
    for (let c = 0; c < width; c++) {
      const v = c < uOff ? 0 : u[c - uOff]!;
      const g = barGlyph(max > 0 ? Math.min(upRows, (v / max) * upRows) : 0, rowFromBase, 'up');
      const baseline = g === ' ' && rowFromBase === 0;
      chars.push(baseline ? '─' : g);
      colors.push(baseline ? MUTED : g === ' ' ? null : upColor);
    }
    rows.push(<Row key={`u${r}`} segments={toSegments(chars, colors)} />);
  }
  for (let r = 0; r < downRows; r++) {
    const chars: string[] = [];
    const colors: Array<InkColor | null> = [];
    for (let c = 0; c < width; c++) {
      const v = c < dOff ? 0 : d[c - dOff]!;
      const g = barGlyph(max > 0 ? Math.min(downRows, (v / max) * downRows) : 0, r, 'down');
      chars.push(g);
      colors.push(g === ' ' ? null : downColor);
    }
    rows.push(<Row key={`d${r}`} segments={toSegments(chars, colors)} />);
  }
  return <Box flexDirection="column">{rows}</Box>;
}
