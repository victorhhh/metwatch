# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

MetWatch (`mw`) is a terminal TUI that combines an `htop`-style system monitor with PM2-style managed processes. It runs on **Bun** (no build step; `.ts` files run directly), renders with **Ink** (React 18 for terminals), and collects data via `systeminformation`, Node's `os` module and, on Windows, a persistent PowerShell session.

`AGENTS.md` has the full architecture guide, event catalog and conventions (note: it is gitignored, so it only exists locally).

## Commands

```bash
bun install
bun run start                      # run the TUI (bun run index.ts)
bun run dev                        # run with --watch
bun run typecheck                  # tsc --noEmit
bun test                           # all tests in tests/
bun test tests/config.test.ts      # one file
bun test -t "selectTopProcesses"   # by test name
bun bin/mw.ts <cmd>                # CLI from source (start/list/logs/stop/monitor/help)
```

The TUI needs a real TTY (Ink raw mode); non-interactive runs fail with "Raw mode is not supported". Tests don't cover the Ink UI.

## Architecture

Layered and event-driven: `services/` (raw OS data → domain types, never imports `core/` or `ui/`) → `core/*-manager.ts` (polling loops; write `state-manager`, then emit on the typed `bus`) → `ui/widgets/*.tsx` (read state on mount, subscribe in `useEffect`, never import services). All events live in `EventMap` in `src/core/event-bus.ts`, named `<domain>:<noun>:<verb>`. Every `bus.on()` unsubscribe must be called on cleanup.

Conventions: factory functions (`create*()`), no class inheritance (tag errors with a `code` instead), `async/await` only (no `.then()`), strict TS with `noUncheckedIndexedAccess`, explicit `.ts`/`.tsx` import extensions.

### Key cross-file mechanics

- **Polling:** all loops use `createPoller()` (`src/core/poller.ts`), which never overlaps runs. Don't use `setInterval` for OS calls. Each metric has its own cadence in `metrics-manager.ts`; the process list runs at max(2×refreshInterval, 2 s).
- **Bootstrap (`index.ts` → `main(extraDefs)`):** loads config via `core/config.ts` (validates; warnings to stderr), merges config + CLI managed-process defs (CLI wins by name), starts managers, launcher and IPC server, then renders `App`. `main()` auto-runs only under `import.meta.main`, because CLI commands import it.
- **UI layout:** `src/ui/layout.ts` (pure, tested) computes every panel's exact outer width/height from the terminal size; `App.tsx` passes them down and widgets size content with `innerWidth(width)` / `innerHeight(height)` from `components/panel.tsx` (width − 4, height − 2). Widgets must never read `process.stdout` size themselves, and every line uses `wrap="truncate"` so nothing wraps. `Panel` draws the title inside the top border. Shared marks (`Meter`, `sparkString`, `AreaChart`, `MirrorChart`) live in `components/charts.tsx`; colors come from `ui/theme.ts` (green/yellow/red reserved for load status; series/identity use cyan/magenta/blue).
- **UI input:** every `useInput` receives every key, so App owns focus (processes ⇄ logs) and modal modes (filter, kill confirm, help) and passes `active` to widgets; widgets only handle keys while `active`. Overlays must pad every cell with spaces (Ink doesn't paint empty cells). Managed processes are matched to OS processes by PID, and `index.ts` pins managed PIDs so they stay in the process list regardless of `maxProcesses`.
- **Previewing the UI without a TTY:** render `App` with Ink's `render(..., { stdout, stdin, debug: true })` using fake stream objects that expose `columns`/`rows`/`isTTY` and `setRawMode`/`read`; import `react`/`ink` from the project's `node_modules` (a second React copy breaks hooks) and set `FORCE_COLOR=1` to keep ANSI colors.
- **Panel visibility:** a mutable `panelVisibility` object is shared between `App.tsx` (mutates on toggle keys) and managers (skip hidden panels).
- **Windows data collection:** `system.service.ts` uses `os` for CPU/memory; `process.service.ts` runs `Get-Process` through the shared session in `services/powershell.ts` (one long-lived shell also used for network stats; scripts must be single-line or `-Command -` hangs) and derives CPU% from `TotalProcessorTime` deltas, falling back to `tasklist` for 60 s on failure. Network counters on Windows come from .NET `NetworkInterface` statistics through the same session; `computeRate` treats zero/missing/decreasing counters as no baseline to avoid fake spikes. Disk IO rates are unsupported on Windows (`DiskMetrics.io === null`).
- **Runtime panel:** opt-in via `inspect: true` / `mw start --inspect`, which makes `launcher.ts` add `--inspect=0` for node/bun. `index.ts` parses the inspector URL from stderr (`extractInspectorUrl`) and registers it with `runtime-manager.ts`. Only `Runtime.enable` + synchronous `Runtime.evaluate` are used, since Bun's inspector (WebKit protocol) lacks `Runtime.getHeapUsage` and `awaitPromise`.
- **IPC:** the TUI serves `mw list | logs | stop` over a per-user named pipe (Windows) or 0600 unix socket (`core/ipc.ts`, `core/ipc-server.ts`, `cli/ipc-client.ts`). NDJSON, one request per connection, requests validated by `parseRequest`. `mw list` falls back to config definitions when no instance is running.
- **CLI args:** `src/cli/args.ts` passes raw argv after the subcommand to each command, because top-level `parseArgs({ strict: false })` would swallow subcommand flag values.
