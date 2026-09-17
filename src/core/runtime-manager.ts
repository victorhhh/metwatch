// ---------------------------------------------------------------------------
// Runtime Manager
//
// Collects Node/Bun runtime metrics from managed processes via their
// inspector WebSocket.
//
// How it works:
//   1. Managed processes with `inspect: true` are spawned with --inspect=0
//      (see launcher.ts), which picks a free port and prints the WebSocket
//      URL on stderr:
//        Node: "Debugger listening on ws://127.0.0.1:<port>/<uuid>"
//        Bun:  "  ws://localhost:<port>/<id>"   (under a "Bun Inspector" banner)
//   2. index.ts extracts the URL with `extractInspectorUrl()` and calls
//      `register()`, which opens a WebSocket and enables the Runtime domain.
//   3. Each poll evaluates a small expression inside the target and emits
//      'metrics:runtime:updated'.
//
// Protocol compatibility:
//   Node speaks Chrome DevTools Protocol; Bun speaks the WebKit Inspector
//   Protocol. Only `Runtime.enable` and synchronous `Runtime.evaluate` with
//   `returnByValue` behave the same in both, so everything is read through
//   evaluate:
//     - heap / rss / external come from process.memoryUsage()
//       (CDP's Runtime.getHeapUsage does not exist in Bun)
//     - event-loop lag comes from a timer-drift probe installed once in the
//       target (Bun does not support `awaitPromise`)
//
// GC metrics are not available through either protocol; they are estimated
// from drops in heap usage between polls.
// ---------------------------------------------------------------------------

import { bus }                  from './event-bus.ts';
import { updateRuntimeMetrics } from './state-manager.ts';
import { createPoller }         from './poller.ts';
import type { RuntimeMetrics, GcMetrics } from '../types/metrics.types.ts';

const CALL_TIMEOUT_MS = 3_000;

// ── Types ─────────────────────────────────────────────────────────────────────

interface InspectorSession {
  ws:      WebSocket;
  nextId:  number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
}

export interface RuntimeManagerHandle {
  /** Register a managed process inspector URL. */
  register:   (id: string, pid: number, wsUrl: string) => void;
  /** Unregister a managed process. Called when the process exits. */
  unregister: (id: string) => void;
  /** Stop all inspector sessions and timers. */
  stop:       () => void;
}

interface ProcessSession {
  id:      string;
  pid:     number;
  session: InspectorSession | null;
  gcState: { lastHeap: number; count: number; totalMs: number; lastPauseMs: number | null };
}

/** Evaluated values returned by METRICS_EXPR. */
export interface TargetSample {
  rss:          number;
  heapUsed:     number;
  heapTotal:    number;
  external:     number;
  arrayBuffers: number;
  handles:      number;
  requests:     number;
  uptime:       number;
  lag:          number;
}

// ── URL extraction ────────────────────────────────────────────────────────────

const LOCAL_WS_URL = /ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/\S+/;

/**
 * Return the inspector WebSocket URL announced on a stderr line, if any.
 * Only start-up announcements count — Node also prints the URL on shutdown
 * ("Debugger ending on ws://…"), which must not re-register the process.
 */
export function extractInspectorUrl(line: string): string | null {
  const trimmed = line.trim();
  const isAnnouncement = line.includes('Debugger listening on') || trimmed.startsWith('ws://');
  if (!isAnnouncement) return null;
  const match = trimmed.match(LOCAL_WS_URL);
  return match ? match[0] : null;
}

// ── WebSocket session ─────────────────────────────────────────────────────────

function openSession(wsUrl: string): Promise<InspectorSession> {
  const ws = new WebSocket(wsUrl);
  const session: InspectorSession = { ws, nextId: 1, pending: new Map() };

  ws.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id === undefined) return;
      const cb = session.pending.get(msg.id);
      if (!cb) return;
      session.pending.delete(msg.id);
      if (msg.error) cb.reject(new Error(msg.error.message));
      else cb.resolve(msg.result);
    } catch {
      // ignore malformed messages and protocol notifications
    }
  });

  ws.addEventListener('close', () => {
    for (const cb of session.pending.values()) cb.reject(new Error('inspector connection closed'));
    session.pending.clear();
  });

  return new Promise((resolve, reject) => {
    ws.addEventListener('open',  () => resolve(session), { once: true });
    ws.addEventListener('error', () => reject(new Error(`cannot connect to inspector at ${wsUrl}`)), { once: true });
  });
}

function inspectorCall<T>(
  session: InspectorSession,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = session.nextId++;
    const timer = setTimeout(() => {
      if (session.pending.delete(id)) reject(new Error(`inspector timeout: ${method}`));
    }, CALL_TIMEOUT_MS);
    session.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v as T); },
      reject:  (e) => { clearTimeout(timer); reject(e); },
    });
    session.ws.send(JSON.stringify({ id, method, params }));
  });
}

// JS expression evaluated inside the target process. On first use it installs
// an unref'd 250ms timer whose drift beyond the expected delay is the
// event-loop lag; the max drift since the previous poll is reported and reset.
const METRICS_EXPR = `(function () {
  var g = globalThis;
  if (!g.__metwatchLag) {
    var probe = { last: Date.now(), max: 0 };
    var t = setInterval(function () {
      var now = Date.now();
      var drift = now - probe.last - 250;
      if (drift > probe.max) probe.max = drift;
      probe.last = now;
    }, 250);
    if (t && typeof t.unref === 'function') t.unref();
    g.__metwatchLag = probe;
  }
  var lag = g.__metwatchLag.max;
  g.__metwatchLag.max = 0;
  var m = process.memoryUsage();
  return JSON.stringify({
    rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal,
    external: m.external, arrayBuffers: m.arrayBuffers || 0,
    handles:  process._getActiveHandles  ? process._getActiveHandles().length  : 0,
    requests: process._getActiveRequests ? process._getActiveRequests().length : 0,
    uptime: process.uptime(),
    lag: Math.max(0, lag)
  });
})()`;

async function sampleTarget(session: InspectorSession): Promise<TargetSample> {
  const res = await inspectorCall<{ result?: { value?: unknown }; wasThrown?: boolean }>(
    session, 'Runtime.evaluate', { expression: METRICS_EXPR, returnByValue: true },
  );
  if (res.wasThrown || typeof res.result?.value !== 'string') {
    throw new Error('runtime metrics expression failed in target');
  }
  return JSON.parse(res.result.value) as TargetSample;
}

/** Update the GC heuristic and build a RuntimeMetrics. Exported for tests. */
export function toRuntimeMetrics(
  ps: Pick<ProcessSession, 'id' | 'pid' | 'gcState'>,
  s: TargetSample,
): RuntimeMetrics {
  // GC heuristic: if heap used dropped significantly, a GC likely ran
  const prevHeap = ps.gcState.lastHeap;
  if (prevHeap > 0 && s.heapUsed < prevHeap * 0.85) {
    const freedMs = Math.round((prevHeap - s.heapUsed) / (1024 * 1024)); // crude proxy
    ps.gcState.count++;
    ps.gcState.totalMs    += freedMs;
    ps.gcState.lastPauseMs = freedMs;
  }
  ps.gcState.lastHeap = s.heapUsed;

  const gc: GcMetrics = {
    count:        ps.gcState.count,
    totalPauseMs: ps.gcState.totalMs,
    lastPauseMs:  ps.gcState.lastPauseMs,
  };

  return {
    managedId:      ps.id,
    pid:            ps.pid,
    heapUsed:       s.heapUsed,
    // Bun can report heapTotal below heapUsed; that total is meaningless, so 0 = unknown.
    heapTotal:      s.heapTotal >= s.heapUsed ? s.heapTotal : 0,
    rss:            s.rss,
    external:       s.external,
    arrayBuffers:   s.arrayBuffers,
    eventLoopLag:   s.lag,
    activeHandles:  s.handles,
    activeRequests: s.requests,
    gc,
    uptime:         s.uptime,
    timestamp:      Date.now(),
  };
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createRuntimeManager(intervalMs: number): RuntimeManagerHandle {
  const sessions = new Map<string, ProcessSession>();

  const poller = createPoller({
    intervalMs,
    initialDelayMs: 1_500,
    task: async () => {
      await Promise.all([...sessions.values()].map(async (ps) => {
        if (!ps.session) return;
        try {
          const metrics = toRuntimeMetrics(ps, await sampleTarget(ps.session));
          // The process may have been unregistered while the call was pending.
          if (sessions.get(ps.id) !== ps) return;
          updateRuntimeMetrics(metrics);
          bus.emit('metrics:runtime:updated', metrics);
        } catch {
          // Transient (process busy or restarting) — try again next cycle.
        }
      }));
    },
  });

  async function register(id: string, pid: number, wsUrl: string): Promise<void> {
    unregister(id);
    const ps: ProcessSession = {
      id, pid,
      session: null,
      gcState: { lastHeap: 0, count: 0, totalMs: 0, lastPauseMs: null },
    };
    sessions.set(id, ps);

    try {
      const session = await openSession(wsUrl);
      if (sessions.get(id) !== ps) { session.ws.close(); return; }
      ps.session = session;
      await inspectorCall(session, 'Runtime.enable');
    } catch (err) {
      bus.emit('app:error', {
        source: `runtime-manager:${id}`,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }

    poller.start();
  }

  function unregister(id: string): void {
    const ps = sessions.get(id);
    if (!ps) return;
    try { ps.session?.ws.close(); } catch { /* ignore */ }
    sessions.delete(id);
  }

  function stop(): void {
    poller.stop();
    for (const id of [...sessions.keys()]) unregister(id);
  }

  return {
    register: (id, pid, wsUrl) => { void register(id, pid, wsUrl); },
    unregister,
    stop,
  };
}
