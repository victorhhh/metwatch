// ---------------------------------------------------------------------------
// CLI command: start
//
// Launch a script as a managed process:
//   mw start <file>            → open the dashboard hosting it (or attach to a
//                                running daemon and add it there)
//   mw start <file> --detach   → add it to the background daemon (starting the
//                                daemon if needed) and return
//
// Runtime inference:
//   .ts / .tsx           → bun
//   .js / .mjs / .cjs    → node
//   .py                  → python
//   other                → execute directly (no runtime wrapper)
// ---------------------------------------------------------------------------

import { basename, extname, resolve } from 'path';
import { cronError } from '../../core/schedule.ts';
import { HELP_START } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { isInteractive } from './monitor.ts';
import type { ManagedProcessDef } from '../../types/managed-process.types.ts';

export function inferRuntime(file: string): { command: string; args: string[] } {
  const ext = extname(file).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.tsx':
      return { command: 'bun', args: ['run', file] };
    case '.js':
    case '.mjs':
    case '.cjs':
      return { command: 'node', args: [file] };
    case '.py':
      return { command: 'python', args: [file] };
    default:
      return { command: file, args: [] };
  }
}

export async function runStart(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    name:         { type: 'string' },
    runtime:      { type: 'string' },
    'no-restart': { type: 'boolean' },
    cwd:          { type: 'string' },
    env:          { type: 'string', multiple: true },
    inspect:      { type: 'boolean' },
    cron:         { type: 'string' },
    watch:        { type: 'string', multiple: true },
    'watch-ignore': { type: 'string', multiple: true },
    detach:       { type: 'boolean', short: 'd' },
    json:         { type: 'boolean' },
  }, HELP_START);
  if (values.help) return void console.log(HELP_START);

  const json = values.json === true;
  const [file, ...extra] = positionals;
  if (!file) fail('missing <file> argument', { json, code: EXIT_USAGE, help: HELP_START });
  if (extra.length > 0) fail(`unexpected argument "${extra[0]}"`, { json, code: EXIT_USAGE, help: HELP_START });

  const env: Record<string, string> = {};
  for (const pair of values.env ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) fail(`--env value must be KEY=VALUE, got: ${pair}`, { json, code: EXIT_USAGE });
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }

  const absFile = resolve(process.cwd(), file);
  const inferred = inferRuntime(absFile);
  const def: ManagedProcessDef = {
    name:        values.name ?? basename(file, extname(file)),
    command:     values.runtime ?? inferred.command,
    args:        values.runtime ? [absFile] : inferred.args,
    autoRestart: values['no-restart'] !== true,
    cwd:         resolve(values.cwd ?? process.cwd()),
    inspect:     values.inspect === true,
  };
  if (Object.keys(env).length > 0) def.env = env;
  if (values.cron !== undefined) {
    const problem = cronError(values.cron);
    if (problem) fail(`--cron is not a valid expression: ${problem}`, { json, code: EXIT_USAGE });
    def.cron = values.cron;
  }
  // `--watch` with no value watches the working directory.
  const watch = values.watch ?? [];
  if (watch.length > 0) def.watch = watch.every(p => p === '') ? true : watch.filter(p => p !== '');
  if (values['watch-ignore']) def.watchIgnore = values['watch-ignore'];

  if (values.detach) {
    const { ensureInstance } = await import('../../core/daemon.ts');
    const { requestOne } = await import('../../core/ipc-client.ts');
    try {
      const { info, spawned } = await ensureInstance(process.cwd());
      const res = await requestOne({ type: 'start', def });
      if (json) {
        printJson({ started: true, instance: info, daemonStarted: spawned, process: res.type === 'ok' ? res.process : undefined });
      } else {
        if (spawned) console.log(`[MetWatch] Started daemon (pid ${info.pid}).`);
        console.log(`[MetWatch] ${res.type === 'ok' ? res.message : 'Started.'}`);
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err), { json });
    }
    return;
  }

  if (!isInteractive()) {
    fail('the dashboard needs an interactive terminal. Use --detach to run the process in the background.', { json, code: EXIT_USAGE });
  }
  const { main } = await import('../../../index.ts');
  await main([def]);
}
