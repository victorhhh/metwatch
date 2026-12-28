// ---------------------------------------------------------------------------
// Managed source — the contract every external process manager implements
// (PM2 apps as `pm2:<app>`, Docker containers as `docker:<name>`).
//
// The registry routes by `prefix`, so adding a source is: implement this
// interface, create it in host.ts / local-backend.ts, and pass it along.
// A source never creates or deletes anything: MetWatch only observes and
// stops/restarts what the other tool already manages.
// ---------------------------------------------------------------------------

import type { LogLine } from './log-manager.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';

export interface ManagedSourceHandle {
  /** Name prefix that routes to this source, e.g. `pm2:` — including the colon. */
  prefix: string;
  /** Human-readable name used in error messages ("PM2", "Docker"). */
  label: string;
  start:     () => Promise<void>;
  stop:      () => void;
  /** Whether the underlying daemon is reachable right now. */
  connected: () => boolean;
  version:   () => string | null;
  getAll:    () => ManagedProcess[];
  get:       (id: string) => ManagedProcess | undefined;
  /** Log history for `<prefix><name>` or `<prefix>all`, oldest first. */
  history:   (id: string, lines: number) => Promise<LogLine[]>;
  restart:   (id: string) => Promise<string>;
  stopApp:   (id: string) => Promise<string>;
  /** Zero-downtime reload where the source supports it; restart otherwise. */
  reload:    (id: string) => Promise<string>;
  refresh:   () => Promise<void>;
}
