// ---------------------------------------------------------------------------
// CLI command: snapshot
//
// One-shot system reading. Asks the running instance when there is one (it
// may already have fresh data and knows the managed processes); otherwise
// samples locally.
// ---------------------------------------------------------------------------

import { HELP_SNAPSHOT } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { formatSnapshot } from '../format.ts';
import { MAX_SNAPSHOT_TOP } from '../../core/ipc.ts';
import { isNoInstanceError, requestOne } from '../../core/ipc-client.ts';
import { collectSnapshot, type Snapshot } from '../../core/snapshot.ts';
import { disposeSharedPowerShell } from '../../services/powershell.ts';

export async function getSnapshot(top: number): Promise<Snapshot> {
  try {
    try {
      const res = await requestOne({ type: 'snapshot', top });
      if (res.type === 'snapshot') return res.snapshot;
    } catch (err) {
      if (!isNoInstanceError(err)) throw err;
    }
    return await collectSnapshot({ top });
  } finally {
    // The local backend may have sampled in this process: an open shell would
    // keep the command from exiting on Windows.
    disposeSharedPowerShell();
  }
}

export async function runSnapshot(argv: string[]): Promise<void> {
  const { values } = parseCommandArgs(argv, {
    json: { type: 'boolean' },
    top:  { type: 'string' },
  }, HELP_SNAPSHOT);
  if (values.help) return void console.log(HELP_SNAPSHOT);

  const json = values.json === true;
  const top = values.top === undefined ? 10 : Number(values.top);
  if (!Number.isInteger(top) || top < 1 || top > MAX_SNAPSHOT_TOP) {
    fail(`--top must be an integer between 1 and ${MAX_SNAPSHOT_TOP}`, { json, code: EXIT_USAGE });
  }

  let snapshot: Snapshot;
  try {
    snapshot = await getSnapshot(top);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
  if (json) printJson(snapshot);
  else console.log(formatSnapshot(snapshot));
}
