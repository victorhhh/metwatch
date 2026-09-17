// ---------------------------------------------------------------------------
// Config loader
//
// Single place that reads and validates metwatch.config.json. Used by the TUI
// bootstrap and by CLI commands. Invalid fields are dropped (falling back to
// defaults) and reported as warnings instead of crashing.
// ---------------------------------------------------------------------------

import { readFileSync, existsSync } from 'fs';
import { writeFileAtomic } from '../utils/paths.ts';
import { resolve } from 'path';
import { isIP } from 'net';
import {
  DEFAULT_CONFIG,
  MIN_REFRESH_INTERVAL_MS,
  type AlertsConfig,
  type AlertWebhook,
  type IntegrationsConfig,
  type WebConfig,
  type HistoryConfig,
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

/**
 * Validate one managed process definition (from the config file or an IPC
 * `start` request). Relative `cwd` values resolve against the current
 * directory.
 */
export function parseManagedProcessDef(item: unknown, where = 'process'): { def: ManagedProcessDef } | { error: string } {
  if (!isRecord(item)) return { error: `${where} must be an object` };

  const { name, command, args, autoRestart, cwd, env, inspect } = item;
  if (typeof name !== 'string' || name === '')       return { error: `${where} needs a non-empty "name"` };
  if (name.length > 64 || /[\u0000-\u001f]/.test(name)) return { error: `${where}.name must be at most 64 printable characters` };
  if (typeof command !== 'string' || command === '') return { error: `${where} needs a non-empty "command"` };
  if (args !== undefined && !(Array.isArray(args) && args.every(a => typeof a === 'string'))) {
    return { error: `${where}.args must be an array of strings` };
  }
  if (env !== undefined && !(isRecord(env) && Object.values(env).every(x => typeof x === 'string'))) {
    return { error: `${where}.env must map strings to strings` };
  }
  if (cwd !== undefined && typeof cwd !== 'string')         return { error: `${where}.cwd must be a string` };
  if (autoRestart !== undefined && typeof autoRestart !== 'boolean') return { error: `${where}.autoRestart must be a boolean` };
  if (inspect !== undefined && typeof inspect !== 'boolean')         return { error: `${where}.inspect must be a boolean` };

  const def: ManagedProcessDef = {
    name,
    command,
    args:        (args as string[] | undefined) ?? [],
    autoRestart: autoRestart ?? true,
  };
  if (typeof cwd === 'string') def.cwd = resolve(cwd);
  if (env !== undefined)       def.env = env as Record<string, string>;
  if (inspect !== undefined)   def.inspect = inspect;
  return { def };
}

function parseManaged(v: unknown, warnings: string[]): ManagedProcessDef[] | null {
  if (!Array.isArray(v)) {
    warnings.push('managedProcesses must be an array');
    return null;
  }
  const out: ManagedProcessDef[] = [];
  v.forEach((item, i) => {
    const result = parseManagedProcessDef(item, `managedProcesses[${i}]`);
    if ('error' in result) warnings.push(result.error);
    else out.push(result.def);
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

/** Numeric chat id (negative for groups/channels) or a public @channelname. */
const TELEGRAM_CHAT_ID = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

function parseAlerts(v: unknown, warnings: string[]): AlertsConfig {
  const out: AlertsConfig = {
    ...DEFAULT_CONFIG.alerts,
    webhooks: [],
    restartLoop: DEFAULT_CONFIG.alerts.restartLoop && { ...DEFAULT_CONFIG.alerts.restartLoop },
  };
  if (!isRecord(v)) {
    warnings.push('alerts must be an object');
    return out;
  }
  const { webhooks, crash, restartLoop, memoryMB, cooldownSec } = v;

  if (webhooks !== undefined) {
    if (!Array.isArray(webhooks)) {
      warnings.push('alerts.webhooks must be an array');
    } else {
      webhooks.forEach((w, i) => {
        const where = `alerts.webhooks[${i}]`;
        if (!isRecord(w) || typeof w['url'] !== 'string') { warnings.push(`${where} needs a "url"`); return; }
        let url: URL;
        try {
          url = new URL(w['url']);
        } catch {
          warnings.push(`${where}.url is not a valid URL`); return;
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') { warnings.push(`${where}.url must be http(s)`); return; }
        const format = w['format'] ?? 'json';
        if (format !== 'json' && format !== 'slack' && format !== 'discord' && format !== 'telegram') {
          warnings.push(`${where}.format must be json, slack, discord or telegram`); return;
        }
        if (format === 'telegram') {
          const chatId = typeof w['chatId'] === 'number' ? String(w['chatId']) : w['chatId'];
          if (typeof chatId !== 'string' || !TELEGRAM_CHAT_ID.test(chatId)) {
            warnings.push(`${where}.chatId must be a Telegram chat id (e.g. 123456789, -1001234567890 or @mychannel)`); return;
          }
          out.webhooks.push({ url: url.toString(), format, chatId } satisfies AlertWebhook);
          return;
        }
        out.webhooks.push({ url: url.toString(), format } satisfies AlertWebhook);
      });
    }
  }
  if (crash !== undefined) {
    if (typeof crash === 'boolean') out.crash = crash;
    else warnings.push('alerts.crash must be a boolean');
  }
  if (restartLoop !== undefined) {
    if (restartLoop === null || restartLoop === false) out.restartLoop = null;
    else if (isRecord(restartLoop) && isPositiveInt(restartLoop['restarts']) && isPositiveInt(restartLoop['withinSec'])) {
      out.restartLoop = { restarts: restartLoop['restarts'], withinSec: restartLoop['withinSec'] };
    } else warnings.push('alerts.restartLoop must be null or { "restarts": n, "withinSec": n }');
  }
  if (memoryMB !== undefined) {
    if (memoryMB === null) out.memoryMB = null;
    else if (isPositiveInt(memoryMB)) out.memoryMB = memoryMB;
    else warnings.push('alerts.memoryMB must be null or a positive integer');
  }
  if (cooldownSec !== undefined) {
    if (typeof cooldownSec === 'number' && Number.isInteger(cooldownSec) && cooldownSec >= 0) out.cooldownSec = cooldownSec;
    else warnings.push('alerts.cooldownSec must be a non-negative integer');
  }
  return out;
}

/**
 * Validate alert rules from a client (web dashboard). Unlike the config
 * loader, any problem rejects the whole update.
 */
export function parseAlertsStrict(v: unknown): { alerts: AlertsConfig } | { error: string } {
  const warnings: string[] = [];
  const alerts = parseAlerts(v, warnings);
  return warnings.length > 0 ? { error: warnings.join('; ') } : { alerts };
}

/**
 * Save alert rules into metwatch.config.json in `dir`, keeping every other
 * key. Creates the file if needed; refuses to overwrite a file that isn't
 * valid JSON.
 */
export function saveAlertsToConfig(dir: string, alerts: AlertsConfig): string {
  const path = resolve(dir, CONFIG_FILENAME);
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf-8'));
    } catch {
      throw new Error(`${path} is not valid JSON; fix it before saving alerts.`);
    }
    if (!isRecord(parsed)) throw new Error(`${path} must contain a JSON object.`);
    raw = parsed;
  }
  raw['alerts'] = alerts;
  writeFileAtomic(path, `${JSON.stringify(raw, null, 2)}\n`, 0o644);
  return path;
}

function parseIntegrations(v: unknown, warnings: string[]): IntegrationsConfig {
  const out: IntegrationsConfig = { ...DEFAULT_CONFIG.integrations };
  if (!isRecord(v)) {
    warnings.push('integrations must be an object');
    return out;
  }
  if (v['pm2'] !== undefined) {
    if (typeof v['pm2'] === 'boolean') out.pm2 = v['pm2'];
    else warnings.push('integrations.pm2 must be a boolean');
  }
  return out;
}

function parseWeb(v: unknown, warnings: string[]): WebConfig {
  const out: WebConfig = { ...DEFAULT_CONFIG.web };
  if (!isRecord(v)) {
    warnings.push('web must be an object');
    return out;
  }
  const { enabled, port, allowExec, remote, listen, https, tls, trustProxy } = v;
  for (const [name, value] of [['remote', remote], ['https', https], ['trustProxy', trustProxy]] as const) {
    if (value === undefined) continue;
    if (typeof value === 'boolean') out[name] = value;
    else warnings.push(`web.${name} must be a boolean`);
  }
  if (listen !== undefined) {
    if (typeof listen === 'string' && listen !== '' && isIP(listen) !== 0) out.listen = listen;
    else warnings.push('web.listen must be an IP address, e.g. "0.0.0.0" or "192.168.1.10"');
  }
  if (tls !== undefined && tls !== null) {
    if (isRecord(tls) && typeof tls['cert'] === 'string' && typeof tls['key'] === 'string') out.tls = { cert: resolve(tls['cert']), key: resolve(tls['key']) };
    else warnings.push('web.tls must be null or { "cert": "path", "key": "path" }');
  }
  if (enabled !== undefined) {
    if (typeof enabled === 'boolean') out.enabled = enabled;
    else warnings.push('web.enabled must be a boolean');
  }
  if (port !== undefined) {
    if (typeof port === 'number' && Number.isInteger(port) && port >= 0 && port <= 65535) out.port = port;
    else warnings.push('web.port must be an integer between 0 and 65535');
  }
  if (allowExec !== undefined) {
    if (typeof allowExec === 'boolean') out.allowExec = allowExec;
    else warnings.push('web.allowExec must be a boolean');
  }
  return out;
}

function parseHistory(v: unknown, warnings: string[]): HistoryConfig {
  const out: HistoryConfig = { ...DEFAULT_CONFIG.history };
  if (!isRecord(v)) {
    warnings.push('history must be an object');
    return out;
  }
  if (v['retentionDays'] !== undefined) {
    const days = v['retentionDays'];
    if (typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 3650) out.retentionDays = days;
    else warnings.push('history.retentionDays must be an integer between 1 and 3650');
  }
  return out;
}

function defaultConfig(): ResolvedConfig {
  return {
    ...DEFAULT_CONFIG,
    panels: { ...DEFAULT_CONFIG.panels },
    alerts: parseAlerts({}, []),
    integrations: { ...DEFAULT_CONFIG.integrations },
    web: { ...DEFAULT_CONFIG.web },
    history: { ...DEFAULT_CONFIG.history },
  };
}

/** Validate an already-parsed config object. Exported for tests. */
export function resolveConfig(raw: unknown): ConfigResult {
  const warnings: string[] = [];
  const config = defaultConfig();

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
  if (raw['alerts'] !== undefined) {
    config.alerts = parseAlerts(raw['alerts'], warnings);
  }
  if (raw['integrations'] !== undefined) {
    config.integrations = parseIntegrations(raw['integrations'], warnings);
  }
  if (raw['web'] !== undefined) {
    config.web = parseWeb(raw['web'], warnings);
  }
  if (raw['history'] !== undefined) {
    config.history = parseHistory(raw['history'], warnings);
  }

  return { config, warnings };
}

/** Load metwatch.config.json from `dir` (default: cwd). Never throws. */
export function loadConfig(dir: string = process.cwd()): ConfigResult {
  const path = resolve(dir, CONFIG_FILENAME);
  if (!existsSync(path)) {
    return { config: defaultConfig(), warnings: [] };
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
