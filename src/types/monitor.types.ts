// ---------------------------------------------------------------------------
// Monitor & log types — shared by the host, CLI, MCP and the web dashboard.
// Pure types only: this file must stay importable from browser code.
// ---------------------------------------------------------------------------

export interface LogLine {
  id:        string;
  stream:    'stdout' | 'stderr';
  line:      string;
  timestamp: number;
}

export type AlertKind = 'crash' | 'restart-loop' | 'memory';

export interface MonitorEvent {
  at:       number;
  kind:     'started' | 'stopped' | 'crashed' | 'restarted' | 'removed' | 'alert';
  process:  string;
  message:  string;
  alert?:   AlertKind;
}

export interface HistoryPoint {
  at:     number;
  cpu:    number | null;
  memory: number | null;
}

/** A configured process as clients see it (no environment: it may hold secrets). */
export interface ConfiguredProcess {
  name:    string;
  command: string;
  args:    string[];
  cwd?:    string;
  /** Status of the loaded process; null when it isn't loaded (never started). */
  status:  'running' | 'stopped' | 'crashed' | 'restarting' | null;
}

export interface AlertTestResult {
  url:    string;
  ok:     boolean;
  error?: string;
}
