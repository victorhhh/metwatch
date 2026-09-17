// ---------------------------------------------------------------------------
// Metrics Manager
//
// Orchestrates the CPU, memory, disk, and network polling loops.
// Responsibilities:
//   1. Call system services, each on its own non-overlapping poller
//   2. Write results into state manager
//   3. Emit typed events on the bus
//   4. Handle errors without crashing (emit app:error instead)
//
// Each metric has its own cadence — data that changes slowly or is expensive
// to collect is polled less often:
//   cpu, memory  → intervalMs
//   network      → max(intervalMs, 2s)
//   disk         → max(2 × intervalMs, 3s)   (mount sizes cached 30s in the service)
//
// Hidden panels are skipped at run time, so toggling a panel back on resumes
// updates at its next cycle without restarting anything.
//
// The manager knows nothing about the UI. It is a pure data pipeline.
// ---------------------------------------------------------------------------

import { bus, type EventMap } from './event-bus.ts';
import {
  updateCpuMetrics,
  updateMemoryMetrics,
  updateDiskMetrics,
  updateNetworkMetrics,
} from './state-manager.ts';
import { createPoller, type PollerHandle } from './poller.ts';
import { fetchCpuMetrics, fetchMemoryMetrics } from '../services/system.service.ts';
import { fetchDiskMetrics }                     from '../services/disk.service.ts';
import { fetchNetworkMetrics }                  from '../services/network.service.ts';

type MetricPanel = 'cpu' | 'memory' | 'disk' | 'network';

interface MetricsManagerOptions {
  intervalMs: number;
  /** Read panel visibility — skip polling for hidden panels */
  isVisible: (panel: MetricPanel) => boolean;
}

interface MetricsManagerHandle {
  start: () => void;
  stop:  () => void;
}

export function createMetricsManager(options: MetricsManagerOptions): MetricsManagerHandle {
  const { intervalMs, isVisible } = options;

  function metricPoller<E extends keyof EventMap>(
    panel:   MetricPanel,
    every:   number,
    fetch:   () => Promise<EventMap[E]>,
    update:  (value: EventMap[E]) => void,
    event:   E,
  ): PollerHandle {
    return createPoller({
      intervalMs: every,
      task: async () => {
        if (!isVisible(panel)) return;
        const value = await fetch();
        update(value);
        bus.emit(event, value);
      },
      onError: (error) => bus.emit('app:error', { source: `metrics-manager:${panel}`, error }),
    });
  }

  const pollers: PollerHandle[] = [
    metricPoller('cpu',     intervalMs,                           fetchCpuMetrics,     updateCpuMetrics,     'metrics:cpu:updated'),
    metricPoller('memory',  intervalMs,                           fetchMemoryMetrics,  updateMemoryMetrics,  'metrics:memory:updated'),
    metricPoller('network', Math.max(intervalMs, 2_000),          fetchNetworkMetrics, updateNetworkMetrics, 'metrics:network:updated'),
    metricPoller('disk',    Math.max(intervalMs * 2, 3_000),      fetchDiskMetrics,    updateDiskMetrics,    'metrics:disk:updated'),
  ];

  return {
    start: () => { for (const p of pollers) p.start(); },
    stop:  () => { for (const p of pollers) p.stop(); },
  };
}
