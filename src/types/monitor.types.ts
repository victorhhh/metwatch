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
  kind:     'started' | 'stopped' | 'crashed' | 'restarted' | 'alert';
  process:  string;
  message:  string;
  alert?:   AlertKind;
}

export interface HistoryPoint {
  at:     number;
  cpu:    number | null;
  memory: number | null;
}
