# MetWatch

[![npm version](https://img.shields.io/npm/v/metwatch?color=green&label=npm)](https://www.npmjs.com/package/metwatch)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/victorhhh/metwatch/actions/workflows/ci.yml/badge.svg)](https://github.com/victorhhh/metwatch/actions/workflows/ci.yml)
[![Bun >=1.3](https://img.shields.io/badge/bun-%3E%3D1.3-f9f1e1?logo=bun)](https://bun.sh)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#requirements)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/victorhhh/metwatch/pulls)

**MetWatch** is a process monitor and manager with **two dashboards: one in your terminal and one in your browser**. Think `htop` + PM2 in one tool: realtime CPU, memory, disk and network, a full process table, and managed processes with restarts, logs, history and alerts. Already using PM2 or Docker? Those apps and containers show up automatically.

```bash
bun add -g metwatch
mw web      # web dashboard in your browser
mw          # terminal dashboard
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/web-overview-dark.png">
  <img alt="MetWatch web dashboard: live CPU, memory, disk and network, managed processes including PM2 apps, recent events and system load" src="./assets/web-overview-light.png">
</picture>

---

## ✨ Web dashboard — `mw web`

**A free, modern dashboard for your processes and PM2 apps, running on your own machine.** One command, no account, no cloud, no agent to install.

![MetWatch web dashboard: process detail with CPU and memory charts, logs, details and events](./assets/web-process.png)

- **Overview** — live CPU, memory, disk and network with trends, your processes at a glance, recent events and system load
- **Processes** — MetWatch and PM2 apps together (cluster apps as `×N`), search and filters, **restart / reload / stop** with confirmation
- **Process detail** — CPU and memory charts (live, 1h, 6h, 24h), heap and event-loop lag, restarts, uptime, live logs and events
- **Logs** — every process in one live stream, with search, per-process and stdout/stderr filters, pause and resume
- **Events & alerts** — starts, crashes, restarts, crash loops and memory alerts; filter them by application and **open one to see what the process printed in that run**, errors included; **edit alert rules and Slack / Discord / Telegram / webhook targets right in the dashboard**, with a test button
- **Start processes** — launch the apps from your config or saved with `mw save`; new commands too with `--allow-exec`
- **System** — per-core load, disks, network interfaces, top processes
- **Always on** — `mw daemon start --web` keeps the dashboard up with the daemon; history and events survive restarts
- **Light and dark** — follows your system theme; works on mobile screens too
- **Remote access & many servers** — sign in over HTTPS with admin or read-only accounts, open any server's terminal dashboard from your computer, and watch all your servers from one page

| | PM2 on its own | PM2 + MetWatch |
|---|---|---|
| Web dashboard | PM2 Plus: hosted service, account and `pm2 link` | `mw web`: self-hosted and free, local or remote with sign-in |
| Several servers | PM2 Plus | `mw remote add` + Servers page and `mw remote open` |
| Terminal dashboard | `pm2 monit` | Full system + processes dashboard with charts and a details view |
| CPU / memory history | PM2 Plus | 24h per process, in both dashboards and `mw history` |
| Crash & memory alerts | PM2 Plus | Slack, Discord, Telegram or JSON webhooks from your machine |
| Logs | `pm2 logs` | Time and regex filters, web log viewer with search |
| Start on boot | `pm2 startup` + `pm2 save` | `mw startup` + `mw save` for MetWatch processes, no admin rights |
| Wait until ready | — | `mw wait pm2:web --port 3000` |
| AI agents | — | `--json` everywhere + MCP server |

PM2 keeps running your apps exactly as before: MetWatch only reads them and can restart, reload or stop them. It never creates, deletes or kills PM2 apps.

---

## 🖥️ Terminal dashboard — `mw`

For servers over SSH or when you live in the terminal: the whole machine and your processes in one screen, sized exactly to your terminal.

![MetWatch terminal dashboard: CPU cores, memory, disk, network, managed and PM2 apps, process table and logs](./assets/screenshot.png)

Press `Enter` on any process for its details: CPU and memory charts, heap and event-loop lag, latest logs, and start / restart / stop / reload.

![MetWatch terminal process details: PM2 cluster app with CPU and memory charts and live logs](./assets/terminal-detail.png)

---

## Features

- **Web dashboard** — `mw web`: overview, processes with actions, per-process charts, logs, events and system pages, light/dark, local only
- **Live terminal dashboard** — CPU (per-core grid, history, busiest processes), memory (history, swap, top consumers), disks (usage, read/write rates), network (mirrored RX/TX chart, TCP connections)
- **Process table** — sortable, filterable (`/`), All / Watched modes, managed processes highlighted with status
- **Process details** — press `Enter` on any process for CPU/memory charts, status, logs and restart / stop / reload in one view
- **Managed processes** — like PM2: run scripts with auto-restart and exponential back-off, in the dashboard or in a **background daemon** that survives closing the terminal
- **Managed panel** — CPU, memory, uptime and restarts per process; heap and event-loop lag for Node/Bun with `--inspect`
- **Logs** — buffered stdout/stderr, live in the dashboards or from the CLI with time and regex filters
- **Works with PM2** — apps of a running PM2 daemon show up automatically as `pm2:<app>`: both dashboards, logs with filters, `wait`, zero-downtime `reload`, alerts and MCP tools, without replacing PM2
- **Works with Docker** — containers show up as `docker:<name>` with CPU, memory and live logs from the engine, and restart / stop from either dashboard
- **Restarts on a schedule or on file changes** — `--cron "0 4 * * *"` and `--watch src`, per process
- **Log files with rotation** — every managed process's output on disk, rotated and gzipped, next to the live buffer
- **Alerts & history** — Slack, Discord, Telegram or JSON webhooks on crashes, crash loops and memory limits, editable from the web dashboard; per-process CPU/memory history for 24h that survives restarts
- **Runs on its own** — `mw save` + `mw startup` bring your processes back when you sign in or the server boots (Windows, Linux systemd, macOS launchd)
- **Agent friendly** — `--json` output, stable exit codes, `mw wait` for readiness, and a built-in **MCP server** for AI agents and editors
- **Lightweight** — non-overlapping polling, one persistent PowerShell session on Windows instead of a process per poll; the web dashboard only collects data while a browser is open

---

## Requirements

| Requirement | Version |
|---|---|
| [Bun](https://bun.sh) | ≥ 1.3 |
| Terminal | Interactive terminal for the dashboard (CLI commands and MCP work anywhere) |
| OS | macOS, Linux, Windows |

Install Bun if you haven't already:

```bash
curl -fsSL https://bun.sh/install | bash
```

---

## Installation

### Global install (recommended)

```bash
bun add -g metwatch
```

Then run from anywhere:

```bash
mw
```

### Run without installing

```bash
bunx metwatch
```

### From source

```bash
git clone https://github.com/victorhhh/metwatch.git
cd metwatch
bun install
bun run start
```

---

## Quick Start

```bash
# Open the web dashboard (starts the background daemon if needed)
mw web

# Or the terminal dashboard
mw

# Run a server and watch it in the dashboard (stops when you quit)
mw start server.ts

# Run it in the background instead, then wait until it listens
mw start server.ts --name api --detach
mw wait api --port 3000

# Check on it from anywhere
mw list
mw logs api --since 5m --grep error

# One-shot system report (add --json for scripts and agents)
mw snapshot
```

### Keep it running on a server

```bash
mw start server.ts --name api --detach      # your apps, in the background daemon
mw save                                     # remember them
mw startup --web                            # start the daemon (and web dashboard) at boot/sign-in
mw web                                      # get the dashboard link any time
```

### Watch your servers from your computer

```bash
# on each server
mw user add ana --role admin                # asks for a password
mw daemon start --web --remote              # HTTPS on port 9615, sign-in required
mw web cert                                 # certificate fingerprint to compare below

# on your computer
mw remote add prod prod.example.com         # sign in once; checks and pins the certificate
mw remote list                              # CPU, memory, disk, processes and alerts of every server
mw remote open prod                         # the terminal dashboard of prod
mw web                                      # Servers page: all of them, and each one's full dashboard
```

---

## Usage

Run `mw help <command>` for every flag. Commands that talk to managed processes (`list`, `logs`, `stop`, `restart`, `wait`) connect to the running MetWatch instance — the dashboard or the daemon — over a local named pipe (Windows) or unix socket (macOS/Linux). Only one instance per user owns managed processes.

**Output conventions:** most commands accept `--json` (one JSON document on stdout, errors as `{"error": "..."}`; `logs --json` streams one object per line). Human output has no colors. Exit codes: `0` success, `1` failure, `2` usage error.

### `mw` / `mw monitor`

Open the dashboard. If a daemon is running, the dashboard **attaches** to it: you see and control its processes, and quitting leaves them running. Without an interactive terminal (pipes, CI, agents) it prints a snapshot instead of failing.

### `mw web` — web dashboard

Opens the web dashboard in your browser: overview with live CPU, memory, disk and network; processes (MetWatch and PM2) with search, filters, restart / reload / stop; a detail page per process with CPU and memory charts (live, or 1h / 6h / 24h from the history), logs and events; a log viewer with search; the event log; and a system page with cores, disks, interfaces and top processes. It follows your system's light/dark theme, with a toggle.

It also lets you **start processes** (the ones in `metwatch.config.json` or saved with `mw save`) and **edit alert settings**: rules, Slack / Discord / Telegram / JSON targets and a *Send test alert* button. Changes apply immediately and are saved to the instance's `metwatch.config.json`.

It starts the daemon if needed (the dashboard reads everything from it), listens on `127.0.0.1:9615` (`--port <n>`; if that port is taken it picks a free one) and opens the browser (`--no-open` just prints the link). `Ctrl+C` stops the web server; the daemon and its processes keep running. If the daemon already serves the dashboard (`mw daemon start --web`), `mw web` just prints and opens that link.

| Flag | Description | Default |
|---|---|---|
| `--port <n>` | Port on 127.0.0.1 | `9615` |
| `--no-open` | Print the link without opening a browser | off |
| `--allow-exec` | Allow starting **new** commands from the dashboard (configured and saved processes can always be started) | off |

It is **private by default**: it binds to `127.0.0.1`, and the printed link carries a session token that is swapped for an HttpOnly cookie. Requests from other sites or host names are rejected. Don't share the link.

**On a remote server**, keep it that way and use an SSH tunnel (any local port works):

```bash
# on the server
mw daemon start --web        # or: mw web --no-open
mw web --no-open             # prints the link

# on your computer
ssh -N -L 9615:127.0.0.1:9615 you@server
# open the printed link in your browser (use your local port if you picked another)
```

### Remote access — `mw user`, `mw remote`

Run the web dashboard for the network with `--remote` (or `"web": { "remote": true }`). It then:

- **listens on all interfaces** (`--listen <ip>` to choose one) **over HTTPS**. Without a certificate configured MetWatch creates a self-signed one (`mw web cert` shows its fingerprint; `--regenerate` replaces it). Use your own with `"web": { "tls": { "cert": "…", "key": "…" } }`, let MetWatch **get a real one from Let's Encrypt** (below), or put a reverse proxy in front (`"https": false`, `"listen": "127.0.0.1"`, `"trustProxy": true`).
- **asks for a username and password**. Accounts live on the server: **admins** can restart, stop, start processes and change alerts; **viewers** can look at everything but change nothing — the server enforces it, not just the interface.
- **supports two-factor sign-in**: `mw user 2fa <name>` prints an `otpauth://` URI for an authenticator app (shown once) and sign-ins then ask for the 6-digit code. `mw user 2fa <name> --disable` on the server turns it off again.
- **throttles sign-in**: five failed attempts lock that address and that username for 15 minutes.
- **audits**: sign-ins (and failures), tokens created and every change go to `audit.log` in the data directory.

```bash
mw user add ana --role admin      # the first user is an admin
mw user add equipo --role viewer
mw user list | passwd <name> | role <name> viewer | remove <name>
mw user 2fa ana                   # two-factor sign-in (TOTP); --disable turns it off
mw token create --user ci --name deploy --role viewer   # API token for scripts (shown once)
mw token list | revoke <id>
```

**A certificate browsers trust** — with a public domain pointing at the server and port 80 reachable, MetWatch gets a Let's Encrypt certificate itself and renews it (daily check, renewed 30 days before expiry, the daemon restarts its listener on its own):

```json
{
  "web": {
    "remote": true,
    "acme": { "domains": ["metwatch.example.com"], "email": "ops@example.com" }
  }
}
```

Certificate, key and account key live in `<data dir>/acme` (mode 0600). Use `"directory": "staging"` while testing — the staging CA has far higher rate limits and issues certificates browsers do *not* trust. Behind a proxy that forwards `/.well-known/acme-challenge/` somewhere else, set `"httpPort"`. `acme` takes precedence over `tls`.

**From other computers** — `mw remote add <name> <address>` signs in once and keeps a token for that computer (private file in the data directory). For a self-signed certificate it shows the SHA-256 fingerprint to compare with `mw web cert` on the server and then trusts only that certificate, like SSH does with host keys; use `--fingerprint <sha256>` in scripts.

| Command | What it does |
|---|---|
| `mw remote add <name> <address> [--user] [--viewer]` | Save a server (`server`, `server:9615` or `https://…`) |
| `mw remote list [--json]` | Every saved server: online, CPU, memory, disk, processes, alerts |
| `mw remote open <name>` | The terminal dashboard of that server (also `mw --remote <name>` / `mw monitor --remote`) |
| `mw remote remove <name>` | Forget it and revoke its token on the server |

**All servers in one page** — `mw web` on your computer adds a **Servers** page with the health of every saved server and a switcher in the sidebar: pick a server and the whole dashboard (overview, processes, logs, events, system, alerts) shows that server, with your role there. Your computer relays those requests with the saved tokens, so you sign in to each server only once. The Servers page exists only in your own local dashboard, never in a remote one.

### `mw start <file>`

Launch a script as a managed process. The runtime is inferred from the extension: `.ts`/`.tsx` → `bun`, `.js`/`.mjs`/`.cjs` → `node`, `.py` → `python`, anything else is executed directly.

| Flag | Description | Default |
|---|---|---|
| `--name <label>` | Process name | basename of `<file>` |
| `--runtime <cmd>` | Override the inferred runtime | auto-detected |
| `--no-restart` | Disable auto-restart on crash | auto-restart enabled |
| `--cwd <dir>` | Working directory for the child process | current directory |
| `--env KEY=VALUE` | Environment variable (repeatable) | — |
| `--inspect` | Node/Bun: heap and event-loop metrics in the Managed panel. Opens a debugger port on localhost. | off |
| `--detach`, `-d` | Run in the background daemon (started automatically) and return | off |
| `--json` | With `--detach`: print the started process as JSON | off |

```bash
mw start server.ts                                   # dashboard hosts it
mw start worker.js --cwd ./workers --env PORT=4000 --detach
mw start main.ts --runtime tsx --inspect
```

### `mw daemon start | stop | status`

The daemon keeps managed processes running without a dashboard. It loads `metwatch.config.json` from `--cwd` (default: current directory), starts its `managedProcesses`, and polls nothing on its own. Errors are written to `metwatch-<user>-daemon.log` in the temp directory.

| Flag | Description |
|---|---|
| `--web` | Also serve the web dashboard while the daemon runs (config: `"web": { "enabled": true }`) — get the link with `mw web` |
| `--port <n>` | Web dashboard port (default `9615`) |
| `--resurrect` | Also start the processes saved with `mw save` |

```bash
mw daemon start
mw daemon status --json
mw daemon stop          # stops the daemon and its processes
```

### `mw save` / `mw startup`

`mw save` remembers the MetWatch processes running now (command, arguments, directory and environment) in MetWatch's private data directory. `mw daemon start --resurrect` starts them again.

`mw startup` makes that automatic, without administrator rights:

| OS | What it installs | When it starts |
|---|---|---|
| Windows | `MetWatch.cmd` in your Startup folder | when you sign in |
| Linux | systemd user service `metwatch.service` (enabled and started) | with your session; run `loginctl enable-linger $USER` once to start at boot without signing in |
| macOS | LaunchAgent `dev.metwatch.daemon.plist` | when you sign in |

```bash
mw save
mw startup --web --cwd /srv/shop    # the daemon loads /srv/shop/metwatch.config.json
mw startup status
mw startup remove
```

PM2 apps are started by PM2 itself (`pm2 startup` + `pm2 save`); MetWatch picks them up automatically.

### `mw list`

Managed processes of the running instance. With nothing running, lists the definitions from `metwatch.config.json`.

```
NAME  STATUS   PID    RESTARTS  UPTIME  COMMAND
api   running  12345         0  2m 34s  bun run api.ts
jobs  crashed      -         3  -       node worker.js
```

### `mw logs <name|all>`

| Flag | Description | Default |
|---|---|---|
| `--follow`, `-f` | Keep streaming new lines | off |
| `--lines`, `-n <n>` | Buffered lines to show | 50 |
| `--since <duration>` | Only newer lines: `30s`, `5m`, `2h` | — |
| `--grep <regex>` | Only matching lines (case-insensitive) | — |
| `--json` | NDJSON: `{id, stream, line, timestamp}` | off |

### `mw remove <name>`

Stop a MetWatch process and take it off the list, including the list saved with `mw save` (`mw delete` works too). Files, logs and history are kept. A process defined in `metwatch.config.json` comes back the next time MetWatch starts, until you delete it there. PM2 apps and containers are never removed: use `pm2 delete` or `docker rm`.

### `mw stop <name|all>` / `mw restart <name|all>` / `mw reload <name>`

Stop (no auto-restart), restart or reload managed processes. `reload` is a zero-downtime rolling reload for PM2 cluster apps and a restart for everything else. `all` targets MetWatch's own processes; `pm2:all` and `docker:all` target every PM2 app / container.

### `mw history <name>` / `mw events [name]`

Recorded by the running dashboard or daemon: `history` shows CPU and memory once per minute for the last 24 hours (`--last 6h`), `events` lists starts, stops, crashes, restarts and alerts (`--since 1h`, `--limit`). Both accept `--json`. They are saved in MetWatch's data directory, so restarting the daemon (or the machine) keeps them.

### `mw wait <name>`

Block until a process is ready; exit `0` when ready, `1` if it crashes, stops or times out.

| Flag | Description | Default |
|---|---|---|
| `--log <regex>` | A log line of the current run matches | — |
| `--port <n>` | `localhost:<n>` accepts TCP connections | — |
| `--timeout <duration>` | Give up after | `60s` |
| `--json` | `{ready, name, elapsedMs, reason?, matchedLine?, process}` | off |

```bash
mw start server.ts --name api --detach && mw wait api --log "listening on" --port 3000
```

### `mw snapshot`

CPU, memory, disks, network, top processes by CPU and memory, and managed processes — once. Uses the running instance if there is one, otherwise samples locally (about a second, since rates need two readings). `--top <n>` sets processes per ranking (default 10), `--json` prints everything.

---

## Scheduled restarts and file watching

Two per-process options, in `metwatch.config.json` or as flags on `mw start`:

```bash
mw start server.ts --watch src --watch-ignore "**/*.test.ts" --detach
mw start report.ts --cron "0 4 * * *" --detach
```

```json
{
  "managedProcesses": [
    { "name": "api", "command": "bun", "args": ["server.ts"], "watch": ["src"], "cron": "0 4 * * *" }
  ]
}
```

- **`cron`** — local time, five fields (`m h dom mon dow`) or six with seconds
  first. A process that is stopped is left alone: a schedule never brings back
  something you stopped on purpose.
- **`watch`** — `true` watches the working directory, a list watches those
  paths. Changes are debounced, and `node_modules`, `.git`, `dist`, dotfiles
  and `*.log` are always ignored.
- Both write a line to the process's log saying why it restarted, and both only
  apply to MetWatch's own processes — PM2 and Docker have their own tooling.

---

## Log files

Managed process output is also written to disk, so it survives restarts of
MetWatch itself:

```
<data dir>/logs/<name>.out.log     <data dir>/logs/<name>.err.log
```

Files rotate at 10 MB, keeping 5 gzipped older files, and each line carries an
ISO timestamp. PM2 apps and containers are skipped — PM2 and the engine already
write their own. Configure with `logFiles` (`enabled`, `dir`, `maxSize`,
`maxFiles`, `compress`), or turn it off with `"logFiles": { "enabled": false }`.

---

## PM2 integration

Already deploying with PM2? Keep it. When a PM2 daemon is running, its apps appear in MetWatch automatically as `pm2:<app>` — no configuration, and nothing to install in PM2.

```bash
pm2 start ecosystem.config.js      # deploy as usual

mw                                 # dashboard: pm2 apps in Managed, Processes and Logs
mw list                            # SOURCE column: metwatch | pm2 (cluster apps as "web ×4")
mw logs pm2:web --since 10m --grep error
mw wait pm2:web --port 3000
mw reload pm2:web                  # zero-downtime rolling reload (cluster mode)
mw daemon start                    # history, events and alerts for PM2 apps too
```

- **Works without a MetWatch instance:** `list`, `logs`, `wait`, `stop`, `restart` and `reload` talk to PM2 directly. History, events and alerts need the dashboard or daemon running.
- **Metrics:** CPU, memory, heap and event-loop latency come from PM2's own probes — no `--inspect` needed.
- **Light:** MetWatch listens to PM2's event bus for logs and state changes and asks for the full process list only occasionally.
- **Safe by design:** MetWatch never creates, deletes or kills PM2 apps (only restart / stop / reload), `all` never touches PM2 apps, and PM2's process environments — which often hold secrets — are never read into MetWatch's output.
- **Opt out** with `"integrations": { "pm2": false }` in `metwatch.config.json`.
- MetWatch talks to PM2 as a separate program over its local sockets and bundles no PM2 code. PM2 is a trademark of its respective owners.

---

## Docker integration

Running containers? They appear as `docker:<name>` as soon as the Docker engine
is reachable — no configuration, no agent inside the container.

```bash
mw                                 # dashboard: containers in Managed, Processes and Logs
mw list                            # SOURCE column: metwatch | pm2 | docker
mw logs docker:api --since 10m --grep error
mw restart docker:api              # stop / restart, like any managed process
mw daemon start                    # history, events and alerts for containers too
```

- **Metrics:** CPU and memory come from the engine's own stats stream (the same
  numbers as `docker stats`), so they work even where container PIDs don't
  exist on the host, as with Docker Desktop.
- **Logs:** followed live per running container, with the engine's timestamps.
- **Light:** one container list per poll, an inspect only when a container is
  new or changed state, and stats over a stream rather than a call per poll.
- **Safe by design:** MetWatch only watches, stops and restarts. It never
  creates, removes, kills or rebuilds a container, `all` never touches
  containers (`docker:all` does), and container environments and labels —
  which routinely hold secrets — are never read into MetWatch's output.
- **Connection:** the local engine socket (`/var/run/docker.sock`, or the
  `\\.\pipe\docker_engine` named pipe on Windows), honouring `DOCKER_HOST`.
  Remote engines over TCP are not supported.
- **Opt out** with `"integrations": { "docker": false }` in `metwatch.config.json`.

---

## AI agents & MCP

MetWatch is built to be driven by coding agents as well as people: an agent can start a dev server in the background, wait until it is ready, read its logs when something fails, and check system load — without holding a terminal open.

**From a shell** (Claude Code, Codex, Cursor agents…): use the CLI with `--json` and the exit codes above.

**Over MCP:** `mw mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio.

| Tool | What it does |
|---|---|
| `get_system_metrics` | CPU, memory, disks, network, top processes, managed processes |
| `list_processes` | OS processes filtered by name/command/PID, sorted and limited |
| `list_managed` | Managed processes (or configured ones when nothing runs) |
| `get_logs` | Recent lines with `lines`, `since` and `grep` |
| `wait_until_ready` | Wait for a log pattern and/or port; fails fast on crash |
| `start_process` | Start a process in the daemon (started if needed) |
| `stop_process` / `restart_process` / `reload_process` | Lifecycle control (`reload` = zero-downtime for PM2 cluster apps) |
| `remove_process` | Stop a MetWatch process and take it off the list (PM2 apps and containers are refused) |
| `get_process_history` | CPU/memory over time with averages and maxima |
| `get_events` | Crashes, restarts and alerts |
| `daemon_status` | Whether a dashboard or daemon is running |

Every tool accepts PM2 apps as `pm2:<app>`.

Add it to your client:

```bash
# Claude Code
claude mcp add metwatch -- mw mcp
```

```json
{
  "mcpServers": {
    "metwatch": { "command": "mw", "args": ["mcp"] }
  }
}
```

If `mw` isn't on the client's PATH (or on Windows with an npm install), use `"command": "bunx", "args": ["metwatch", "mcp"]`.

**Safety:** by default `start_process` only starts processes defined in `metwatch.config.json`, by name. Run `mw mcp --allow-exec` to let agents start arbitrary commands — they run as your user. Tools can only stop or restart processes MetWatch manages; there is no tool to kill arbitrary PIDs. Responses are size-limited (lines, line length, process counts) to keep agent context small.

---

## Configuration

MetWatch reads `metwatch.config.json` from the current working directory at startup. If the file is not found, built-in defaults are used. Bad JSON or invalid fields fall back to defaults and print a warning, without crashing.

```json
{
  "watchedProcesses": [
    { "name": "node",   "label": "Node Apps" },
    { "name": "bun",    "label": "Bun Apps"  },
    { "name": "python", "label": "Python"    }
  ],
  "refreshInterval": 1000,
  "maxProcesses": 50
}
```

**Fields:**

| Field | Type | Default | Description |
|---|---|---|---|
| `watchedProcesses` | `array` | `[]` | Processes to highlight in Watched mode |
| `watchedProcesses[].name` | `string` | — | Substring matched against process name (case-insensitive) |
| `watchedProcesses[].label` | `string` | same as `name` | Display label in the Watched view |
| `refreshInterval` | `number` (ms) | `2000` | CPU/memory poll interval — minimum `500` ms. Network polls at least every 2 s, disk every 3 s, the process list at 2× this interval. |
| `maxProcesses` | `number` | `50` | Top processes kept by CPU **and** by memory (so both sort orders are meaningful) |
| `managedProcesses` | `array` | `[]` | Processes started by the dashboard or daemon, and startable by name from MCP: `{ "name", "command", "args"?, "autoRestart"?, "cwd"?, "env"?, "inspect"?, "cron"?, "watch"?, "watchIgnore"? }` |
| `managedProcesses[].cron` | `string` | — | Restart on a schedule in local time, e.g. `"0 4 * * *"` (six fields put seconds first). A stopped process is left alone. |
| `managedProcesses[].watch` | `boolean \| string[]` | — | Restart when files change: `true` watches `cwd`, a list watches those paths. `node_modules`, `.git`, `dist`, dotfiles and `*.log` are always ignored. |
| `managedProcesses[].watchIgnore` | `string[]` | `[]` | Extra globs to ignore while watching |
| `logScrollback` | `number` | `500` | Log lines kept per managed process |
| `integrations.pm2` | `boolean` | `true` | Show and control PM2 apps as `pm2:<app>` |
| `integrations.docker` | `boolean` | `true` | Show and control Docker containers as `docker:<name>` |
| `alerts` | `object` | see below | Alerts for crashes, crash loops and memory limits: webhooks (also editable from the web dashboard) and email |
| `logFiles` | `object` | on | Log files on disk: `{ "enabled", "dir", "maxSize": "10M", "maxFiles": 5, "compress": true }` |
| `web.enabled` | `boolean` | `false` | Serve the web dashboard from the daemon (like `mw daemon start --web`) |
| `web.port` | `number` | `9615` | Port of the daemon's web dashboard on 127.0.0.1 |
| `web.allowExec` | `boolean` | `false` | Allow starting new commands from the daemon's web dashboard |
| `web.remote` | `boolean` | `false` | Remote access: sign-in, HTTPS, network listening |
| `web.listen` | `string` | `"0.0.0.0"` | Address to listen on for remote access |
| `web.https` | `boolean` | `true` | Serve HTTPS; turn off only behind a reverse proxy on the same machine |
| `web.tls` | `object` | `null` | `{ "cert": "path", "key": "path" }`; `null` uses a self-signed certificate |
| `web.acme` | `object` | `null` | Let's Encrypt: `{ "domains": ["host.example.com"], "email": "ops@example.com", "directory"?: "letsencrypt" \| "staging" \| url, "httpPort"?: 80 }`. Takes precedence over `web.tls`. |
| `web.trustProxy` | `boolean` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from your reverse proxy |
| `panels` | `object` | all `true` | Initial panel visibility, e.g. `{ "disk": false }` |

**Email alerts** — as well as (or instead of) webhooks, alerts can be emailed over SMTP:

```json
{
  "alerts": {
    "email": {
      "to": ["ops@example.com"],
      "from": "MetWatch <alerts@example.com>",
      "host": "smtp.example.com",
      "port": 587,
      "user": "alerts",
      "pass": "…"
    }
  }
}
```

`port` defaults to 587 (STARTTLS); `"secure": true` uses 465. The password lives in the config file, is never logged, never returned by the API and never included in an error message. `mw` cannot edit it from the web dashboard: saving alert settings there leaves `email` untouched.

**Data directory** — history, events, saved processes, accounts, saved servers, the self-signed certificate and the audit log live in `%LOCALAPPDATA%\metwatch` (Windows), `~/Library/Application Support/metwatch` (macOS) or `~/.local/state/metwatch` (Linux). Set `METWATCH_HOME` to use another folder.

---

### Alerts

Alerts are evaluated by the running dashboard or daemon, for MetWatch processes and PM2 apps alike, and listed by `mw events`.

```json
{
  "alerts": {
    "webhooks": [
      { "url": "https://hooks.slack.com/services/…", "format": "slack" },
      { "url": "https://discord.com/api/webhooks/…", "format": "discord" },
      { "url": "https://api.telegram.org/bot<token>/sendMessage", "format": "telegram", "chatId": "-1001234567890" },
      { "url": "https://example.com/metwatch", "format": "json" }
    ],
    "crash": true,
    "restartLoop": { "restarts": 5, "withinSec": 300 },
    "memoryMB": 1024,
    "cooldownSec": 300
  }
}
```

| Field | Default | Description |
|---|---|---|
| `webhooks` | `[]` | POST targets; `format` is `json` (full alert), `slack` (`{text}`), `discord` (`{content}`) or `telegram` (Bot API `sendMessage`, needs `chatId`) |
| `crash` | `true` | Alert when a process exits with an error |
| `restartLoop` | `{ "restarts": 5, "withinSec": 300 }` | Alert when a process crashes this often in the window; `null` disables |
| `memoryMB` | `null` | Alert when a process uses more memory (checked once per minute) |
| `cooldownSec` | `300` | Minimum time between identical alerts for the same process |

**Telegram:** create a bot with [@BotFather](https://t.me/BotFather) and copy its token. Send the bot a message (or add it to your group), then open `https://api.telegram.org/bot<token>/getUpdates` and copy `chat.id` — groups and channels start with `-100`; public channels can use `@channelname` (the bot must be an admin there). In the web dashboard, pick *Telegram* and paste the token and chat ID; the token is stored in the config like any webhook URL, so keep that file private.

---

## Dashboard Panels

The layout adapts to the terminal size: every panel is sized to fit exactly, the Network/Managed row is hidden on short terminals so the process table stays usable, and Managed and Logs only appear when there are managed processes.

| Panel | Toggle key | What it shows |
|---|---|---|
| **Header** | — | Host, OS, uptime, thread count, RAM, process count, live CPU/memory %, clock |
| **CPU** | always on | Total load meter + history; per-core grid (meters, compact cells or blocks depending on space); busiest processes; load average on macOS/Linux |
| **Memory** | always on | RAM and swap/page-file meters, used/available, top memory consumers, usage history chart |
| **Disk** | `d` | Per-mount usage meter, used/total, free space and filesystem; read/write rates in the title |
| **Network** | `n` | Total ↓RX / ↑TX, TCP connections (Windows/Linux), active interfaces, mirrored history chart (download up, upload down, one scale) |
| **Managed** | `R` | One row per managed process and PM2 app (tagged `pm2`, clusters as `×N`): status, PID, CPU, memory, uptime, restarts; heap and event-loop lag from `--inspect` or PM2's probes |
| **Processes** | `p` | Sortable, filterable table; managed processes show their name and status badge |
| **Logs** | `l` / `Tab` (focus) | Interleaved stdout/stderr of managed processes, colored per process, with scroll-back |
| **Footer** | — | Key hints for the focused panel, confirmations and status messages |

Colors: green / yellow / red always mean load level and are shown next to the number; RX/TX and per-process colors use cyan/magenta/blue so they never read as warnings.

---

## Keyboard Shortcuts

Press `?` inside MetWatch for the same list.

### Global

| Key | Action |
|---|---|
| `q` / `Ctrl+C` | Quit MetWatch |
| `?` | Toggle help overlay |
| `Tab` | Switch focus between Processes and Logs |
| `l` / `Esc` | Focus Logs / back to Processes (Esc also clears the filter) |
| `d` `n` `R` `p` | Toggle Disk / Network / Managed / Processes panel |

### Process table

| Key | Action |
|---|---|
| `↑` `↓` / `k` `j` | Move selection (it follows the process when the list re-sorts) |
| `PgUp` `PgDn` / `g` `G` | Page / jump to top or bottom |
| `/` | Filter by name, command, managed name or PID prefix (`Enter` keeps, `Esc` clears) |
| `c` / `m` / `o` | Sort by CPU / memory / cycle CPU → MEM → NAME → PID |
| `a` / `f` | All processes / watched processes (config + managed) |
| `K` (Shift+k) | Kill selected process (confirm with `y`) |
| `Enter` | Open process details |
| `r` | Start the selected app if it is stopped, restart it if it is running |
| `s` / `u` | Stop / reload the selected app |
| `D` (Shift+d) | Remove the selected MetWatch process (confirm with `y`) |

Stopped and crashed apps stay at the top of the table, so you can start them again from there.

### Process details

Charts of CPU and memory (managed apps are sampled in the background, so their charts already have history when opened; other processes start sampling when the view opens), status, PIDs, uptime, restarts, heap and event-loop lag, and the latest logs.

| Key | Action |
|---|---|
| `Esc` / `←` / `Backspace` | Back to the dashboard |
| `r` / `s` / `u` | Start or restart / stop / reload (managed processes, PM2 apps, containers) |
| `D` | Remove a MetWatch process (confirm with `y`) |
| `K` | Kill (confirm with `y`) |

### Logs (when focused)

| Key | Action |
|---|---|
| `↑` `↓` / `PgUp` `PgDn` | Scroll back (pauses following) |
| `G` / `End` | Resume following new output |
| `←` `→` | Show all processes or one at a time |

---

## Contributing

Contributions are welcome! Here is how to get started:

1. **Fork** the repository on GitHub
2. **Clone** your fork: `git clone https://github.com/<your-username>/metwatch.git`
3. **Create a branch**: `git checkout -b feat/my-feature`
4. **Install dependencies**: `bun install`
5. **Make your changes** following the conventions below
6. **Typecheck & test**: `bun run typecheck` must exit with 0 errors and `bun test` must pass before opening a PR
7. **Open a Pull Request** against `main` on [victorhhh/metwatch](https://github.com/victorhhh/metwatch/pulls)

> **Note:** All pull requests are reviewed and merged exclusively by the maintainer ([@elhuguito](https://github.com/victorhhh)). Submitting a PR does not guarantee acceptance, but all contributions are genuinely appreciated and reviewed.

### Code conventions (summary)

- **TypeScript strict mode** — no `any`, no `@ts-ignore` without a comment
- **Factory functions** over classes — managers use `create*()` returning plain objects
- **React components** — widgets are `.tsx` files using `useState`/`useEffect` hooks; `useInput` for keyboard handling
- **Event bus** — every `bus.on()` must store and call its unsubscribe in the `useEffect` cleanup
- **Layer rules** — widgets never import from `services/` directly; all data via bus + state
- **No `.then()` chains** — use `async/await` everywhere

For a full architecture guide, see [AGENTS.md](./AGENTS.md).

### Reporting issues

Please open an issue at [github.com/victorhhh/metwatch/issues](https://github.com/victorhhh/metwatch/issues) with:
- OS and terminal emulator
- Bun version (`bun --version`)
- Steps to reproduce
- Screenshot or error output if applicable

---

## License

MIT © 2026 [elhuguito](https://github.com/victorhhh)

See [LICENSE](./LICENSE) for the full text.
