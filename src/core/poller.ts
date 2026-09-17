// ---------------------------------------------------------------------------
// Poller
//
// Non-overlapping polling loop. Unlike `setInterval(() => void tick())`, the
// next run is scheduled only after the previous one settles, so a slow task
// (e.g. systeminformation spawning PowerShell on Windows) can never pile up
// concurrent executions.
//
// The interval is measured from the START of a run: if a run takes longer
// than the interval, the next one starts immediately after it finishes.
// ---------------------------------------------------------------------------

export interface PollerOptions {
  /** Target time between run starts, in ms. */
  intervalMs: number;
  /** Work to perform each cycle. Rejections are passed to `onError`. */
  task: () => Promise<void>;
  /** Delay before the first run, in ms. Default: 0. */
  initialDelayMs?: number;
  onError?: (err: Error) => void;
}

export interface PollerHandle {
  start: () => void;
  stop:  () => void;
  /** Run the task now (skipped if a run is already in flight). */
  trigger: () => Promise<void>;
  readonly running: boolean;
}

export function createPoller(options: PollerOptions): PollerHandle {
  const { intervalMs, task, initialDelayMs = 0, onError } = options;
  let timer:    ReturnType<typeof setTimeout> | null = null;
  let running   = false;
  let inFlight: Promise<void> | null = null;

  async function runOnce(): Promise<void> {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        await task();
      } catch (err) {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    })();
    try {
      await inFlight;
    } finally {
      inFlight = null;
    }
  }

  function schedule(delayMs: number): void {
    if (!running) return;
    timer = setTimeout(() => {
      timer = null;
      void cycle();
    }, delayMs);
  }

  async function cycle(): Promise<void> {
    const startedAt = Date.now();
    await runOnce();
    schedule(Math.max(0, intervalMs - (Date.now() - startedAt)));
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      schedule(initialDelayMs);
    },
    stop(): void {
      running = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    trigger: runOnce,
    get running() { return running; },
  };
}
