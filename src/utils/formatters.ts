// ---------------------------------------------------------------------------
// Formatters
//
// Pure utility functions for display formatting. No imports, no side-effects.
// Every function here is deterministic: same input → same output.
// Used by widgets to convert raw numbers into human-readable strings.
// ---------------------------------------------------------------------------

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

// Hoisted constants — avoid recomputing inside hot-path functions.
const LOG_1024  = Math.log(1024);
const BYTE_DIVS = [1, 1024, 1_048_576, 1_073_741_824, 1_099_511_627_776] as const;

/**
 * Format bytes into the most appropriate human-readable unit.
 * @example formatBytes(1536) → "1.5 KB"
 */
export function formatBytes(bytes: number, decimals = 1): string {
  if (bytes <= 0) return '0 B';
  const i      = Math.floor(Math.log(bytes) / LOG_1024);
  const capped = Math.min(i, BYTE_UNITS.length - 1);
  const value  = bytes / BYTE_DIVS[capped]!;
  return `${value.toFixed(decimals)} ${BYTE_UNITS[capped]}`;
}

/**
 * Format a 0–100 float as a percentage string.
 * @example formatPercent(73.456) → "73.5%"
 */
export function formatPercent(value: number, decimals = 1): string {
  return `${value.toFixed(decimals)}%`;
}

/**
 * Format uptime in seconds into a human-readable duration.
 * @example formatUptime(3723) → "1h 2m 3s"
 */
export function formatUptime(seconds: number): string {
  if (seconds < 0) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * Pad or truncate a string to an exact width.
 * @example truncate('hello world', 8) → "hello..."
 */
export function truncate(str: string, maxLen: number): string {
  if (str.length === maxLen) return str;          // already exact — no allocation
  if (str.length < maxLen)  return str.padEnd(maxLen);
  return str.slice(0, maxLen - 3) + '...';
}

/**
 * Build a simple ASCII bar for a 0–100 percentage value.
 * @example bar(60, 10) → "██████    "
 */
export function bar(percent: number, width = 20): string {
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * width);
  return '█'.repeat(filled) + ' '.repeat(width - filled);
}

/**
 * Return an ink/React color string for a percentage value.
 * green < 60, yellow < 85, red >= 85
 */
export function colorPercent(percent: number): 'red' | 'yellow' | 'green' {
  if (percent >= 85) return 'red';
  if (percent >= 60) return 'yellow';
  return 'green';
}

/**
 * Compact byte count for tight columns: 1 decimal below 100, none above.
 * @example formatBytesCompact(1536) → "1.5K"   formatBytesCompact(930 * 1024 ** 3) → "930G"
 */
export function formatBytesCompact(bytes: number): string {
  if (!(bytes > 0)) return '0B';
  const i      = Math.min(Math.floor(Math.log(bytes) / LOG_1024), BYTE_UNITS.length - 1);
  const value  = bytes / BYTE_DIVS[i]!;
  const suffix = BYTE_UNITS[i]!.charAt(0);
  if (i === 0) return `${Math.round(value)}B`;
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)}${suffix}`;
}

/**
 * Transfer rate with a readable unit.
 * @example formatRate(4403) → "4.3 KB/s"
 */
export function formatRate(bytesPerSec: number): string {
  if (!(bytesPerSec >= 1)) return '0 B/s';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  return `${formatBytes(bytesPerSec)}/s`;
}

/** Right-align `text` inside `width` columns, truncating from the left if needed. */
export function padStartTo(text: string, width: number): string {
  return text.length > width ? text.slice(text.length - width) : text.padStart(width);
}

/** Left-align `text` inside exactly `width` columns, cutting with an ellipsis. */
export function fitEnd(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text.padEnd(width);
  return width === 1 ? '…' : text.slice(0, width - 1) + '…';
}
