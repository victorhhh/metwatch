// ---------------------------------------------------------------------------
// PowerShell session (Windows only)
//
// Keeps ONE long-lived `powershell.exe` process and feeds it commands over
// stdin, instead of paying ~500ms of PowerShell start-up on every poll.
//
// Commands run strictly one at a time. Each command is followed by a unique
// sentinel line so the output of consecutive commands never mixes. If the
// shell dies or a command times out, pending work is rejected and the next
// `run()` starts a fresh shell.
// ---------------------------------------------------------------------------

import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface PowerShellSession {
  /** Run a script and resolve with everything it wrote to stdout. */
  run: (script: string, timeoutMs?: number) => Promise<string>;
  /** Kill the shell. A later `run()` will start a new one. */
  dispose: () => void;
}

interface Job {
  script:    string;
  timeoutMs: number;
  resolve:   (out: string) => void;
  reject:    (err: Error) => void;
}

export function createPowerShellSession(): PowerShellSession {
  let child:   ChildProcessWithoutNullStreams | null = null;
  let buffer   = '';
  let current: (Job & { sentinel: string; timer: ReturnType<typeof setTimeout> }) | null = null;
  const queue: Job[] = [];

  function ensureChild(): ChildProcessWithoutNullStreams {
    if (child) return child;
    const proc = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      drainOutput();
    });
    // Must be consumed or the pipe fills up and PowerShell blocks.
    proc.stderr.on('data', () => undefined);
    // Writing to a shell that just died: its `exit` reports it.
    proc.stdin.on('error', () => undefined);
    proc.on('error', (err) => teardown(err));
    proc.on('exit',  (code) => teardown(new Error(`powershell exited (code ${code ?? 'null'})`)));
    proc.stdin.write('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n');
    child = proc;
    return proc;
  }

  function teardown(err: Error): void {
    if (child) {
      child.removeAllListeners();
      child.on('error', () => undefined);
      child.kill();
      // An open pipe would keep a one-shot command (`mw snapshot`) from exiting.
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        stream.removeAllListeners();
        stream.on('error', () => undefined);
        stream.destroy();
      }
      child.unref();
    }
    child  = null;
    buffer = '';
    if (current) {
      clearTimeout(current.timer);
      current.reject(err);
      current = null;
    }
    // Queued jobs get a fresh shell.
    pump();
  }

  function drainOutput(): void {
    if (!current) return;
    const idx = buffer.indexOf(current.sentinel);
    if (idx === -1) return;
    const out = buffer.slice(0, idx);
    buffer = buffer.slice(idx + current.sentinel.length).replace(/^\r?\n/, '');
    clearTimeout(current.timer);
    const job = current;
    current = null;
    job.resolve(out);
    pump();
  }

  function pump(): void {
    if (current) return;
    const job = queue.shift();
    if (!job) return;

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = ensureChild();
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(String(err)));
      pump();
      return;
    }

    const sentinel = `__MW_END_${randomUUID()}__`;
    const timer = setTimeout(() => {
      teardown(new Error(`powershell command timed out after ${job.timeoutMs}ms`));
    }, job.timeoutMs);
    current = { ...job, sentinel, timer };
    proc.stdin.write(`${job.script}\nWrite-Output '${sentinel}'\n`);
  }

  return {
    run(script: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
      return new Promise((resolve, reject) => {
        queue.push({ script, timeoutMs, resolve, reject });
        pump();
      });
    },
    dispose(): void {
      for (const job of queue.splice(0)) job.reject(new Error('powershell session disposed'));
      teardown(new Error('powershell session disposed'));
    },
  };
}

// ── Shared session ────────────────────────────────────────────────────────────
// Services that need PowerShell share one shell so MetWatch never keeps more
// than one powershell.exe alive. Commands are serialized by the session.

let _shared: PowerShellSession | null = null;

export function getSharedPowerShell(): PowerShellSession {
  _shared ??= createPowerShellSession();
  return _shared;
}

/** Kill the shared shell (call on shutdown). */
export function disposeSharedPowerShell(): void {
  _shared?.dispose();
  _shared = null;
}
