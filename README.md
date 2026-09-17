# MetWatch

[![npm version](https://img.shields.io/npm/v/metwatch?color=green&label=npm)](https://www.npmjs.com/package/metwatch)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Bun >=1.0.0](https://img.shields.io/badge/bun-%3E%3D1.0.0-f9f1e1?logo=bun)](https://bun.sh)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#requirements)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/victorhhh/metwatch/pulls)

**MetWatch** is a terminal-based (TUI) process monitoring and management tool — like `htop` and PM2 combined in a single dashboard. It gives you realtime CPU, memory, disk, and network metrics alongside a full process table and managed process lifecycle (start / restart / stop / logs) without leaving your terminal.

![MetWatch dashboard screenshot](./assets/screenshot.png)

---

## Features

- **CPU panel** — total load with history + per-core grid that adapts to the panel size
- **Memory panel** — RAM used / free / cached / total with visual gauge
- **Disk panel** — per-mount usage bars with read/write IO rates (IO rates not available on Windows)
- **Network panel** — mirrored RX/TX history chart + active interface rates
- **Process table** — sortable, filterable (`/`), All / Watched modes, managed processes highlighted with status
- **Managed processes** — launch scripts with `mw start`, get auto-restart with exponential back-off
- **Runtime metrics** — Node.js / Bun heap, RSS, event-loop lag and estimated GC activity via the inspector protocol (opt-in with `--inspect`)
- **Log streaming** — stdout/stderr of managed processes buffered and displayed in the Logs panel
- **Responsive layout** — panels size to the terminal exactly; toggle panels with a single key
- **Config file** — define watched processes and refresh interval in `metwatch.config.json`

---

## Requirements

| Requirement | Version |
|---|---|
| [Bun](https://bun.sh) | ≥ 1.0.0 |
| Terminal | Real TTY required (does not work piped) |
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
# Open the live dashboard (monitor all system processes)
mw

# Launch a TypeScript server and watch it in the dashboard
mw start server.ts

# Launch a Python script, give it a name, and disable auto-restart
mw start app.py --name api --no-restart

# Launch a Node.js worker with a custom env variable
mw start worker.js --env PORT=4000
```

---

## Usage

### `mw monitor`

Open the TUI dashboard without launching any managed process. Useful when you just want to observe system metrics.

```bash
mw monitor
mw            # same — monitor is the default command
```

---

### `mw start <file>`

Launch a script as a MetWatch-managed process and open the TUI dashboard. The runtime is inferred from the file extension:

| Extension | Runtime |
|---|---|
| `.ts` / `.tsx` | `bun` |
| `.js` / `.mjs` / `.cjs` | `node` |
| `.py` | `python` |
| other | executed directly |

```bash
mw start <file> [options]
```

**Options:**

| Flag | Description | Default |
|---|---|---|
| `--name <label>` | Display name in the TUI | basename of `<file>` |
| `--runtime <cmd>` | Override the inferred runtime | auto-detected |
| `--no-restart` | Disable auto-restart on crash | auto-restart enabled |
| `--cwd <dir>` | Working directory for the child process | `process.cwd()` |
| `--env KEY=VALUE` | Set an environment variable (repeatable) | — |
| `--inspect` | Start Node/Bun with `--inspect=0` so the Runtime panel can show heap / event-loop metrics. Opens a debugger port on localhost. | off |

**Examples:**

```bash
# Run a Bun TypeScript server
mw start server.ts

# Run a Python API with a custom name
mw start app.py --name api

# Run a Node.js worker in a subdirectory with an env var
mw start worker.js --cwd ./workers --env PORT=4000 --env NODE_ENV=production

# Run a binary directly without auto-restart
mw start ./dist/server --no-restart

# Override the runtime explicitly
mw start main.ts --runtime tsx

# Show heap and event-loop lag in the Runtime panel
mw start server.ts --inspect
```

---

### `mw list`

`mw list`, `mw logs` and `mw stop` talk to a MetWatch instance already running in another terminal (`mw` or `mw start`) over a local named pipe (Windows) or unix socket (macOS/Linux). Only one instance per user answers these commands.

Print the live state of the running instance's managed processes. If no instance is running, the definitions from `metwatch.config.json` are listed instead.

```bash
mw list
```

**Example output:**

```
NAME      STATUS    PID     RESTARTS  UPTIME   COMMAND
api       running   12345   0         2m 34s   bun run api.ts
worker    stopped   -       2         -        node worker.js
```

---

### `mw logs <name>`

Print buffered stdout/stderr for a managed process of the running instance.

```bash
mw logs <name> [options]
```

**Options:**

| Flag | Description | Default |
|---|---|---|
| `--follow`, `-f` | Tail live output (Ctrl+C to exit) | off |
| `--lines <n>`, `-n <n>` | Number of lines to show | 50 |

**Examples:**

```bash
# Show last 50 lines of logs for "api"
mw logs api

# Tail live logs
mw logs api --follow

# Show last 200 lines
mw logs api --lines 200
```

---

### `mw stop <name|all>`

Gracefully stop a managed process of the running instance with `SIGTERM`. It is not auto-restarted; the dashboard keeps running.

```bash
mw stop <name>   # stop a specific process
mw stop all      # stop every managed process
```

**Examples:**

```bash
mw stop api
mw stop all
```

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
| `managedProcesses` | `array` | `[]` | Processes to launch on startup: `{ "name", "command", "args"?, "autoRestart"?, "cwd"?, "env"?, "inspect"? }` |
| `logScrollback` | `number` | `500` | Log lines kept per managed process |
| `panels` | `object` | all `true` | Initial panel visibility, e.g. `{ "disk": false }` |

---

## Dashboard Panels

The layout adapts to the terminal size: every panel is sized to fit exactly, the Network/Runtime row is hidden on short terminals so the process table stays usable, Runtime only appears when a managed process uses `--inspect`, and Logs only when there are managed processes.

| Panel | Toggle key | What it shows |
|---|---|---|
| **Header** | — | Host, OS, uptime, thread count, RAM, process count, live CPU/memory %, clock |
| **CPU** | always on | Total load meter + history sparkline; per-core grid (meters, compact cells or blocks depending on space) |
| **Memory** | always on | RAM meter, used/available (and cache/swap when available), usage history chart |
| **Disk** | `d` | Per-mount usage meter, used/total, free space and filesystem; read/write rates in the title (n/a on Windows) |
| **Network** | `n` | Total ↓RX / ↑TX, active interfaces, mirrored history chart (download up, upload down, one scale) |
| **Runtime** | `R` | One row per inspected Node/Bun process: heap meter, heap used/total, RSS, event-loop lag, GC estimate |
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
| `d` `n` `R` `p` | Toggle Disk / Network / Runtime / Processes panel |

### Process table

| Key | Action |
|---|---|
| `↑` `↓` / `k` `j` | Move selection (it follows the process when the list re-sorts) |
| `PgUp` `PgDn` / `g` `G` | Page / jump to top or bottom |
| `/` | Filter by name, command, managed name or PID prefix (`Enter` keeps, `Esc` clears) |
| `c` / `m` / `o` | Sort by CPU / memory / cycle CPU → MEM → NAME → PID |
| `a` / `f` | All processes / watched processes (config + managed) |
| `K` (Shift+k) | Kill selected process (confirm with `y`) |
| `r` / `s` | Restart / stop selected managed process |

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
