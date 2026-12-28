// ---------------------------------------------------------------------------
// CLI Help Text
// ---------------------------------------------------------------------------

export const HELP_ROOT = `\
MetWatch — terminal process monitoring & management tool

Usage:
  mw [command] [options]

Dashboards:
  monitor                  Open the terminal dashboard (default command)
  web                      Open the web dashboard (local, or --remote with sign-in)
  start <file>             Run a script as a managed process (TUI, or --detach)

Managed processes (MetWatch's own, PM2 apps as pm2:<name>, containers as docker:<name>):
  list                     Show managed processes
  logs <name|all>          Print or follow logs
  stop <name|all>          Stop managed process(es)
  restart <name|all>       Restart managed process(es)
  reload <name>            Zero-downtime reload (PM2 cluster apps)
  remove <name>            Stop a process and take it off the list
  wait <name>              Wait until a process is ready (log line / port)
  history <name>           CPU / memory history (last 24h, per minute)
  events [name]            Lifecycle events and alerts
  daemon start|stop|status Run managed processes in the background, no TUI
  save                     Remember running processes (restored by --resurrect)
  user / token             Accounts for remote access to the web dashboard
  remote add|list|open     Watch other servers (terminal dashboard, status)
  startup [remove|status]  Start the daemon automatically when you sign in

System & agents:
  snapshot                 Print system metrics and top processes once
  mcp                      Run an MCP server over stdio for AI agents

Options:
  -h, --help               Show help (also: mw help <command>)
  -v, --version            Print version
  --json                   Machine-readable output (most commands)

Exit codes: 0 success · 1 failure · 2 usage error

Examples:
  mw                                   Open the terminal dashboard
  mw web                               Open the web dashboard (PM2 apps included)
  mw start server.ts --name api --detach
  mw wait api --port 3000 --timeout 30s
  mw logs api --since 5m --grep error --json
  mw snapshot --json --top 5
  mw logs pm2:web --grep error        PM2 apps work without a MetWatch instance
  mw restart docker:api               Containers are managed the same way

PM2:    apps of a running PM2 daemon appear automatically as pm2:<name>.
Docker: containers of a reachable engine appear as docker:<name>.
        "all" targets MetWatch processes only; "pm2:all" and "docker:all"
        target every PM2 app / container. MetWatch never creates or deletes
        them, and never removes a container.
`;

export const HELP_MONITOR = `\
Usage:
  mw monitor [--remote <name>]

Open the TUI dashboard. Requires an interactive terminal; without one, prints
a one-time snapshot instead (see "mw snapshot"). If a daemon is running, the
dashboard attaches to it and quitting leaves its processes running.

With --remote <name>, shows a server saved with \`mw remote add\` instead of
this machine (same as \`mw remote open <name>\`).
`;

export const HELP_START = `\
Usage:
  mw start <file> [options]

Launch a script as a managed process. By default opens the dashboard (and the
process stops when you quit). With --detach, hands it to the background daemon
(starting one if needed) and returns immediately.

The runtime is inferred from the file extension unless --runtime is provided:
  .ts / .tsx → bun    .js / .mjs / .cjs → node    .py → python    other → executed directly

Options:
  --name <label>      Process name  (default: basename of <file>)
  --runtime <cmd>     Override the inferred runtime executable
  --no-restart        Disable auto-restart on crash
  --cwd <dir>         Working directory for the child process
  --env KEY=VALUE     Set an environment variable (repeatable)
  --inspect           Enable the Runtime panel (heap, event-loop lag) for
                      Node/Bun scripts. Opens a debugger port on localhost.
  --cron <expr>       Restart on a schedule, e.g. "0 4 * * *" (local time;
                      six fields put seconds first). A stopped process is
                      left alone.
  --watch [path]      Restart when files change (repeatable). No value
                      watches the working directory. node_modules, .git,
                      dist, dotfiles and *.log are always ignored.
  --watch-ignore <g>  Extra glob to ignore while watching (repeatable)
  --detach, -d        Run in the background daemon instead of the dashboard
  --json              With --detach: print the started process as JSON

Examples:
  mw start server.ts
  mw start app.py --name api --no-restart
  mw start worker.js --cwd ./workers --env PORT=4000 --detach
  mw start server.ts --watch src --watch-ignore "**/*.test.ts" --detach
  mw start report.ts --cron "0 4 * * *" --detach
`;

export const HELP_LIST = `\
Usage:
  mw list [--json]

Show managed processes: MetWatch's own (from the running instance), PM2 apps
as pm2:<name> and Docker containers as docker:<name> (from the instance, or
straight from PM2 / the engine). Without a running instance, processes defined
in metwatch.config.json are listed as stopped.
`;

export const HELP_LOGS = `\
Usage:
  mw logs <name|all> [options]

Print buffered stdout/stderr of managed processes from the running instance.

Options:
  --follow, -f          Keep streaming new lines (Ctrl+C to exit)
  --lines, -n <n>       Number of buffered lines to show  (default: 50)
  --since <duration>    Only lines newer than this, e.g. 30s, 5m, 2h
  --grep <regex>        Only lines matching this pattern (case-insensitive)
  --json                One JSON object per line: {id, stream, line, timestamp}

Examples:
  mw logs api
  mw logs all --since 10m --grep "error|warn"
  mw logs api -f --json
`;

export const HELP_STOP = `\
Usage:
  mw stop <name|all> [--json]

Gracefully stop managed process(es) (SIGTERM) in the running instance. They
are not auto-restarted.
`;

export const HELP_RESTART = `\
Usage:
  mw restart <name|all> [--json]

Restart managed process(es) in the running instance.
`;

export const HELP_RELOAD = `\
Usage:
  mw reload <name|pm2:all> [--json]

Zero-downtime reload: PM2 cluster apps reload one instance at a time. PM2 apps
in fork mode and MetWatch processes are restarted instead.

Examples:
  mw reload pm2:web
`;

export const HELP_REMOVE = `\
Usage:
  mw remove <name> [--json]      (also: mw delete)

Stop a MetWatch process and take it off the list, including the list saved
with \`mw save\`. Files, logs and history are kept. A process defined in
metwatch.config.json comes back the next time MetWatch starts, until you delete
it there.

PM2 apps and containers are not removed: use \`pm2 delete\` or \`docker rm\`.
`;

export const HELP_HISTORY = `\
Usage:
  mw history <name> [--last <duration>] [--json]

CPU and memory of a managed process, sampled once per minute by the running
instance (dashboard or daemon). The last 24h are kept in memory and everything
else in its database (history.retentionDays, 30 by default).

Options:
  --last <duration>   Time window, e.g. 30m, 6h, 7d  (default: 1h, max: 90d)
  --json              {name, minutes, points: [{at, cpu, memory}]}
`;

export const HELP_EVENTS = `\
Usage:
  mw events [name] [--since <duration>] [--limit <n>] [--json]

Lifecycle events (started, stopped, crashed, restarted) and alerts recorded by
the running instance. Alerts (crash, crash loop, memory limit) are configured
in metwatch.config.json under "alerts" and can be sent to webhooks.
`;

export const HELP_WEB = `Usage:
  mw web [--port <n>] [--no-open] [--allow-exec] [--remote [--listen <ip>]]
  mw web cert [--regenerate] [--json]

Open the MetWatch web dashboard: system metrics, managed processes and PM2
apps with history charts, live logs, events, restart / reload / stop, starting
configured processes and alert settings.

The dashboard listens on 127.0.0.1 only and is protected by a one-time token
in the printed link. It attaches to the running MetWatch instance and starts
the daemon if none runs. Ctrl+C stops the dashboard; processes keep running.
If the daemon already serves the dashboard (mw daemon start --web), this
prints and opens its link instead.

Remote access (--remote, or "web": { "remote": true }): listens on the network
over HTTPS and asks for a username and password. Create accounts first with
\`mw user add <name> --role admin|viewer\`. Without a certificate configured,
MetWatch creates a self-signed one; \`mw web cert\` shows its fingerprint so
people can check it the first time their browser warns about it.

Without --remote it stays private; on a server use an SSH tunnel instead:
  ssh -N -L 9615:127.0.0.1:9615 you@server     then open the printed link

Options:
  --port <n>      Port to listen on  (default: 9615, or a free port if busy)
  --no-open       Don't open the browser
  --allow-exec    Allow starting new commands from the dashboard (off by
                  default; configured processes can always be started)
  --remote        Accept remote sign-ins (HTTPS, users and roles)
  --listen <ip>   Address for remote access (default: 0.0.0.0, all interfaces)
  --regenerate    With cert: replace the self-signed certificate
`;

export const HELP_REMOTE = `\
Usage:
  mw remote add <name> <address> [--user <name>] [--viewer] [--fingerprint <sha256>] [--yes]
  mw remote list [--json]
  mw remote open <name>
  mw remote remove <name>

Watch servers that run MetWatch with remote access (on the server:
\`mw daemon start --web --remote\` and \`mw user add\`).

  add      Signs in once and saves a token for this computer. <address> is
           "server", "server:9615" or a full https:// URL. For self-signed
           certificates it shows the fingerprint to compare with
           \`mw web cert\` on the server, then pins it.
  list     Every saved server with CPU, memory, disk, processes and alerts.
  open     The terminal dashboard of that server (actions follow your role).
  remove   Forgets the server and revokes its token there.

Options:
  --user <name>          Username (asked for otherwise)
  --viewer               Ask for a read-only token even if the user is admin
  --fingerprint <sha256> Expected certificate fingerprint (non-interactive)
  --yes, -y              Trust the certificate shown without asking
`;

export const HELP_USER = `\
Usage:
  mw user add <name> [--role admin|viewer]
  mw user list [--json]
  mw user passwd <name>
  mw user role <name> <admin|viewer>
  mw user remove <name>
  mw user 2fa <name> [--disable]

Accounts for remote access to the web dashboard (--remote). Admins can do
everything; viewers can look at metrics, processes, logs and events but not
change anything. The first user is an admin; later ones default to viewer.
Passwords (10+ characters) are asked for without echo, or read from stdin.

"mw user 2fa" turns on two-factor sign-in: it prints an otpauth:// URI for an
authenticator app (shown once), and sign-ins then ask for the 6-digit code.
Run it again with --disable on this machine if the phone is lost.

Changes apply to a running daemon right away. Removing a user also removes
their tokens and ends their sessions.
`;

export const HELP_TOKEN = `\
Usage:
  mw token create --user <name> [--name <label>] [--role viewer] [--json]
  mw token list [--json]
  mw token revoke <id|name>

API tokens let the remote terminal (\`mw remote\`) and central dashboards reach
this server without a password. A token never has more rights than its user.
The secret is shown once; only a hash is stored.
`;

export const HELP_SAVE = `\
Usage:
  mw save [--json]

Remember the MetWatch processes running now (command, arguments, directory,
environment) so they start again with \`mw daemon start --resurrect\` or at
sign-in after \`mw startup\`. Saving again replaces the list. PM2 apps are not
included: save those with \`pm2 save\`.

The list is stored privately in MetWatch's data directory.
`;

export const HELP_STARTUP = `\
Usage:
  mw startup [install] [--cwd <dir>] [--web] [--json]
  mw startup remove [--json]
  mw startup status [--json]

Start the MetWatch daemon automatically, with the processes saved by
\`mw save\`. No administrator rights needed:
  Windows   a launcher in your Startup folder (runs when you sign in)
  Linux     a systemd user service (add \`loginctl enable-linger $USER\` to
            start at boot without signing in)
  macOS     a LaunchAgent (runs when you sign in)

Options:
  --cwd <dir>   Directory whose metwatch.config.json the daemon loads
                (default: current directory)
  --web         Also serve the web dashboard (open it with \`mw web\`)
`;

export const HELP_WAIT = `\
Usage:
  mw wait <name> [options]

Block until a managed process is ready, then exit 0. Exits 1 if it crashes,
stops or the timeout expires. With no condition, waits for it to be running.

Options:
  --log <regex>         Ready when a log line of the current run matches
  --port <n>            Ready when localhost:<n> accepts TCP connections
  --timeout <duration>  Give up after this long  (default: 60s)
  --json                Print {ready, name, elapsedMs, reason?, matchedLine?, process}

Examples:
  mw start server.ts --name api --detach && mw wait api --port 3000
  mw wait api --log "listening on" --timeout 2m
`;

export const HELP_SNAPSHOT = `\
Usage:
  mw snapshot [--json] [--top <n>]

Print CPU, memory, disk, network, top processes and managed processes once.
Uses the running instance when there is one; otherwise samples locally
(takes about a second, because rates need two readings).

Options:
  --top <n>    Processes listed per ranking  (default: 10, max: 100)
  --json       Full snapshot as JSON
`;

export const HELP_DAEMON = `\
Usage:
  mw daemon start [--cwd <dir>] [--web] [--port <n>] [--resurrect] [--json]
  mw daemon stop [--json]
  mw daemon status [--json]

The daemon runs managed processes in the background without a dashboard, so
they survive closing the terminal. It loads metwatch.config.json from --cwd
(default: current directory) and starts its managedProcesses. Opening "mw"
while it runs attaches the dashboard to it.

Only one MetWatch instance per user owns managed processes: stop an open
dashboard before starting the daemon.

Options:
  --web          Serve the web dashboard from the daemon, always on while it
                 runs (config: "web": { "enabled": true }). Get the link with
                 \`mw web\`.
  --port <n>     Web dashboard port (default: 9615)
  --resurrect    Also start the processes saved with \`mw save\`
  --remote       Serve the web dashboard for remote sign-in (needs --web and a
                 user: \`mw user add\`)
  --listen <ip>  Address for remote access (default: 0.0.0.0)
`;

export const HELP_MCP = `\
Usage:
  mw mcp [--allow-exec]

Run a Model Context Protocol server over stdio, for AI agents and editors.

Tools: get_system_metrics, list_processes, list_managed, get_logs,
       wait_until_ready, start_process, stop_process, restart_process,
       reload_process, get_process_history, get_events, daemon_status

PM2 apps are available as pm2:<name> in every tool.

By default start_process can only start processes defined in
metwatch.config.json (by name). --allow-exec also lets agents start arbitrary
commands, which run as your user.

Example client configuration:
  { "mcpServers": { "metwatch": { "command": "mw", "args": ["mcp"] } } }
`;

export const COMMAND_HELP: Record<string, string> = {
  web:      HELP_WEB,
  save:     HELP_SAVE,
  user:     HELP_USER,
  remote:   HELP_REMOTE,
  token:    HELP_TOKEN,
  startup:  HELP_STARTUP,
  reload:   HELP_RELOAD,
  remove:   HELP_REMOVE,
  delete:   HELP_REMOVE,
  history:  HELP_HISTORY,
  events:   HELP_EVENTS,
  monitor:  HELP_MONITOR,
  start:    HELP_START,
  list:     HELP_LIST,
  logs:     HELP_LOGS,
  stop:     HELP_STOP,
  restart:  HELP_RESTART,
  wait:     HELP_WAIT,
  snapshot: HELP_SNAPSHOT,
  daemon:   HELP_DAEMON,
  mcp:      HELP_MCP,
};
