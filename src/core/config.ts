// ---------------------------------------------------------------------------
// Config loader
//
// Single place that reads and validates metwatch.config.json. Used by the TUI
// bootstrap and by CLI commands. Invalid fields are dropped (falling back to
// defaults) and reported as warnings instead of crashing.
// ---------------------------------------------------------------------------

import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import {
  DEFAULT_CONFIG,
  MIN_REFRESH_INTERVAL_MS,
  type ResolvedConfig,
  type WatchedProcess,
  type PanelVisibility,
} from '../types/config.types.ts';
import type { ManagedProcessDef } from '../types/managed-process.types.ts';
import type { PanelName } from './event-bus.ts';

export const CONFIG_FILENAME = 'metwatch.config.json';

const PANEL_NAMES: readonly PanelName[] = ['cpu', 'memory', 'disk', 'network', 'runtime', 'processes', 'logs'];

export interface ConfigResult {
  config:   ResolvedConfig;
  warnings: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function parseWatched(v: unknown, warnings: string[]): WatchedProcess[] | null {
  if (!Array.isArray(v)) {
    warnings.push('watchedProcesses must be an array');
    return null;
  }
  const out: WatchedProcess[] = [];
  v.forEach((item, i) => {
    if (!isRecord(item) || typeof item['name'] !== 'string' || item['name'] === '') {
      warnings.push(`watchedProcesses[${i}] needs a non-empty "name"`);
      return;
    }
    const label = item['label'];
    out.push(typeof label === 'string' ? { name: item['name'], label } : { name: item['name'] });
  });
  return out;
}

function parseManaged(v: unknown, warnings: string[]): ManagedProcessDef[] | null {
  if (!Array.isArray(v)) {
    warnings.push('managedProcesses must be an array');
    return null;
  }
  const out: ManagedProcessDef[] = [];
  v.forEach((item, i) => {
    const where = `managedProcesses[${i}]`;
    if (!isRecord(item)) { warnings.push(`${where} must be an object`); return; }

    const { name, command, args, autoRestart, cwd, env, inspect } = item;
    if (typeof name !== 'string' || name === '')       { warnings.push(`${where} needs a non-empty "name"`); return; }
    if (typeof command !== 'string' || command === '') { warnings.push(`${where} needs a non-empty "command"`); return; }
    if (args !== undefined && !(Array.isArray(args) && args.every(a => typeof a === 'string'))) {
      warnings.push(`${where}.args must be an array of strings`); return;
    }
    if (env !== undefined && !(isRecord(env) && Object.values(env).every(x => typeof x === 'string'))) {
      warnings.push(`${where}.env must map strings to strings`); return;
    }

    const def: ManagedProcessDef = {
      name,
      command,
      args:        (args as string[] | undefined) ?? [],
      autoRestart: typeof autoRestart === 'boolean' ? autoRestart : true,
    };
    if (typeof cwd === 'string')      def.cwd = resolve(cwd);
    if (env !== undefined)            def.env = env as Record<string, string>;
    if (typeof inspect === 'boolean') def.inspect = inspect;
    out.push(def);
  });
  return out;
}

function parsePanels(v: unknown, warnings: string[]): PanelVisibility | null {
  if (!isRecord(v)) {
    warnings.push('panels must be an object');
    return null;
  }
  const out: PanelVisibility = {};
  for (const [key, value] of Object.entries(v)) {
    if (!PANEL_NAMES.includes(key as PanelName)) { warnings.push(`panels.${key} is not a known panel`); continue; }
    if (typeof value !== 'boolean')               { warnings.push(`panels.${key} must be a boolean`);    continue; }
    out[key as PanelName] = value;
  }
  return out;
}

/** Validate an already-parsed config object. Exported for tests. */
export function resolveConfig(raw: unknown): ConfigResult {
  const warnings: string[] = [];
  const config: ResolvedConfig = {
    ...DEFAULT_CONFIG,
    panels: { ...DEFAULT_CONFIG.panels },
  };

  if (!isRecord(raw)) {
    return { config, warnings: ['config root must be a JSON object'] };
  }

  if (raw['watchedProcesses'] !== undefined) {
    config.watchedProcesses = parseWatched(raw['watchedProcesses'], warnings) ?? config.watchedProcesses;
  }
  if (raw['managedProcesses'] !== undefined) {
    config.managedProcesses = parseManaged(raw['managedProcesses'], warnings) ?? config.managedProcesses;
  }
  if (raw['refreshInterval'] !== undefined) {
    const v = raw['refreshInterval'];
    if (isPositiveInt(v)) {
      if (v < MIN_REFRESH_INTERVAL_MS) warnings.push(`refreshInterval raised to the ${MIN_REFRESH_INTERVAL_MS}ms minimum`);
      config.refreshInterval = Math.max(MIN_REFRESH_INTERVAL_MS, v);
    } else {
      warnings.push('refreshInterval must be a positive integer (ms)');
    }
  }
  if (raw['maxProcesses'] !== undefined) {
    if (isPositiveInt(raw['maxProcesses'])) config.maxProcesses = raw['maxProcesses'];
    else warnings.push('maxProcesses must be a positive integer');
  }
  if (raw['logScrollback'] !== undefined) {
    if (isPositiveInt(raw['logScrollback'])) config.logScrollback = raw['logScrollback'];
    else warnings.push('logScrollback must be a positive integer');
  }
  if (raw['panels'] !== undefined) {
    config.panels = { ...config.panels, ...(parsePanels(raw['panels'], warnings) ?? {}) };
  }

  return { config, warnings };
}

/** Load metwatch.config.json from `dir` (default: cwd). Never throws. */
export function loadConfig(dir: string = process.cwd()): ConfigResult {
  const path = resolve(dir, CONFIG_FILENAME);
  if (!existsSync(path)) {
    return { config: { ...DEFAULT_CONFIG, panels: { ...DEFAULT_CONFIG.panels } }, warnings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    const result = resolveConfig({});
    result.warnings.push(`failed to parse ${CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }
  return resolveConfig(parsed);
}
