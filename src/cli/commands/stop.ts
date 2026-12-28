// ---------------------------------------------------------------------------
// CLI commands: stop / restart / reload / remove
//
// Forwarded to the running instance, or handled locally for PM2 apps when no
// instance runs. A stopped process is not auto-restarted. `reload` does a
// zero-downtime rolling reload for PM2 cluster apps and a restart otherwise.
// ---------------------------------------------------------------------------

import { HELP_RELOAD, HELP_REMOVE, HELP_RESTART, HELP_STOP } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { requestOne } from '../../core/ipc-client.ts';

async function runLifecycle(kind: 'stop' | 'restart' | 'reload' | 'remove', argv: string[]): Promise<void> {
  const help = { stop: HELP_STOP, restart: HELP_RESTART, reload: HELP_RELOAD, remove: HELP_REMOVE }[kind];
  const { values, positionals } = parseCommandArgs(argv, { json: { type: 'boolean' } }, help);
  if (values.help) return void console.log(help);

  const json = values.json === true;
  const [target] = positionals;
  if (!target) fail(kind === 'remove' ? 'missing process name' : 'missing process name (or "all" / "pm2:all" / "docker:all")', { json, code: EXIT_USAGE, help });

  try {
    const res = await requestOne({ type: kind, name: target });
    if (res.type !== 'ok') fail('unexpected reply from MetWatch', { json });
    if (json) printJson({ ok: true, message: res.message, process: res.process ?? null });
    else console.log(`[MetWatch] ${res.message}`);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
}

export const runStop = (argv: string[]): Promise<void> => runLifecycle('stop', argv);
export const runRestart = (argv: string[]): Promise<void> => runLifecycle('restart', argv);
export const runReload = (argv: string[]): Promise<void> => runLifecycle('reload', argv);
export const runRemove = (argv: string[]): Promise<void> => runLifecycle('remove', argv);
