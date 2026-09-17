// ---------------------------------------------------------------------------
// Layout
//
// Pure geometry for the dashboard. Every panel gets an explicit outer width
// and height here, so widgets never guess their size from the terminal and
// content can be fitted exactly (no wrapping, no clipped bars).
//
//   ╭ header (1 row) ─────────────────────────────╮
//   │ top:    CPU │ Memory │ Disk                 │
//   │ middle: Network │ Runtime                   │   hidden when too short
//   │ Processes                                   │
//   │ Logs                                        │   only with managed processes
//   ╰ footer (1 row) ─────────────────────────────╯
// ---------------------------------------------------------------------------

export interface LayoutInput {
  cols: number;
  rows: number;
  show: {
    disk:      boolean;
    network:   boolean;
    runtime:   boolean;
    processes: boolean;
    logs:      boolean;
  };
}

export interface Layout {
  cols: number;
  top:    { height: number; cpu: number; memory: number; disk: number };
  middle: { height: number; network: number; runtime: number };
  processes: number;
  logs:      number;
}

const MIN_PANEL_ROWS = 5;
/** Process table must keep at least this many rows (6 data rows) before the middle row is shown. */
const MIN_PROCESS_ROWS = 10;

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function computeLayout({ cols, rows, show }: LayoutInput): Layout {
  const width = Math.max(40, cols);
  const avail = Math.max(MIN_PANEL_ROWS, rows - 2); // header + footer
  const bottomWanted = show.processes || show.logs;

  // ── Heights ───────────────────────────────────────────────────────────────
  let top = clamp(Math.round(avail * 0.26), 6, 11);
  let middle = show.network || show.runtime ? clamp(Math.round(avail * 0.22), 6, 10) : 0;

  const bottomMin = (show.processes ? MIN_PROCESS_ROWS : 0) + (show.logs ? MIN_PANEL_ROWS : 0);
  // Short terminal: drop the middle row first, then shrink the top row.
  if (avail - top - middle < bottomMin) middle = 0;
  if (avail - top - middle < bottomMin) top = Math.max(MIN_PANEL_ROWS, avail - bottomMin);
  if (top > avail) top = avail;

  let bottom = avail - top - middle;
  if (!bottomWanted) {
    if (middle > 0) middle += bottom;
    else top += bottom;
    bottom = 0;
  }

  let processes = 0;
  let logs = 0;
  if (show.processes && show.logs) {
    logs = clamp(Math.round(bottom * 0.36), MIN_PANEL_ROWS, Math.max(MIN_PANEL_ROWS, bottom - MIN_PROCESS_ROWS));
    processes = bottom - logs;
  } else if (show.processes) {
    processes = bottom;
  } else if (show.logs) {
    logs = bottom;
  }

  // ── Widths ────────────────────────────────────────────────────────────────
  let cpu: number;
  let memory: number;
  let disk = 0;
  if (show.disk) {
    cpu    = Math.round(width * (width < 120 ? 0.40 : 0.38));
    memory = Math.round(width * (width < 120 ? 0.27 : 0.28));
    disk   = width - cpu - memory;
  } else {
    cpu    = Math.round(width * 0.55);
    memory = width - cpu;
  }

  let network = 0;
  let runtime = 0;
  if (middle > 0) {
    if (show.network && show.runtime) {
      runtime = clamp(Math.round(width * 0.42), 34, 64);
      network = width - runtime;
    } else if (show.network) {
      network = width;
    } else {
      runtime = width;
    }
  }

  return {
    cols: width,
    top:    { height: top, cpu, memory, disk },
    middle: { height: middle, network, runtime },
    processes,
    logs,
  };
}

// ── Process table columns ─────────────────────────────────────────────────────

export type ProcessColumnKey = 'pid' | 'user' | 'cpu' | 'cpuBar' | 'memory' | 'memoryPercent' | 'threads' | 'status' | 'name';

export interface ProcessColumn {
  key:   ProcessColumnKey;
  label: string;
  width: number;
  align: 'left' | 'right';
}

export interface ProcessColumnOptions {
  showUser:   boolean;
  showStatus: boolean;
}

/**
 * Fit process table columns into `innerWidth` (one space between columns).
 * Order follows htop: numeric columns first, NAME last taking the remaining
 * width (the widget appends the command line there when it differs).
 * Optional columns are dropped, lowest priority first, until NAME keeps at
 * least MIN_NAME columns.
 */
export function processColumns(innerWidth: number, opts: ProcessColumnOptions): ProcessColumn[] {
  const MIN_NAME = 16;
  const all: Array<ProcessColumn & { priority: number; enabled: boolean }> = [
    { key: 'pid',           label: 'PID',    width: 7,  align: 'right', priority: 0, enabled: true },
    { key: 'user',          label: 'USER',   width: 10, align: 'left',  priority: 3, enabled: opts.showUser },
    { key: 'cpu',           label: 'CPU%',   width: 6,  align: 'right', priority: 0, enabled: true },
    { key: 'cpuBar',        label: '',       width: 10, align: 'left',  priority: 4, enabled: true },
    { key: 'memory',        label: 'MEM',    width: 7,  align: 'right', priority: 0, enabled: true },
    { key: 'memoryPercent', label: 'MEM%',   width: 5,  align: 'right', priority: 2, enabled: true },
    { key: 'threads',       label: 'THR',    width: 4,  align: 'right', priority: 5, enabled: true },
    { key: 'status',        label: 'STATUS', width: 12, align: 'left',  priority: 1, enabled: opts.showStatus },
    { key: 'name',          label: 'NAME',   width: 0,  align: 'left',  priority: 0, enabled: true },
  ];

  let cols = all.filter(c => c.enabled);
  const nameWidth = (list: typeof cols): number =>
    innerWidth - list.reduce((sum, c) => sum + c.width, 0) - (list.length - 1);

  // Drop optional columns (highest priority number first) until NAME fits.
  const droppable = cols.filter(c => c.priority > 0).sort((a, b) => b.priority - a.priority);
  for (const col of droppable) {
    if (nameWidth(cols) >= MIN_NAME) break;
    cols = cols.filter(c => c !== col);
  }

  const rest = Math.max(MIN_NAME, nameWidth(cols));
  return cols.map(({ key, label, width, align }) => ({ key, label, align, width: key === 'name' ? rest : width }));
}

// ── CPU core grid ─────────────────────────────────────────────────────────────

export interface CoreGrid {
  /**
   * 'meters':  "15 ████  99%"  index, meter, percent
   * 'compact': "15▆ 99%"       index, one height-coded block, percent
   * 'blocks':  "▆"             one height-coded block per core
   */
  mode:      'meters' | 'compact' | 'blocks';
  columns:   number;
  rows:      number;
  cellWidth: number;
}

/** Arrange `cores` into at most `maxRows` rows within `width` columns. */
export function coreGrid(cores: number, width: number, maxRows: number): CoreGrid {
  const MIN_CELL = 12;         // "15 ████ 99%" — index, 4-cell meter, percent
  const MIN_COMPACT_CELL = 7;  // "15▆ 99%"
  const count = Math.max(1, cores);
  // Using every available row gives the fewest columns, i.e. the widest cells.
  const rows = Math.min(Math.max(1, maxRows), count);
  const columns = Math.ceil(count / rows);
  const cellWidth = Math.floor((width + 1) / columns) - 1;
  if (cellWidth >= MIN_CELL) {
    return { mode: 'meters', columns, rows: Math.ceil(count / columns), cellWidth };
  }
  if (cellWidth >= MIN_COMPACT_CELL) {
    return { mode: 'compact', columns, rows: Math.ceil(count / columns), cellWidth };
  }
  // Too narrow for meters: one height-coded block per core, 2 columns each.
  const blockColumns = Math.max(1, Math.floor((width + 1) / 2));
  return { mode: 'blocks', columns: blockColumns, rows: Math.ceil(count / blockColumns), cellWidth: 1 };
}
