// ---------------------------------------------------------------------------
// Process Manager
//
// Orchestrates the process list polling loop and handles process lifecycle
// actions (kill). Follows the same pattern as metrics-manager:
//   poll → normalize → write state → emit events
//
// Kill flow:
//   Widget emits 'process:kill:requested' → manager catches it → sends SIGTERM
//   → emits 'process:kill:result' back → widget shows feedback
// ---------------------------------------------------------------------------

import { bus } from './event-bus.ts';
import { updateProcesses } from './state-manager.ts';
import { createPoller } from './poller.ts';
import { fetchProcessList, disposeProcessService } from '../services/process.service.ts';
import type { ResolvedConfig } from '../types/config.types.ts';

interface ProcessManagerHandle {
  start: () => void;
  stop: () => void;
}

export function createProcessManager(
  config: ResolvedConfig,
  isVisible: () => boolean,
  /** PIDs always kept in the list regardless of maxProcesses (managed processes) */
  pinnedPids: () => ReadonlySet<number> = () => new Set(),
): ProcessManagerHandle {
  let unsubKill: (() => void) | null = null;

  const poller = createPoller({
    // The process list is the most expensive collection, so it runs at half
    // the metrics cadence. Staggered 200ms behind the metrics pollers.
    intervalMs:     Math.max(config.refreshInterval * 2, 2_000),
    initialDelayMs: 200,
    task: async () => {
      // Skip polling if process panel is hidden — saves significant CPU on Windows
      if (!isVisible()) return;
      const list = await fetchProcessList(config.maxProcesses, pinnedPids());
      updateProcesses(list);
      bus.emit('processes:updated', list);
    },
    onError: (error) => bus.emit('app:error', { source: 'process-manager:poll', error }),
  });

  async function handleKill(pid: number): Promise<void> {
    try {
      process.kill(pid, 'SIGTERM');
      // Brief delay then trigger a fresh poll so the table updates
      await new Promise<void>(resolve => setTimeout(resolve, 300));
      await poller.trigger();
      bus.emit('process:kill:result', { pid, success: true });
    } catch (err) {
      bus.emit('process:kill:result', {
        pid,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function start(): void {
    if (poller.running) return;
    // Listen for kill requests from the UI
    unsubKill = bus.on('process:kill:requested', ({ pid }) => {
      void handleKill(pid);
    });
    poller.start();
  }

  function stop(): void {
    if (!poller.running) return;
    unsubKill?.();
    unsubKill = null;
    poller.stop();
    disposeProcessService();
  }

  return { start, stop };
}
