// ---------------------------------------------------------------------------
// Theme
//
// Named ANSI colors only, so the dashboard follows the user's terminal theme
// (light or dark) instead of hard-coding RGB values.
//
// Color jobs — keep them separate:
//   accent   → panel identity (title + focused border). UI chrome only.
//   status   → green / yellow / red for load thresholds. Reserved: never used
//              for series identity, and always shown next to the number.
//   series   → identity inside charts (network RX / TX, log sources). Fixed
//              order, never green/red (red–green is the most common CVD pair).
//   muted    → axes, borders, labels, empty meter cells.
// ---------------------------------------------------------------------------

export type InkColor =
  | 'cyan' | 'magenta' | 'blue' | 'yellow' | 'green' | 'red' | 'white' | 'gray'
  | 'cyanBright' | 'magentaBright' | 'blueBright';

export const ACCENT = {
  cpu:       'cyan',
  memory:    'magenta',
  disk:      'blue',
  network:   'blueBright',
  runtime:   'magentaBright',
  processes: 'cyanBright',
  logs:      'white',
} as const satisfies Record<string, InkColor>;

export const MUTED: InkColor = 'gray';

export const SERIES = {
  rx: 'cyan',
  tx: 'magenta',
} as const satisfies Record<string, InkColor>;

/** Fixed categorical order for per-entity identity (e.g. log sources). */
export const CATEGORICAL: readonly InkColor[] = ['cyan', 'magenta', 'blueBright', 'cyanBright', 'magentaBright', 'blue'];

/** Color for the n-th entity; entities beyond the palette fold into white. */
export function categoricalColor(index: number): InkColor {
  return CATEGORICAL[index] ?? 'white';
}

/** Status color for a 0–100 load value. */
export function statusColor(percent: number): InkColor {
  if (percent >= 85) return 'red';
  if (percent >= 60) return 'yellow';
  return 'green';
}

/** Status color for event-loop lag in ms. */
export function lagColor(ms: number): InkColor {
  if (ms >= 100) return 'red';
  if (ms >= 20)  return 'yellow';
  return 'green';
}
