// ---------------------------------------------------------------------------
// CLI output conventions (agent friendly)
//
//   exit 0  success
//   exit 1  runtime failure (no instance, process not found, not ready, …)
//   exit 2  usage error (bad flags or arguments)
//
// With --json, stdout carries exactly one JSON document (or NDJSON for
// streams) — errors included, as { "error": "..." } — and nothing else.
// Human output never contains ANSI colors, so it is safe to pipe.
// ---------------------------------------------------------------------------

import { parseArgs, type ParseArgsConfig } from 'util';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

/** Print an error the way the caller asked for (JSON or text) and exit. */
export function fail(message: string, opts: { json?: boolean; code?: number; help?: string } = {}): never {
  if (opts.json) {
    printJson({ error: message });
  } else {
    process.stderr.write(`Error: ${message}\n`);
    if (opts.help) process.stderr.write(`\n${opts.help}\n`);
  }
  process.exit(opts.code ?? EXIT_FAILURE);
}

type Options = NonNullable<ParseArgsConfig['options']>;

/**
 * Strict per-command flag parsing. Unknown flags and missing values are usage
 * errors (exit 2) that print the command's help.
 */
export function parseCommandArgs<O extends Options>(argv: string[], options: O, help: string) {
  const wantsJson = argv.includes('--json');
  try {
    return parseArgs({ args: argv, options: { ...options, help: { type: 'boolean', short: 'h' } }, allowPositionals: true, strict: true });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), { json: wantsJson, code: EXIT_USAGE, help: wantsJson ? undefined : help });
  }
}

/** Human-readable duration for seconds. */
export function formatSeconds(sec: number): string {
  if (!(sec >= 0)) return '-';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
