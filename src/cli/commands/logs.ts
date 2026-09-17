// ---------------------------------------------------------------------------
// CLI command: logs
//
// Buffered (and optionally live) stdout/stderr of managed processes from the
// running instance, with time and pattern filters. `--json` streams NDJSON.
// ---------------------------------------------------------------------------

import { HELP_LOGS } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs } from '../output.ts';
import { compileGrep, MAX_GREP_LENGTH, type IpcRequest } from '../../core/ipc.ts';
import { sendIpcRequest } from '../../core/ipc-client.ts';
import { parseDuration } from '../../utils/duration.ts';
import type { LogLine } from '../../core/log-manager.ts';

function formatLine(l: LogLine, showId: boolean): string {
  const time = new Date(l.timestamp).toLocaleTimeString([], { hour12: false });
  return `${time} ${showId ? `[${l.id}] ` : ''}${l.stream === 'stderr' ? '! ' : ''}${l.line}`;
}

export async function runLogs(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    follow: { type: 'boolean', short: 'f' },
    lines:  { type: 'string', short: 'n' },
    since:  { type: 'string' },
    grep:   { type: 'string' },
    json:   { type: 'boolean' },
  }, HELP_LOGS);
  if (values.help) return void console.log(HELP_LOGS);

  const json = values.json === true;
  const [name] = positionals;
  if (!name) fail('missing process name (or "all")', { json, code: EXIT_USAGE, help: HELP_LOGS });

  const lines = values.lines === undefined ? 50 : Number(values.lines);
  if (!Number.isInteger(lines) || lines < 1) fail('--lines must be a positive integer', { json, code: EXIT_USAGE });

  const req: IpcRequest = { type: 'logs', name, lines, follow: values.follow === true };
  if (values.since !== undefined) {
    const ms = parseDuration(values.since);
    if (ms === null) fail(`--since must be a duration like 30s, 5m or 2h, got: ${values.since}`, { json, code: EXIT_USAGE });
    req.since = Date.now() - ms;
  }
  if (values.grep !== undefined) {
    if (values.grep.length > MAX_GREP_LENGTH) fail(`--grep is limited to ${MAX_GREP_LENGTH} characters`, { json, code: EXIT_USAGE });
    try {
      compileGrep(values.grep);
    } catch (err) {
      fail(`invalid --grep pattern: ${err instanceof Error ? err.message : String(err)}`, { json, code: EXIT_USAGE });
    }
    req.grep = values.grep;
  }

  let error: string | null = null;
  try {
    await sendIpcRequest(req, (msg) => {
      if (msg.type === 'log') {
        if (json) process.stdout.write(JSON.stringify(msg.line) + '\n');
        else if (msg.line.stream === 'stderr') console.error(formatLine(msg.line, name === 'all'));
        else console.log(formatLine(msg.line, name === 'all'));
      } else if (msg.type === 'error') {
        error = msg.message;
      }
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
  if (error !== null) fail(error, { json });
}
