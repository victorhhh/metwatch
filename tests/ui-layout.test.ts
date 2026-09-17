import { describe, expect, test } from 'bun:test';
import { computeLayout, coreGrid, processColumns } from '../src/ui/layout.ts';
import { topBorder } from '../src/ui/components/panel.tsx';
import { barGlyph, meterCells, sparkString } from '../src/ui/components/charts.tsx';
import { RingBuffer } from '../src/ui/components/ring-buffer.ts';
import { selectRows } from '../src/ui/widgets/process-table.widget.tsx';
import type { ProcessInfo } from '../src/types/process.types.ts';

const ALL = { disk: true, network: true, runtime: true, processes: true, logs: true };

describe('computeLayout', () => {
  test('fills the terminal exactly (header + footer + panels)', () => {
    for (const [cols, rows] of [[80, 24], [120, 40], [160, 50], [100, 30]] as const) {
      const l = computeLayout({ cols, rows, show: ALL });
      expect(1 + l.top.height + l.middle.height + l.processes + l.logs + 1).toBe(rows);
      expect(l.top.cpu + l.top.memory + l.top.disk).toBe(cols);
      if (l.middle.height > 0) expect(l.middle.network + l.middle.runtime).toBe(cols);
    }
  });

  test('short terminals drop the middle row to keep the process table usable', () => {
    const l = computeLayout({ cols: 80, rows: 24, show: ALL });
    expect(l.middle.height).toBe(0);
    expect(l.processes).toBeGreaterThanOrEqual(10);
  });

  test('without disk / runtime / logs the remaining panels take the space', () => {
    const l = computeLayout({ cols: 120, rows: 40, show: { ...ALL, disk: false, runtime: false, logs: false } });
    expect(l.top.disk).toBe(0);
    expect(l.middle.network).toBe(120);
    expect(l.logs).toBe(0);
    expect(1 + l.top.height + l.middle.height + l.processes + 1).toBe(40);
  });
});

describe('processColumns', () => {
  const total = (cols: ReturnType<typeof processColumns>): number =>
    cols.reduce((s, c) => s + c.width, 0) + cols.length - 1;

  test('uses the full width with NAME last', () => {
    const cols = processColumns(116, { showUser: false, showStatus: true });
    expect(total(cols)).toBe(116);
    expect(cols.at(-1)?.key).toBe('name');
  });

  test('drops optional columns before NAME gets too narrow', () => {
    const cols = processColumns(50, { showUser: true, showStatus: true });
    const name = cols.find(c => c.key === 'name')!;
    expect(name.width).toBeGreaterThanOrEqual(16);
    expect(cols.map(c => c.key)).not.toContain('threads');
    expect(cols.map(c => c.key)).toEqual(expect.arrayContaining(['pid', 'cpu', 'memory', 'name']));
  });
});

describe('coreGrid', () => {
  test('meters when wide enough, then compact cells, then blocks', () => {
    expect(coreGrid(16, 44, 7)).toMatchObject({ mode: 'meters', columns: 3, rows: 6 });
    expect(coreGrid(16, 36, 4)).toMatchObject({ mode: 'compact', columns: 4, rows: 4 });
    expect(coreGrid(16, 23, 3)).toMatchObject({ mode: 'blocks', columns: 12, rows: 2 });
  });
});

test('topBorder spans the width and shortens info before dropping it', () => {
  const full = topBorder(40, 'CPU', 'AMD Ryzen');
  expect(4 + full.title.length + full.fill + full.info.length).toBe(40);
  expect(full.info).toBe(' AMD Ryzen ');

  const short = topBorder(24, 'CPU', 'AMD Ryzen 7 5700G with Radeon Graphics');
  expect(4 + short.title.length + short.fill + short.info.length).toBe(24);
  expect(short.info.endsWith('… ')).toBe(true);

  expect(topBorder(12, 'Processes', 'x').info).toBe('');
});

test('meterCells clamps and rounds', () => {
  expect(meterCells(50, 10)).toBe(5);
  expect(meterCells(150, 10)).toBe(10);
  expect(meterCells(Number.NaN, 10)).toBe(0);
});

test('sparkString scales to max and left-pads', () => {
  expect(sparkString([0, 50, 100], 5, 100)).toBe('  ▁▄█');
  expect(sparkString([1, 2, 3, 4], 2, 4)).toBe('▆█');
});

test('barGlyph fills rows from the baseline', () => {
  expect(barGlyph(2.5, 0, 'up')).toBe('█');
  expect(barGlyph(2.5, 2, 'up')).toBe('▄');
  expect(barGlyph(2.5, 3, 'up')).toBe(' ');
  expect(barGlyph(0.5, 0, 'down')).toBe('▀');
});

test('RingBuffer keeps the latest samples in order', () => {
  const rb = new RingBuffer(3);
  expect(rb.last(5)).toEqual([]);
  for (const v of [1, 2, 3, 4]) rb.push(v);
  expect(rb.last(5)).toEqual([2, 3, 4]);
  expect(rb.last(2)).toEqual([3, 4]);
  expect(rb.maxOfLast(2)).toBe(4);
});

function proc(pid: number, name: string, cpu: number, memory: number, command = name): ProcessInfo {
  return { pid, name, command, cpu, memory, memoryPercent: 0, status: 'running', startedAt: null, ppid: null, user: '', threads: 1, handles: 0 };
}

describe('selectRows', () => {
  const raw = [proc(1, 'node', 5, 10), proc(2, 'chrome', 50, 900), proc(3, 'bun', 1, 20, 'bun run api.ts'), proc(4, 'python', 0, 5)];
  const base = { mode: 'all' as const, sort: 'cpu' as const, filter: '', watched: [] as string[], managed: new Map<number, string>() };

  test('sorts by the chosen key', () => {
    expect(selectRows(raw, base).map(p => p.pid)).toEqual([2, 1, 3, 4]);
    expect(selectRows(raw, { ...base, sort: 'name' }).map(p => p.name)).toEqual(['bun', 'chrome', 'node', 'python']);
  });

  test('filters by name, command, PID prefix and managed name', () => {
    expect(selectRows(raw, { ...base, filter: 'api.ts' }).map(p => p.pid)).toEqual([3]);
    expect(selectRows(raw, { ...base, filter: '4' }).map(p => p.pid)).toEqual([4]);
    expect(selectRows(raw, { ...base, filter: 'worker', managed: new Map([[1, 'worker']]) }).map(p => p.pid)).toEqual([1]);
  });

  test('watched view includes watched names and managed PIDs', () => {
    const rows = selectRows(raw, { ...base, mode: 'watched', watched: ['pyth'], managed: new Map([[3, 'api']]) });
    expect(rows.map(p => p.pid)).toEqual([3, 4]);
  });
});
