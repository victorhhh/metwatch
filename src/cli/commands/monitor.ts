// ---------------------------------------------------------------------------
// CLI command: monitor
//
// Opens the MetWatch TUI. This is also the default when `mw` is invoked with
// no subcommand. Without an interactive terminal (pipes, CI, AI agents) the
// dashboard can't run, so a one-time snapshot is printed instead.
// ---------------------------------------------------------------------------

import { HELP_MONITOR } from '../help.ts';
import { parseCommandArgs } from '../output.ts';

export function isInteractive(): boolean {
  return Boolean(process.stdout.isTTY && process.stdin.isTTY);
}

export async function runMonitor(argv: string[] = []): Promise<void> {
  const { values } = parseCommandArgs(argv, {}, HELP_MONITOR);
  if (values.help) {
    console.log(HELP_MONITOR);
    return;
  }

  if (!isInteractive()) {
    process.stderr.write(
      'MetWatch: the dashboard needs an interactive terminal; printing a snapshot instead.\n' +
      'Use `mw snapshot --json` for machine-readable output, or `mw help` for all commands.\n\n',
    );
    const { runSnapshot } = await import('./snapshot.ts');
    await runSnapshot([]);
    return;
  }

  const { main } = await import('../../../index.ts');
  await main([]);
}
