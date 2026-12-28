// ---------------------------------------------------------------------------
// Plain-text renderers for CLI output (no colors, stable column order).
// ---------------------------------------------------------------------------

import type { Snapshot } from '../core/snapshot.ts';
import type { ManagedProcess } from '../types/managed-process.types.ts';
import type { ProcessInfo } from '../types/process.types.ts';
import { formatBytesCompact, formatRate } from '../utils/formatters.ts';
import { formatSeconds } from './output.ts';

function table(headers: string[], rows: string[][], rightAligned: ReadonlySet<number> = new Set()): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => (r[i] ?? '').length)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => (rightAligned.has(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('  ').trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

/** Containers often run inline scripts; the table shows the start of one. */
const COMMAND_WIDTH = 72;

function shortCommand(p: ManagedProcess): string {
  const full = `${p.command} ${p.args.join(' ')}`.replace(/\s+/g, ' ').trim();
  return full.length > COMMAND_WIDTH ? `${full.slice(0, COMMAND_WIDTH - 1)}…` : full;
}

export function formatManagedTable(processes: ManagedProcess[], now = Date.now()): string {
  return table(
    ['NAME', 'SOURCE', 'STATUS', 'PID', 'RESTARTS', 'UPTIME', 'COMMAND'],
    processes.map(p => [
      (p.instances ?? 1) > 1 ? `${p.name} ×${p.instances}` : p.name,
      p.source ?? 'metwatch',
      p.status,
      p.pid !== null ? String(p.pid) : '-',
      String(p.restarts),
      p.status === 'running' && p.startedAt !== null ? formatSeconds((now - p.startedAt) / 1000) : '-',
      shortCommand(p),
    ]),
    new Set([3, 4]),
  );
}

export function formatProcessTable(processes: ProcessInfo[]): string {
  return table(
    ['PID', 'CPU%', 'MEM', 'MEM%', 'NAME'],
    processes.map(p => [String(p.pid), p.cpu.toFixed(1), formatBytesCompact(p.memory), p.memoryPercent.toFixed(1), p.name]),
    new Set([0, 1, 2, 3]),
  );
}

export function formatSnapshot(s: Snapshot): string {
  const out: string[] = [];
  out.push(`${s.host.hostname} (${s.host.platform}) · up ${formatSeconds(s.host.uptimeSec)} · ${new Date(s.timestamp).toLocaleString()}`);
  out.push('');

  if (s.cpu) {
    const load = s.cpu.loadAvg ? ` · load ${s.cpu.loadAvg.map(n => n.toFixed(2)).join(' ')}` : '';
    out.push(`CPU      ${s.cpu.usage.toFixed(1)}% of ${s.cpu.coreCount} threads (${s.cpu.model})${load}`);
  }
  if (s.memory) {
    const swap = s.memory.swapTotal > 0 ? ` · swap ${formatBytesCompact(s.memory.swapUsed)}/${formatBytesCompact(s.memory.swapTotal)}` : '';
    out.push(`Memory   ${s.memory.percent.toFixed(1)}% · used ${formatBytesCompact(s.memory.used)} of ${formatBytesCompact(s.memory.total)}${swap}`);
  }
  if (s.disk) {
    for (const m of s.disk.mounts) {
      out.push(`Disk     ${m.mount} ${m.percent.toFixed(1)}% · ${formatBytesCompact(m.free)} free of ${formatBytesCompact(m.total)}`);
    }
    if (s.disk.io) out.push(`Disk IO  read ${formatRate(s.disk.io.readBytesPerSec)} · write ${formatRate(s.disk.io.writeBytesPerSec)}`);
  }
  if (s.network) {
    const tcp = s.network.tcp ? ` · TCP ${s.network.tcp.established} established, ${s.network.tcp.listening} listening` : '';
    out.push(`Network  down ${formatRate(s.network.totalRxBytesPerSec)} · up ${formatRate(s.network.totalTxBytesPerSec)}${tcp}`);
  }

  out.push('');
  out.push(`Top processes by CPU (${s.processes.count} sampled)`);
  out.push(formatProcessTable(s.processes.topCpu));
  out.push('');
  out.push('Top processes by memory');
  out.push(formatProcessTable(s.processes.topMemory));

  if (s.managed.length > 0) {
    out.push('');
    out.push('Managed processes');
    out.push(formatManagedTable(s.managed, s.timestamp));
  }
  return out.join('\n');
}
