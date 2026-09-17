// ---------------------------------------------------------------------------
// CLI command: startup [install | remove | status]
//
// Installs a per-user startup entry that runs the daemon with --resurrect
// (see core/startup.ts for what is written on each OS).
// ---------------------------------------------------------------------------

import os from 'os';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { HELP_STARTUP } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { selfCommand } from '../../core/daemon.ts';
import { savedProcessesPath } from '../../core/saved.ts';
import { startupPlan, type StartupPlan } from '../../core/startup.ts';
import { ensureDataDir } from '../../utils/paths.ts';

function run(cmd: string[]): { ok: boolean; output: string } {
  try {
    const res = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
    return { ok: res.exitCode === 0, output: `${res.stdout.toString()}${res.stderr.toString()}`.trim() };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

export async function runStartup(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    cwd:  { type: 'string' },
    web:  { type: 'boolean' },
    json: { type: 'boolean' },
  }, HELP_STARTUP);
  if (values.help) return void console.log(HELP_STARTUP);
  const json = values.json === true;
  const action = positionals[0] ?? 'install';

  const plan = startupPlan({
    platform: process.platform,
    home: os.homedir(),
    ...(process.env['APPDATA'] ? { appData: process.env['APPDATA'] } : {}),
    ...(process.env['XDG_CONFIG_HOME'] ? { xdgConfig: process.env['XDG_CONFIG_HOME'] } : {}),
    exec: selfCommand().exec,
    execArgs: selfCommand().args,
    cwd: resolve(values.cwd ?? process.cwd()),
    path: process.env['PATH'] ?? '',
    web: values.web === true,
    logFile: join(ensureDataDir(), 'launchd.log'),
  });
  if ('error' in plan) fail(plan.error, { json });

  switch (action) {
    case 'install':
      return install(plan, json);
    case 'remove':
    case 'uninstall':
      return remove(plan, json);
    case 'status': {
      const installed = existsSync(plan.file);
      const current = installed ? readFileSync(plan.file, 'utf-8') : null;
      if (json) return printJson({ installed, kind: plan.kind, file: plan.file, upToDate: current === plan.content });
      console.log(installed
        ? `[MetWatch] Startup is installed (${plan.kind}): ${plan.file}`
        : '[MetWatch] Startup is not installed. Run `mw startup` to start MetWatch automatically.');
      return;
    }
    default:
      fail(`unknown startup action "${action}" (expected install, remove or status)`, { json, code: EXIT_USAGE, help: HELP_STARTUP });
  }
}

function install(plan: StartupPlan, json: boolean): void {
  try {
    // Only create missing folders: Bun on Windows reports EEXIST for some
    // existing system folders (the Startup folder) even with recursive.
    if (!existsSync(dirname(plan.file))) mkdirSync(dirname(plan.file), { recursive: true });
    writeFileSync(plan.file, plan.content, { mode: 0o644 });
  } catch (err) {
    fail(`could not write ${plan.file}: ${err instanceof Error ? err.message : String(err)}`, { json });
  }
  const steps = plan.enable.map(cmd => ({ cmd: cmd.join(' '), ...run(cmd) }));
  const failed = steps.find(s => !s.ok);
  if (failed) {
    fail(`wrote ${plan.file}, but \`${failed.cmd}\` failed: ${failed.output || 'unknown error'}`, { json });
  }
  const saved = existsSync(savedProcessesPath());
  if (json) return printJson({ installed: true, kind: plan.kind, file: plan.file, savedProcesses: saved, notes: plan.notes });
  console.log(`[MetWatch] Startup installed: ${plan.file}`);
  for (const note of plan.notes) console.log(`[MetWatch] ${note}`);
  console.log(saved
    ? '[MetWatch] Processes saved with `mw save` will be started again.'
    : '[MetWatch] Tip: run `mw save` to have your running processes started again.');
  console.log('[MetWatch] PM2 apps start with PM2 itself (`pm2 startup`); MetWatch picks them up automatically.');
}

function remove(plan: StartupPlan, json: boolean): void {
  if (!existsSync(plan.file)) {
    if (json) return printJson({ installed: false, removed: false });
    console.log('[MetWatch] Startup is not installed.');
    return;
  }
  // Disabling may fail if the unit was never loaded; the file is removed regardless.
  for (const cmd of plan.disable) run(cmd);
  try {
    unlinkSync(plan.file);
  } catch (err) {
    fail(`could not remove ${plan.file}: ${err instanceof Error ? err.message : String(err)}`, { json });
  }
  if (plan.kind === 'systemd-user') run(['systemctl', '--user', 'daemon-reload']);
  if (json) return printJson({ installed: false, removed: true, file: plan.file });
  console.log(`[MetWatch] Startup removed (${plan.file}).`);
  console.log(plan.kind === 'windows-startup-folder'
    ? '[MetWatch] A running daemon keeps running; stop it with `mw daemon stop`.'
    : '[MetWatch] The service was stopped along with its daemon.');
}
