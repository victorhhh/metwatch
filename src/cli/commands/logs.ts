// ---------------------------------------------------------------------------
// CLI command: logs
//
// Prints buffered logs for a managed process from a running MetWatch
// instance (over IPC). With --follow / -f, keeps streaming new lines until
// Ctrl+C or until the instance exits.
//
// Usage:
//   mw logs <name> [--follow] [--lines <n>]
// ---------------------------------------------------------------------------

import { HELP_LOGS } from '../help.ts';
import { isNoInstanceError, sendIpcRequest } from '../ipc-client.ts';
import type { LogLine } from '../../core/log-manager.ts';

interface LogsOptions {
  name:   string;
  follow: boolean;
  lines:  number;
}

export function parseLogsArgs(argv: string[]): LogsOptions | null {
  const [name, ...rest] = argv;
  if (!name || name.startsWith('-')) {
    console.error('Error: missing process name.\n');
    console.log(HELP_LOGS);
    return null;
  }

  let follow = false;
  let lines  = 50;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--follow' || arg === '-f') {
      follow = true;
    } else if (arg === '--lines' || arg === '-n') {
      const n = parseInt(rest[++i] ?? '', 10);
      if (isNaN(n) || n < 1) {
        console.error('Error: --lines must be a positive integer.');
        return null;
      }
      lines = n;
    } else {
      console.error(`Error: unknown option "${arg}"\n`);
      console.log(HELP_LOGS);
      return null;
    }
  }

  return { name, follow, lines };
}

function formatLine(l: LogLine): string {
  const time = new Date(l.timestamp).toLocaleTimeString();
  return `${time} ${l.stream === 'stderr' ? '[err] ' : ''}${l.line}`;
}

export async function runLogs(argv: string[]): Promise<void> {
  const opts = parseLogsArgs(argv);
  if (!opts) process.exit(1);

  let failed = false;
  try {
    await sendIpcRequest(
      { type: 'logs', name: opts.name, lines: opts.lines, follow: opts.follow },
      (msg) => {
        if (msg.type === 'log') {
          const out = formatLine(msg.line);
          if (msg.line.stream === 'stderr') console.error(out);
          else console.log(out);
        } else if (msg.type === 'error') {
          console.error(`Error: ${msg.message}`);
          failed = true;
        }
      },
    );
  } catch (err) {
    console.error(isNoInstanceError(err) ? err.message : `Error: ${String(err)}`);
    process.exit(1);
  }
  if (failed) process.exit(1);
}
