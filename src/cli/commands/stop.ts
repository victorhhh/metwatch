// ---------------------------------------------------------------------------
// CLI command: stop
//
// Gracefully stops a named managed process (or all of them) in a running
// MetWatch instance, over IPC. The TUI keeps running; stopped processes are
// not auto-restarted.
//
// Usage:
//   mw stop <name|all>
// ---------------------------------------------------------------------------

import { HELP_STOP } from '../help.ts';
import { isNoInstanceError, sendIpcRequest } from '../ipc-client.ts';

export async function runStop(argv: string[]): Promise<void> {
  const [target] = argv;

  if (!target || target.startsWith('-')) {
    console.error('Error: missing target name.\n');
    console.log(HELP_STOP);
    process.exit(1);
  }

  let failed = false;
  try {
    await sendIpcRequest({ type: 'stop', name: target }, (msg) => {
      if (msg.type === 'ok') {
        console.log(`[MetWatch] ${msg.message}`);
      } else if (msg.type === 'error') {
        console.error(`Error: ${msg.message}`);
        failed = true;
      }
    });
  } catch (err) {
    console.error(isNoInstanceError(err) ? err.message : `Error: ${String(err)}`);
    process.exit(1);
  }
  if (failed) process.exit(1);
}
