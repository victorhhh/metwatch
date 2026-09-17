// ---------------------------------------------------------------------------
// CLI command: wait
//
// Block until a managed process is ready (log pattern and/or open port).
// Exit 0 when ready, 1 on crash/stop/timeout — handy in scripts and for agents:
//   mw start server.ts --name api --detach && mw wait api --port 3000
// ---------------------------------------------------------------------------

import { HELP_WAIT } from '../help.ts';
import { EXIT_FAILURE, EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { waitUntilReady } from '../../core/wait.ts';
import { parseDuration } from '../../utils/duration.ts';

export async function runWait(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    log:     { type: 'string' },
    port:    { type: 'string' },
    timeout: { type: 'string' },
    json:    { type: 'boolean' },
  }, HELP_WAIT);
  if (values.help) return void console.log(HELP_WAIT);

  const json = values.json === true;
  const [name] = positionals;
  if (!name) fail('missing process name', { json, code: EXIT_USAGE, help: HELP_WAIT });

  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) {
    fail('--port must be between 1 and 65535', { json, code: EXIT_USAGE });
  }
  const timeoutMs = parseDuration(values.timeout ?? '60s');
  if (timeoutMs === null || timeoutMs <= 0) fail('--timeout must be a duration like 30s or 2m', { json, code: EXIT_USAGE });

  let result;
  try {
    result = await waitUntilReady({ name, log: values.log, port, timeoutMs });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }

  if (json) printJson(result);
  else if (result.ready) console.log(`[MetWatch] ${name} is ready after ${(result.elapsedMs / 1000).toFixed(1)}s${result.matchedLine ? `: ${result.matchedLine}` : ''}`);
  else process.stderr.write(`[MetWatch] ${name} is not ready: ${result.reason}\n`);
  process.exit(result.ready ? 0 : EXIT_FAILURE);
}
