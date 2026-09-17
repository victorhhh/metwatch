// ---------------------------------------------------------------------------
// CLI command: list
//
// Prints managed process states to stdout as a table. Does NOT open the TUI.
//
// Live state comes from a running MetWatch instance over IPC. If none is
// running, falls back to the static definitions in metwatch.config.json.
// ---------------------------------------------------------------------------

import { loadConfig } from '../../core/config.ts';
import { formatUptime } from '../../utils/formatters.ts';
import { isNoInstanceError, sendIpcRequest } from '../ipc-client.ts';
import type { ManagedProcess } from '../../types/managed-process.types.ts';

const COL = { name: 20, status: 12, pid: 8, restarts: 9, uptime: 10, cmd: 30 };

function printTable(rows: Array<{ name: string; status: string; pid: string; restarts: string; uptime: string; cmd: string }>): void {
  const header = [
    'NAME'.padEnd(COL.name),
    'STATUS'.padEnd(COL.status),
    'PID'.padEnd(COL.pid),
    'RESTARTS'.padEnd(COL.restarts),
    'UPTIME'.padEnd(COL.uptime),
    'COMMAND'.padEnd(COL.cmd),
  ].join('  ');

  console.log(header);
  console.log('-'.repeat(header.length));
  for (const r of rows) {
    console.log([
      r.name.padEnd(COL.name),
      r.status.padEnd(COL.status),
      r.pid.padEnd(COL.pid),
      r.restarts.padEnd(COL.restarts),
      r.uptime.padEnd(COL.uptime),
      r.cmd.slice(0, COL.cmd).padEnd(COL.cmd),
    ].join('  '));
  }
}

function commandLine(p: { command: string; args: string[] }): string {
  return `${p.command} ${p.args.join(' ')}`.trim();
}

async function fetchLive(): Promise<ManagedProcess[]> {
  let processes: ManagedProcess[] = [];
  await sendIpcRequest({ type: 'list' }, (msg) => {
    if (msg.type === 'list') processes = msg.processes;
  });
  return processes;
}

export async function runList(): Promise<void> {
  let live: ManagedProcess[];
  try {
    live = await fetchLive();
  } catch (err) {
    if (!isNoInstanceError(err)) throw err;

    const defs = loadConfig().config.managedProcesses;
    if (defs.length === 0) {
      console.log('No running MetWatch instance and no managed processes defined in metwatch.config.json.');
      console.log('Use `mw start <file>` to launch a managed process.');
      return;
    }
    printTable(defs.map(d => ({
      name: d.name, status: 'not running', pid: '-', restarts: '-', uptime: '-', cmd: commandLine(d),
    })));
    console.log();
    console.log('(No running MetWatch instance — showing definitions from metwatch.config.json.)');
    return;
  }

  if (live.length === 0) {
    console.log('The running MetWatch instance has no managed processes.');
    return;
  }

  printTable(live.map(p => ({
    name:     p.name,
    status:   p.status,
    pid:      p.pid !== null ? String(p.pid) : '-',
    restarts: String(p.restarts),
    uptime:   p.status === 'running' && p.startedAt !== null
      ? formatUptime(Math.floor((Date.now() - p.startedAt) / 1000))
      : '-',
    cmd:      commandLine(p),
  })));
}
