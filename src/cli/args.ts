// ---------------------------------------------------------------------------
// CLI argument router
//
// Dispatches on the first positional argument. Command modules are imported
// lazily so lightweight commands (list, logs, snapshot, mcp…) never load the
// Ink/React dashboard. Each command parses its own flags strictly.
// ---------------------------------------------------------------------------

import { COMMAND_HELP, HELP_ROOT } from './help.ts';
import { disposeLocalBackend, enableLocalBackend } from '../core/local-backend.ts';
import { EXIT_USAGE } from './output.ts';
import { getVersion } from '../utils/version.ts';

// `mw --remote <name>` is shorthand for `mw monitor --remote <name>`.
const argv = process.argv.slice(2);
const rawArgs = argv[0] === '--remote' ? ['monitor', ...argv] : argv;
const subIndex = rawArgs.findIndex(a => !a.startsWith('-'));
const subcommand = subIndex === -1 ? undefined : rawArgs[subIndex];
const topFlags = subIndex === -1 ? rawArgs : rawArgs.slice(0, subIndex);
const subArgs = subIndex === -1 ? [] : rawArgs.slice(subIndex + 1);

if (topFlags.includes('--version') || topFlags.includes('-v')) {
  console.log(`metwatch ${getVersion()}`);
  process.exit(0);
}

if (topFlags.includes('--help') || topFlags.includes('-h')) {
  console.log(subcommand ? COMMAND_HELP[subcommand] ?? HELP_ROOT : HELP_ROOT);
  process.exit(0);
}

// Commands that can serve PM2 apps without a running MetWatch instance.
const LOCAL_BACKEND_COMMANDS = new Set(['list', 'logs', 'stop', 'restart', 'reload', 'remove', 'delete', 'wait', 'snapshot', 'mcp']);
if (subcommand && LOCAL_BACKEND_COMMANDS.has(subcommand)) enableLocalBackend();

switch (subcommand) {
  case undefined:
  case 'monitor': {
    const { runMonitor } = await import('./commands/monitor.ts');
    await runMonitor(subArgs);
    break;
  }
  case 'start': {
    const { runStart } = await import('./commands/start.ts');
    await runStart(subArgs);
    break;
  }
  case 'list': {
    const { runList } = await import('./commands/list.ts');
    await runList(subArgs);
    break;
  }
  case 'logs': {
    const { runLogs } = await import('./commands/logs.ts');
    await runLogs(subArgs);
    break;
  }
  case 'stop': {
    const { runStop } = await import('./commands/stop.ts');
    await runStop(subArgs);
    break;
  }
  case 'restart': {
    const { runRestart } = await import('./commands/stop.ts');
    await runRestart(subArgs);
    break;
  }
  case 'reload': {
    const { runReload } = await import('./commands/stop.ts');
    await runReload(subArgs);
    break;
  }
  case 'remove':
  case 'delete': { // the name PM2 users will try
    const { runRemove } = await import('./commands/stop.ts');
    await runRemove(subArgs);
    break;
  }
  case 'history': {
    const { runHistory } = await import('./commands/history.ts');
    await runHistory(subArgs);
    break;
  }
  case 'events': {
    const { runEvents } = await import('./commands/history.ts');
    await runEvents(subArgs);
    break;
  }
  case 'wait': {
    const { runWait } = await import('./commands/wait.ts');
    await runWait(subArgs);
    break;
  }
  case 'snapshot': {
    const { runSnapshot } = await import('./commands/snapshot.ts');
    await runSnapshot(subArgs);
    break;
  }
  case 'daemon': {
    const { runDaemonCommand } = await import('./commands/daemon.ts');
    await runDaemonCommand(subArgs);
    break;
  }
  case 'web': {
    const { runWeb } = await import('./commands/web.ts');
    await runWeb(subArgs);
    break;
  }
  case 'user': {
    const { runUser } = await import('./commands/accounts.ts');
    await runUser(subArgs);
    break;
  }
  case 'token': {
    const { runToken } = await import('./commands/accounts.ts');
    await runToken(subArgs);
    break;
  }
  case 'remote': {
    const { runRemote } = await import('./commands/remote.ts');
    await runRemote(subArgs);
    break;
  }
  case 'save': {
    const { runSave } = await import('./commands/save.ts');
    await runSave(subArgs);
    break;
  }
  case 'startup': {
    const { runStartup } = await import('./commands/startup.ts');
    await runStartup(subArgs);
    break;
  }
  case 'mcp': {
    const { runMcpCommand } = await import('./commands/mcp.ts');
    await runMcpCommand(subArgs);
    // The MCP server keeps running until stdin closes; nothing to dispose here.
    break;
  }
  case '__daemon': {
    // Internal: body of the detached daemon process (see core/daemon.ts).
    const { runDaemon, parseDaemonArgs } = await import('../core/daemon.ts');
    await runDaemon({ ...parseDaemonArgs(subArgs), version: getVersion() });
    break;
  }
  case 'help': {
    const target = subArgs[0];
    console.log(target && COMMAND_HELP[target] ? COMMAND_HELP[target] : HELP_ROOT);
    break;
  }
  default:
    process.stderr.write(`Error: unknown command "${subcommand}"\n\n${HELP_ROOT}\n`);
    process.exit(EXIT_USAGE);
}

// Short-lived commands end here: close PM2 connections so the process can exit.
if (subcommand !== 'mcp' && subcommand !== 'web' && subcommand !== 'monitor' && subcommand !== undefined && subcommand !== 'start' && subcommand !== '__daemon') {
  await disposeLocalBackend();
}
