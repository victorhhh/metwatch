// ---------------------------------------------------------------------------
// CLI command: list
//
// Managed processes: MetWatch's own (from the running instance) and PM2 apps
// (`pm2:<name>`, from the instance or directly from PM2). With no instance
// running, MetWatch processes defined in metwatch.config.json are listed as
// not running.
// ---------------------------------------------------------------------------

import { HELP_LIST } from '../help.ts';
import { fail, parseCommandArgs, printJson } from '../output.ts';
import { formatManagedTable } from '../format.ts';
import { loadConfig } from '../../core/config.ts';
import { getInstanceInfo, isNoInstanceError, requestOne } from '../../core/ipc-client.ts';
import type { ManagedProcess } from '../../types/managed-process.types.ts';

export async function runList(argv: string[] = []): Promise<void> {
  const { values } = parseCommandArgs(argv, { json: { type: 'boolean' } }, HELP_LIST);
  if (values.help) return void console.log(HELP_LIST);
  const json = values.json === true;

  const info = await getInstanceInfo();
  let processes: ManagedProcess[] = [];
  try {
    const res = await requestOne({ type: 'list' });
    if (res.type === 'list') processes = res.processes;
  } catch (err) {
    if (!isNoInstanceError(err)) fail(err instanceof Error ? err.message : String(err), { json });
  }

  const configured = info ? [] : loadConfig().config.managedProcesses;
  if (json) return printJson({ running: info !== null, instance: info, processes, configured });

  const rows: ManagedProcess[] = [
    ...processes,
    ...configured.map(d => ({ ...d, pid: null, status: 'stopped' as const, restarts: 0, startedAt: null, exitCode: null })),
  ];
  if (rows.length === 0) {
    console.log(info
      ? `The running MetWatch ${info.mode} has no managed processes.`
      : 'No running MetWatch instance, no PM2 apps and no managed processes in metwatch.config.json.\nUse `mw start <file>` to launch one.');
    return;
  }
  console.log(formatManagedTable(rows));
  if (!info && configured.length > 0) {
    console.log('\n(No running MetWatch instance — config-defined processes are shown as stopped.)');
  }
}
