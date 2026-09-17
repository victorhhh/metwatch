// ---------------------------------------------------------------------------
// Durations — "500ms", "30s", "5m", "2h", "7d" (a bare number means seconds).
// ---------------------------------------------------------------------------

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parse a duration into milliseconds; null if malformed or negative. */
export function parseDuration(text: string): number | null {
  const m = text.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
  if (!m) return null;
  const value = Number(m[1]);
  const ms = value * (UNIT_MS[m[2] ?? 's'] ?? 1_000);
  return Number.isFinite(ms) ? Math.round(ms) : null;
}
