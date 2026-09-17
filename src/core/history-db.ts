// ---------------------------------------------------------------------------
// History database — CPU/memory samples and events in SQLite (bun:sqlite, no
// dependency), so history survives restarts and can go back weeks instead of
// the 24 hours the dashboard keeps in memory.
//
//   <data dir>/metwatch.db   samples(at, name, cpu, memory) · events(...)
//
// The monitor writes one row per process per sample (once a minute) and reads
// the recent window on start; longer ranges are queried straight from SQLite.
// Rows older than the retention window are deleted daily. A monitor.json from
// an older version is imported once.
// ---------------------------------------------------------------------------

import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';
import { dataDir, ensureDataDir } from '../utils/paths.ts';
import { decodeMonitorState } from './monitor-store.ts';
import type { HistoryPoint, MonitorEvent } from '../types/monitor.types.ts';

export const DEFAULT_RETENTION_DAYS = 30;
const MAX_EVENT_ROWS = 20_000;

export interface HistoryStore {
  /** Samples and events newer than `from`, to warm the in-memory window. */
  recent: (from: number) => { history: Record<string, HistoryPoint[]>; events: MonitorEvent[] };
  addSamples: (at: number, samples: Array<{ name: string; cpu: number | null; memory: number | null }>) => void;
  addEvent: (event: MonitorEvent) => void;
  /** Points of one process since `from` (straight from the database). */
  history: (name: string, from: number) => HistoryPoint[];
  events: (opts: { limit: number; since?: number; process?: string }) => MonitorEvent[];
  /** Delete data older than the retention window; returns rows removed. */
  prune: (now?: number) => number;
  close: () => void;
}

export function historyDbPath(): string {
  return join(dataDir(), 'metwatch.db');
}

export function createHistoryStore(opts: { path?: string; retentionDays?: number } = {}): HistoryStore {
  const retentionMs = (opts.retentionDays ?? DEFAULT_RETENTION_DAYS) * 86_400_000;
  const path = opts.path ?? (ensureDataDir(), historyDbPath());
  const db = new Database(path, { create: true });
  // WAL keeps readers (CLI, other queries) from blocking the writer.
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA synchronous = NORMAL');
  db.run(`CREATE TABLE IF NOT EXISTS samples (
    at INTEGER NOT NULL,
    name TEXT NOT NULL,
    cpu REAL,
    memory REAL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS samples_name_at ON samples (name, at)');
  db.run(`CREATE TABLE IF NOT EXISTS events (
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    process TEXT NOT NULL,
    message TEXT NOT NULL,
    alert TEXT
  )`);
  db.run('CREATE INDEX IF NOT EXISTS events_at ON events (at)');

  const insertSample = db.prepare('INSERT INTO samples (at, name, cpu, memory) VALUES (?, ?, ?, ?)');
  const insertEvent = db.prepare('INSERT INTO events (at, kind, process, message, alert) VALUES (?, ?, ?, ?, ?)');
  const selectHistory = db.prepare('SELECT at, cpu, memory FROM samples WHERE name = ? AND at >= ? ORDER BY at');
  const selectRecentSamples = db.prepare('SELECT at, name, cpu, memory FROM samples WHERE at >= ? ORDER BY at');
  const addSamplesTx = db.transaction((at: number, rows: Array<{ name: string; cpu: number | null; memory: number | null }>) => {
    for (const row of rows) insertSample.run(at, row.name, row.cpu, row.memory);
  });

  const toEvent = (r: { at: number; kind: string; process: string; message: string; alert: string | null }): MonitorEvent => ({
    at: r.at,
    kind: r.kind as MonitorEvent['kind'],
    process: r.process,
    message: r.message,
    ...(r.alert ? { alert: r.alert as NonNullable<MonitorEvent['alert']> } : {}),
  });

  const store: HistoryStore = {
    recent(from) {
      const history: Record<string, HistoryPoint[]> = {};
      for (const row of selectRecentSamples.all(from) as Array<{ at: number; name: string; cpu: number | null; memory: number | null }>) {
        (history[row.name] ??= []).push({ at: row.at, cpu: row.cpu, memory: row.memory });
      }
      const events = (db.prepare('SELECT at, kind, process, message, alert FROM events WHERE at >= ? ORDER BY at')
        .all(from) as Array<{ at: number; kind: string; process: string; message: string; alert: string | null }>).map(toEvent);
      return { history, events };
    },

    addSamples(at, samples) {
      if (samples.length > 0) addSamplesTx(at, samples);
    },

    addEvent(event) {
      insertEvent.run(event.at, event.kind, event.process, event.message, event.alert ?? null);
    },

    history(name, from) {
      return (selectHistory.all(name, from) as Array<{ at: number; cpu: number | null; memory: number | null }>)
        .map(r => ({ at: r.at, cpu: r.cpu, memory: r.memory }));
    },

    events({ limit, since, process }) {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (since !== undefined) { where.push('at >= ?'); params.push(since); }
      if (process !== undefined) { where.push('process = ?'); params.push(process); }
      const sql = `SELECT at, kind, process, message, alert FROM events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC LIMIT ?`;
      const rows = db.prepare(sql).all(...params, limit) as Array<{ at: number; kind: string; process: string; message: string; alert: string | null }>;
      return rows.map(toEvent).reverse();
    },

    prune(now = Date.now()) {
      const cutoff = now - retentionMs;
      const samples = db.run('DELETE FROM samples WHERE at < ?', [cutoff]).changes;
      const events = db.run('DELETE FROM events WHERE at < ?', [cutoff]).changes;
      // Keep the event log bounded even if everything is recent.
      const extra = db.run('DELETE FROM events WHERE rowid NOT IN (SELECT rowid FROM events ORDER BY at DESC LIMIT ?)', [MAX_EVENT_ROWS]).changes;
      return samples + events + extra;
    },

    close() {
      db.close();
    },
  };

  importOldJson(store, path);
  return store;
}

/** One-time import of monitor.json written before the database existed. */
function importOldJson(store: HistoryStore, dbPath: string): void {
  const jsonPath = join(dataDir(), 'monitor.json');
  if (dbPath === ':memory:' || !existsSync(jsonPath)) return;
  try {
    const state = decodeMonitorState(readFileSync(jsonPath, 'utf-8'));
    if (state) {
      const byTime = new Map<number, Array<{ name: string; cpu: number | null; memory: number | null }>>();
      for (const [name, points] of Object.entries(state.history)) {
        for (const p of points) {
          (byTime.get(p.at) ?? byTime.set(p.at, []).get(p.at)!).push({ name, cpu: p.cpu, memory: p.memory });
        }
      }
      for (const [at, rows] of byTime) store.addSamples(at, rows);
      for (const event of state.events) store.addEvent(event);
    }
    renameSync(jsonPath, `${jsonPath}.imported`);
  } catch {
    // A broken old file must never stop the daemon from starting.
  }
}
