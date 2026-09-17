// ---------------------------------------------------------------------------
// Per-user data directory for state that must survive restarts: monitor
// history and events, the saved process list (`mw save`) and startup
// launchers.
//
//   METWATCH_HOME          override (tests, portable setups)
//   Windows                %LOCALAPPDATA%\metwatch
//   macOS                  ~/Library/Application Support/metwatch
//   Linux and others       $XDG_STATE_HOME/metwatch or ~/.local/state/metwatch
//
// Created with mode 0700: the saved process list can contain environment
// variables passed with --env.
// ---------------------------------------------------------------------------

import os from 'os';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

export function dataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env['METWATCH_HOME'];
  if (override) return override;
  const home = os.homedir();
  if (platform === 'win32') return join(env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local'), 'metwatch');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'metwatch');
  return join(env['XDG_STATE_HOME'] ?? join(home, '.local', 'state'), 'metwatch');
}

/** Create the data directory (private to the user) and return it. */
export function ensureDataDir(): string {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Write a file atomically (temp file + rename) so a crash never leaves a
 * half-written file behind. `mode` applies on macOS/Linux.
 */
export function writeFileAtomic(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  if (process.platform !== 'win32') chmodSync(tmp, mode);
  renameSync(tmp, path);
}
