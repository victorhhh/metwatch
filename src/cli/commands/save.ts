// ---------------------------------------------------------------------------
// CLI command: save — remember the running MetWatch processes so the daemon
// can start them again (`mw daemon start --resurrect`, `mw startup`).
// ---------------------------------------------------------------------------

import { HELP_SAVE } from '../help.ts';
import { fail, parseCommandArgs, printJson } from '../output.ts';
import { requestOne } from '../../core/ipc-client.ts';
import { saveProcesses, savedProcessesPath } from '../../core/saved.ts';
import { isPm2Name } from '../../types/managed-process.types.ts';

export async function runSave(argv: string[]): Promise<void> {
  const { values } = parseCommandArgs(argv, { json: { type: 'boolean' } }, HELP_SAVE);
  if (values.help) return void console.log(HELP_SAVE);
  const json = values.json === true;

  let processes;
  try {
    const res = await requestOne({ type: 'list' });
    processes = res.type === 'list' ? res.processes : [];
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }

  const pm2Count = processes.filter(p => isPm2Name(p.name)).length;
  let defs;
  try {
    defs = saveProcesses(processes);
  } catch (err) {
    fail(`could not write ${savedProcessesPath()}: ${err instanceof Error ? err.message : String(err)}`, { json });
  }

  if (json) return printJson({ saved: defs.map(d => d.name), file: savedProcessesPath(), pm2Skipped: pm2Count });
  console.log(`[MetWatch] Saved ${defs.length} process(es)${defs.length > 0 ? `: ${defs.map(d => d.name).join(', ')}` : ''}`);
  console.log(`[MetWatch] File: ${savedProcessesPath()}`);
  if (pm2Count > 0) console.log('[MetWatch] PM2 apps are not included; save them with `pm2 save`.');
  console.log('[MetWatch] They start again with `mw daemon start --resurrect` or at sign-in after `mw startup`.');
}
