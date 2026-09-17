// ---------------------------------------------------------------------------
// CLI command: mcp — run the MCP server over stdio.
// ---------------------------------------------------------------------------

import { HELP_MCP } from '../help.ts';
import { EXIT_USAGE, parseCommandArgs } from '../output.ts';

export async function runMcpCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, { 'allow-exec': { type: 'boolean' } }, HELP_MCP);
  if (values.help) {
    // stderr: stdout is reserved for the protocol if a client started us.
    process.stderr.write(HELP_MCP + '\n');
    return;
  }
  if (positionals.length > 0) {
    process.stderr.write(`Error: unexpected argument "${positionals[0]}"\n\n${HELP_MCP}\n`);
    process.exit(EXIT_USAGE);
  }
  const { runMcpServer } = await import('../../mcp/server.ts');
  await runMcpServer({ allowExec: values['allow-exec'] === true });
}
