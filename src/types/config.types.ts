// ---------------------------------------------------------------------------
// Config Types
// Shape of metwatch.config.json. Loaded once at startup; changes require
// restart. The config is intentionally flat and simple — no nested schemas.
// ---------------------------------------------------------------------------

import type { ManagedProcessDef } from './managed-process.types.ts';

/** Dashboard panels that can be toggled. Kept here (not in core/) so browser code can import config types. */
export type PanelName = 'cpu' | 'memory' | 'disk' | 'network' | 'runtime' | 'processes' | 'logs';

export interface WatchedProcess {
  /** Process name to match (substring match against ProcessInfo.name) */
  name: string;
  /** Optional display label override shown in the Watched view */
  label?: string;
}

/**
 * Controls which panels are visible by default.
 * Missing keys default to true (all panels shown on first launch).
 * User can toggle panels with keyboard shortcuts at runtime.
 */
export type PanelVisibility = Partial<Record<PanelName, boolean>>;

export interface AlertWebhook {
  /** http(s) endpoint that receives a POST per alert (Telegram: https://api.telegram.org/bot<token>/sendMessage) */
  url: string;
  /** Payload shape: generic JSON, Slack ({text}), Discord ({content}) or Telegram ({chat_id, text}) */
  format: 'json' | 'slack' | 'discord' | 'telegram';
  /** Telegram only: chat to message — a numeric id (groups start with -100) or @channelname */
  chatId?: string;
}

export interface AlertsConfig {
  webhooks: AlertWebhook[];
  /** Alert when a managed process crashes. Default: true */
  crash: boolean;
  /** Alert when a process crashes this many times within the window (crash loop). null disables. */
  restartLoop: { restarts: number; withinSec: number } | null;
  /** Alert when a process's memory exceeds this many MB. null disables. */
  memoryMB: number | null;
  /** Minimum seconds between two alerts of the same kind for the same process. */
  cooldownSec: number;
}

export interface IntegrationsConfig {
  /** Show and control PM2 apps as `pm2:<name>` when a PM2 daemon is reachable. Default: true */
  pm2: boolean;
}

export interface WebConfig {
  /** Serve the web dashboard from the daemon (same as `mw daemon start --web`). Default: false */
  enabled: boolean;
  /** Port. Default: 9615 */
  port: number;
  /** Allow starting new commands from the dashboard. Default: false */
  allowExec: boolean;
  /**
   * Remote access: listen on the network, require a login (users and tokens
   * with admin / viewer roles, `mw user add`) and serve HTTPS. Default: false
   * (local only, 127.0.0.1 with a private link).
   */
  remote: boolean;
  /** Address to listen on when remote. Default: 0.0.0.0 (all interfaces) */
  listen: string;
  /** Serve HTTPS when remote. Only turn off behind a reverse proxy on this machine. Default: true */
  https: boolean;
  /** Certificate files; null uses a self-signed certificate created by MetWatch. */
  tls: { cert: string; key: string } | null;
  /** Trust X-Forwarded-For / X-Forwarded-Proto from a reverse proxy. Default: false */
  trustProxy: boolean;
}

export interface HistoryConfig {
  /** Days of CPU/memory history and events kept in the database. Default: 30 */
  retentionDays: number;
}

export interface MetWatchConfig {
  /**
   * Processes to highlight in the "Watched" view (f key).
   * If empty, the watched view will show nothing until the user adds entries.
   */
  watchedProcesses: WatchedProcess[];
  /**
   * Polling interval in milliseconds.
   * Minimum: 500ms. Default: 2000ms.
   */
  refreshInterval: number;
  /**
   * Maximum number of processes to display in the "All" view.
   * Sorted by CPU descending before truncation. Default: 50.
   */
  maxProcesses: number;
  /**
   * Processes that MetWatch should launch and manage (like PM2).
   * These are started automatically on TUI boot.
   * CLI flags (--run) are merged in at runtime and take precedence.
   */
  managedProcesses: ManagedProcessDef[];
  /**
   * Number of log lines to keep in the circular buffer per managed process.
   * Default: 500.
   */
  logScrollback: number;
  /**
   * Which panels are visible on startup.
   * All panels default to visible if this key is omitted.
   * Example: { "disk": false, "runtime": false }
   */
  panels: PanelVisibility;
  /** Notifications for crashes, restart loops and memory limits (dashboard or daemon must be running). */
  alerts: AlertsConfig;
  integrations: IntegrationsConfig;
  web: WebConfig;
  history: HistoryConfig;
}

/** Resolved config — all fields guaranteed (defaults merged in) */
export type ResolvedConfig = Required<MetWatchConfig>;

/** Lower bound enforced on refreshInterval by the config loader. */
export const MIN_REFRESH_INTERVAL_MS = 500;

export const DEFAULT_CONFIG: ResolvedConfig = {
  watchedProcesses: [],
  refreshInterval:  2000,
  maxProcesses:     50,
  managedProcesses: [],
  logScrollback:    500,
  panels: {
    cpu:       true,
    memory:    true,
    disk:      true,
    network:   true,
    runtime:   true,
    processes: true,
    logs:      true,
  },
  alerts: {
    webhooks:    [],
    crash:       true,
    restartLoop: { restarts: 5, withinSec: 300 },
    memoryMB:    null,
    cooldownSec: 300,
  },
  integrations: { pm2: true },
  web: { enabled: false, port: 9615, allowExec: false, remote: false, listen: '0.0.0.0', https: true, tls: null, trustProxy: false },
  history: { retentionDays: 30 },
};
