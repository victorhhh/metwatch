// ---------------------------------------------------------------------------
// Saved processes — `mw save` writes the MetWatch processes that are running
// now to <data dir>/processes.json; the daemon starts them again with
// --resurrect (used by `mw startup`). PM2 apps are PM2's job (`pm2 save`).
//
// The file can hold environment variables passed with --env, so it is private
// to the user (0600 in a 0700 directory).
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { parseManagedProcessDef } from './config.ts';
import { dataDir, writeFileAtomic } from '../utils/paths.ts';
import { isExternalName, type ManagedProcess, type ManagedProcessDef } from '../types/managed-process.types.ts';

const VERSION = 1;

export function savedProcessesPath(): string {
  return join(dataDir(), 'processes.json');
}

/** The definition part of a running process (what's needed to start it again). */
export function toDef(p: ManagedProcess): ManagedProcessDef {
  const def: ManagedProcessDef = { name: p.name, command: p.command, args: [...p.args], autoRestart: p.autoRestart };
  if (p.cwd) def.cwd = p.cwd;
  if (p.env && Object.keys(p.env).length > 0) def.env = { ...p.env };
  if (p.inspect) def.inspect = true;
  if (p.cron) def.cron = p.cron;
  if (p.watch) def.watch = p.watch;
  if (p.watchIgnore) def.watchIgnore = [...p.watchIgnore];
  return def;
}

export function saveProcesses(processes: ManagedProcess[], path = savedProcessesPath()): ManagedProcessDef[] {
  const defs = processes.filter(p => !isExternalName(p.name)).map(toDef);
  writeFileAtomic(path, `${JSON.stringify({ version: VERSION, savedAt: Date.now(), processes: defs }, null, 2)}\n`);
  return defs;
}

/** Saved definitions; invalid entries are skipped with a warning. Never throws. */
export function loadSavedProcesses(path = savedProcessesPath()): { defs: ManagedProcessDef[]; warnings: string[] } {
  if (!existsSync(path)) return { defs: [], warnings: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    return { defs: [], warnings: [`${path}: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const list = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['processes'] : undefined;
  if (!Array.isArray(list)) return { defs: [], warnings: [`${path}: no "processes" list`] };
  const defs: ManagedProcessDef[] = [];
  const warnings: string[] = [];
  list.forEach((item, i) => {
    const result = parseManagedProcessDef(item, `processes[${i}]`);
    if ('error' in result) warnings.push(result.error);
    else defs.push(result.def);
  });
  return { defs, warnings };
}

/**
 * Drop one process from the saved list, leaving the other entries untouched.
 * False when it wasn't saved (or the file can't be read, which is not ours to fix here).
 */
export function forgetSavedProcess(name: string, path = savedProcessesPath()): boolean {
  if (!existsSync(path)) return false;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
  } catch {
    return false;
  }
  const list = raw?.['processes'];
  if (!Array.isArray(list)) return false;
  const kept = list.filter(p => (p as { name?: unknown } | null)?.name !== name);
  if (kept.length === list.length) return false;
  writeFileAtomic(path, `${JSON.stringify({ ...raw, processes: kept }, null, 2)}\n`);
  return true;
}

/** Config definitions first; saved ones are added when their name is new. */
export function mergeDefs(primary: ManagedProcessDef[], extra: ManagedProcessDef[]): ManagedProcessDef[] {
  const names = new Set(primary.map(d => d.name));
  return [...primary, ...extra.filter(d => !names.has(d.name))];
}
