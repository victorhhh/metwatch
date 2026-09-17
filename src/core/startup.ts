// ---------------------------------------------------------------------------
// Startup — start the daemon automatically when the user signs in, like
// `pm2 startup`, without administrator rights:
//
//   Windows  Startup folder launcher (MetWatch.cmd), runs at sign-in
//   Linux    systemd user unit (metwatch.service); with `loginctl enable-linger`
//            it starts at boot, before anyone signs in
//   macOS    LaunchAgent (dev.metwatch.daemon.plist), runs at sign-in
//
// The daemon runs with --resurrect, so processes saved with `mw save` come
// back. This file only builds the plan (pure, tested); the CLI applies it.
// ---------------------------------------------------------------------------

import { join } from 'path';
import { daemonArgs } from './daemon.ts';

export interface StartupInput {
  platform: NodeJS.Platform;
  home:     string;
  /** %APPDATA% (Windows) */
  appData?: string;
  /** XDG_CONFIG_HOME (Linux) */
  xdgConfig?: string;
  /** How to run MetWatch: the compiled binary, or bun plus bin/mw.ts */
  exec:     string;
  execArgs: string[];
  /** Daemon working directory (its metwatch.config.json) */
  cwd:      string;
  /** PATH for the daemon, so managed processes find node, python… */
  path:     string;
  web:      boolean;
  /** Where launchd writes daemon output (macOS) */
  logFile:  string;
}

export interface StartupPlan {
  kind:    'windows-startup-folder' | 'systemd-user' | 'launchd-agent';
  file:    string;
  content: string;
  /** Run after writing the file */
  enable:  string[][];
  /** Run before deleting the file */
  disable: string[][];
  notes:   string[];
}

const cmdQuote = (s: string): string => `"${s.replace(/"/g, '""')}"`;
// systemd expands %-specifiers everywhere, so a literal % is written as %%.
const systemdEscape = (s: string): string => s.replace(/%/g, '%%');
const systemdQuote = (s: string): string => `"${systemdEscape(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function startupPlan(input: StartupInput): StartupPlan | { error: string } {
  const args = [...input.execArgs, ...daemonArgs(input.cwd, { resurrect: true, ...(input.web ? { web: true } : {}) })];

  switch (input.platform) {
    case 'win32': {
      const appData = input.appData ?? join(input.home, 'AppData', 'Roaming');
      const file = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'MetWatch.cmd');
      // `daemon start` spawns the daemon hidden and exits, so the minimized
      // window only exists for a moment.
      const startArgs = [...input.execArgs, 'daemon', 'start', '--resurrect', '--cwd', input.cwd, ...(input.web ? ['--web'] : [])];
      const content = [
        '@echo off',
        'rem Created by `mw startup`. Remove with `mw startup remove`.',
        `cd /d ${cmdQuote(input.cwd)}`,
        `start "" /min ${[input.exec, ...startArgs].map(cmdQuote).join(' ')}`,
        '',
      ].join('\r\n');
      return {
        kind: 'windows-startup-folder', file, content, enable: [], disable: [],
        notes: ['MetWatch starts when you sign in to Windows.'],
      };
    }

    case 'linux': {
      const configHome = input.xdgConfig ?? join(input.home, '.config');
      const file = join(configHome, 'systemd', 'user', 'metwatch.service');
      const content = [
        '# Created by `mw startup`. Remove with `mw startup remove`.',
        '[Unit]',
        'Description=MetWatch daemon (managed processes, history, alerts)',
        'After=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        // WorkingDirectory takes a plain path: quotes are rejected, spaces are fine.
        `WorkingDirectory=${systemdEscape(input.cwd)}`,
        `Environment=${systemdQuote(`PATH=${input.path}`)}`,
        `ExecStart=${[input.exec, ...args].map(systemdQuote).join(' ')}`,
        'Restart=on-failure',
        'RestartSec=10',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n');
      return {
        kind: 'systemd-user', file, content,
        enable: [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'metwatch.service']],
        disable: [['systemctl', '--user', 'disable', '--now', 'metwatch.service']],
        notes: [
          'MetWatch starts with your user session (systemd --user).',
          'To start it at boot without signing in, run once: loginctl enable-linger $USER',
        ],
      };
    }

    case 'darwin': {
      const file = join(input.home, 'Library', 'LaunchAgents', 'dev.metwatch.daemon.plist');
      const content = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<!-- Created by `mw startup`. Remove with `mw startup remove`. -->',
        '<plist version="1.0">',
        '<dict>',
        '  <key>Label</key><string>dev.metwatch.daemon</string>',
        '  <key>ProgramArguments</key>',
        '  <array>',
        ...[input.exec, ...args].map(a => `    <string>${xml(a)}</string>`),
        '  </array>',
        `  <key>WorkingDirectory</key><string>${xml(input.cwd)}</string>`,
        '  <key>EnvironmentVariables</key>',
        `  <dict><key>PATH</key><string>${xml(input.path)}</string></dict>`,
        '  <key>RunAtLoad</key><true/>',
        '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
        `  <key>StandardErrorPath</key><string>${xml(input.logFile)}</string>`,
        '</dict>',
        '</plist>',
        '',
      ].join('\n');
      return {
        kind: 'launchd-agent', file, content,
        enable: [['launchctl', 'load', '-w', file]],
        disable: [['launchctl', 'unload', '-w', file]],
        notes: ['MetWatch starts when you sign in to macOS.'],
      };
    }

    default:
      return { error: `Automatic startup isn't supported on ${input.platform}. Run \`mw daemon start --resurrect\` from your init system.` };
  }
}
