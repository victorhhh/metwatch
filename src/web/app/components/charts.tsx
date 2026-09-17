// ---------------------------------------------------------------------------
// Charts — responsive SVG time series and sparklines.
//
// Follows the data-viz method: 2px lines, a 10% area wash for single series,
// hairline gridlines on a clean 0-based scale, one y-axis per chart, a legend
// for two or more series, a crosshair that snaps to the nearest timestamp
// with one tooltip listing every series (value first), keyboard navigation
// with ←/→, and a table view so no value is gated behind hover.
// ---------------------------------------------------------------------------

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { clock, niceCeil } from '../lib/format.ts';
import { IconChart, IconTable } from './icons.tsx';

export interface Series {
  id: string;
  label: string;
  /** CSS color, e.g. var(--series-1) */
  color: string;
  points: Array<{ t: number; v: number | null }>;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function pathFor(points: Array<{ x: number; y: number | null }>): string {
  let d = '';
  let pen = false;
  for (const p of points) {
    if (p.y === null) { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    pen = true;
  }
  return d;
}

export function TimeSeriesChart({ series, height = 200, format, yMax, unit = 1, empty = 'Waiting for data…', title }: {
  series: Series[];
  height?: number;
  format: (v: number) => string;
  /** Fixed ceiling (e.g. 100 for percentages); otherwise a nice ceiling over the data. */
  yMax?: number;
  /** Scale unit for round gridlines, e.g. 1024 ** 2 so memory ticks land on whole MB. */
  unit?: number;
  empty?: string;
  title: string;
}): React.ReactElement {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const tooltipId = useId();

  const left = 48;
  const right = 12;
  const top = 10;
  const bottom = 24;
  const plotW = Math.max(10, width - left - right);
  const plotH = height - top - bottom;

  const times = useMemo(() => {
    const set = new Set<number>();
    for (const s of series) for (const p of s.points) set.add(p.t);
    return [...set].sort((a, b) => a - b);
  }, [series]);

  const hasData = series.some(s => s.points.some(p => p.v !== null));
  const t0 = times[0] ?? 0;
  const t1 = times[times.length - 1] ?? 1;
  const span = Math.max(1, t1 - t0);
  const dataMax = Math.max(0, ...series.flatMap(s => s.points.map(p => p.v ?? 0)));
  // Pick a round step first so all four gridlines land on round values.
  const max = yMax ?? niceCeil((dataMax * 1.1) / 4 / unit) * 4 * unit;
  const x = (t: number): number => left + ((t - t0) / span) * plotW;
  const y = (v: number): number => top + plotH - (Math.min(v, max) / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => f * max);
  const xTicks = width > 0 ? [0, 0.5, 1].map(f => t0 + f * span) : [];

  const hoverT = hover !== null ? times[hover] : undefined;
  const valueAt = (s: Series, t: number): number | null => s.points.find(p => p.t === t)?.v ?? null;

  const onPointer = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (times.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const target = t0 + ((px - left) / plotW) * span;
    let best = 0;
    for (let i = 1; i < times.length; i++) if (Math.abs(times[i]! - target) < Math.abs(times[best]! - target)) best = i;
    setHover(best);
  };

  const onKey = (e: React.KeyboardEvent): void => {
    if (times.length === 0) return;
    if (e.key === 'ArrowLeft') { setHover(h => Math.max(0, (h ?? times.length) - 1)); e.preventDefault(); }
    if (e.key === 'ArrowRight') { setHover(h => Math.min(times.length - 1, (h ?? -1) + 1)); e.preventDefault(); }
    if (e.key === 'Escape') setHover(null);
  };

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 20, marginBottom: 6 }}>
        {series.length > 1 && (
          <div className="legend" aria-hidden="true">
            {series.map(s => <span key={s.id}><i style={{ ['--k' as string]: s.color }} />{s.label}</span>)}
          </div>
        )}
        <button
          type="button" className="btn ghost sm icon" style={{ marginLeft: 'auto' }}
          onClick={() => setAsTable(v => !v)} aria-pressed={asTable}
          aria-label={asTable ? `Show ${title} as chart` : `Show ${title} as table`} title={asTable ? 'Chart view' : 'Table view'}
        >
          {asTable ? <IconChart size={14} /> : <IconTable size={14} />}
        </button>
      </div>

      {asTable ? (
        <div className="table-wrap" style={{ maxHeight: height, overflow: 'auto' }}>
          <table className="data chart-table">
            <thead><tr><th>Time</th>{series.map(s => <th key={s.id} className="r">{s.label}</th>)}</tr></thead>
            <tbody>
              {[...times].reverse().slice(0, 200).map(t => (
                <tr key={t}><td className="num">{clock(t)}</td>{series.map(s => { const v = valueAt(s, t); return <td key={s.id} className="r num">{v === null ? '—' : format(v)}</td>; })}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div
          ref={ref} className="chart" style={{ height }} tabIndex={0} onKeyDown={onKey} onBlur={() => setHover(null)}
          role="img" aria-label={`${title} chart. Use left and right arrows to read values.`} aria-describedby={hover !== null ? tooltipId : undefined}
        >
          {!hasData || width === 0 ? (
            <div className="chart-empty" style={{ height }}>{width === 0 ? '' : empty}</div>
          ) : (
            <svg width={width} height={height} onPointerMove={onPointer} onPointerLeave={() => setHover(null)}>
              {ticks.map((v, i) => (
                <g key={i}>
                  <line className={i === 0 ? 'baseline' : 'gridline'} x1={left} x2={left + plotW} y1={y(v)} y2={y(v)} />
                  <text className="tick" x={left - 8} y={y(v) + 4} textAnchor="end">{format(v)}</text>
                </g>
              ))}
              {xTicks.map((t, i) => (
                <text key={i} className="tick" x={x(t)} y={height - 6} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}>{clock(t)}</text>
              ))}
              {series.map((s) => {
                const pts = s.points.map(p => ({ x: x(p.t), y: p.v === null ? null : y(p.v) }));
                const line = pathFor(pts);
                const valid = pts.filter((p): p is { x: number; y: number } => p.y !== null);
                const area = series.length === 1 && valid.length > 1
                  ? `${pathFor(pts)}L${valid[valid.length - 1]!.x.toFixed(1)},${(top + plotH).toFixed(1)}L${valid[0]!.x.toFixed(1)},${(top + plotH).toFixed(1)}Z`
                  : null;
                const last = valid[valid.length - 1];
                return (
                  <g key={s.id}>
                    {area && <path className="area" d={area} fill={s.color} />}
                    <path className="line" d={line} stroke={s.color} />
                    {last && hover === null && <circle className="marker" cx={last.x} cy={last.y} r={4} fill={s.color} />}
                  </g>
                );
              })}
              {hoverT !== undefined && (
                <g>
                  <line className="crosshair" x1={x(hoverT)} x2={x(hoverT)} y1={top} y2={top + plotH} />
                  {series.map((s) => {
                    const v = valueAt(s, hoverT);
                    return v === null ? null : <circle key={s.id} className="marker" cx={x(hoverT)} cy={y(v)} r={4} fill={s.color} />;
                  })}
                </g>
              )}
            </svg>
          )}
          {hoverT !== undefined && width > 0 && (
            <div
              id={tooltipId} className="tooltip" role="tooltip"
              style={{ left: Math.min(Math.max(0, x(hoverT) + 12), width - 160), top: 8 }}
            >
              <div className="t">{clock(hoverT)}</div>
              {series.map((s) => {
                const v = valueAt(s, hoverT);
                return (
                  <div className="row" key={s.id}>
                    <i className="key" style={{ ['--k' as string]: s.color }} />
                    <strong>{v === null ? '—' : format(v)}</strong>
                    <span className="muted">{s.label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Compact trend line for stat tiles: de-emphasised line, accent end dot.
 * The scale fits the visible range (it shows shape, not magnitude — the tile's
 * number and meter carry the value).
 */
export function Sparkline({ values, height = 36, color = 'var(--series-1)', label }: {
  values: Array<number | null>; height?: number; color?: string; label: string;
}): React.ReactElement {
  const [ref, width] = useWidth<HTMLDivElement>();
  const known = values.filter((v): v is number => v !== null);
  const lo = known.length > 0 ? Math.min(...known) : 0;
  const hi = known.length > 0 ? Math.max(...known) : 1;
  const pad = Math.max((hi - lo) * 0.2, Math.abs(hi) * 0.02, 0.5);
  const min = Math.max(0, lo - pad);
  const range = Math.max(1e-9, hi + pad - min);
  const pts = values.map((v, i) => ({ x: values.length > 1 ? (i / (values.length - 1)) * (width - 4) + 2 : 2, y: v === null ? null : height - 3 - ((v - min) / range) * (height - 6) }));
  const valid = pts.filter((p): p is { x: number; y: number } => p.y !== null);
  const last = valid[valid.length - 1];
  const area = valid.length > 1 ? `${pathFor(pts)}L${last!.x},${height}L${valid[0]!.x},${height}Z` : '';
  return (
    <div ref={ref} style={{ height }} role="img" aria-label={label}>
      {width > 0 && valid.length > 1 && (
        <svg width={width} height={height}>
          <path d={area} fill={color} opacity={0.08} />
          <path d={pathFor(pts)} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" opacity={0.7} />
          {last && <circle cx={last.x} cy={last.y} r={3} fill={color} stroke="var(--surface)" strokeWidth={2} />}
        </svg>
      )}
    </div>
  );
}
