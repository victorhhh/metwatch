// ---------------------------------------------------------------------------
// Log viewer — live tail with follow/pause, text search, stream filter and
// per-process identity marks. Log text is always rendered as text.
// ---------------------------------------------------------------------------

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LogLine } from '../../protocol.ts';
import { clock } from '../lib/format.ts';
import { IconArrowDown, IconPause, IconPlay, IconSearch } from './icons.tsx';
import { Segmented } from './ui.tsx';

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-7)', 'var(--series-5)', 'var(--series-4)'];

function Highlight({ text, query }: { text: string; query: string }): React.ReactElement {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const out: React.ReactNode[] = [];
  let i = 0;
  for (let hit = lower.indexOf(q); hit !== -1 && out.length < 50; hit = lower.indexOf(q, i)) {
    if (hit > i) out.push(text.slice(i, hit));
    out.push(<mark key={hit}>{text.slice(hit, hit + q.length)}</mark>);
    i = hit + q.length;
  }
  out.push(text.slice(i));
  return <>{out}</>;
}

export function LogViewer({ lines, sources, fixedSource, height = 'tall', live = true }: {
  lines: LogLine[];
  /** All process names, in a stable order (drives identity colors). */
  sources: string[];
  /** Show only this process and hide the source column/filter. */
  fixedSource?: string;
  height?: 'tall' | 'short';
  /** False for a fixed stretch of output: nothing to pause or follow. */
  live?: boolean;
}): React.ReactElement {
  const [query, setQuery] = useState('');
  const [stream, setStream] = useState<'all' | 'stdout' | 'stderr'>('all');
  const [source, setSource] = useState<string>('all');
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<LogLine[] | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  const effectiveSource = fixedSource ?? source;
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (frozen ?? lines).filter(l =>
      (effectiveSource === 'all' || l.id === effectiveSource)
      && (stream === 'all' || l.stream === stream)
      && (q === '' || l.line.toLowerCase().includes(q)));
  }, [lines, frozen, effectiveSource, stream, query]);

  useEffect(() => { setFrozen(paused ? lines : null); /* freeze on pause */ }, [paused]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const el = box.current;
    if (el && atBottom.current && !paused) el.scrollTop = el.scrollHeight;
  }, [visible, paused]);

  // Only a scroll the user starts (wheel, touch, keys, scrollbar drag) may stop
  // following; layout changes such as a window resize also fire scroll events.
  const userScrollUntil = useRef(0);
  const markUserScroll = (): void => { userScrollUntil.current = Date.now() + 800; };

  const onScroll = (): void => {
    const el = box.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (Date.now() < userScrollUntil.current) atBottom.current = bottom;
    else if (atBottom.current && !bottom && !paused) el.scrollTop = el.scrollHeight;
  };

  // Stay pinned to the latest line when the box changes size.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const colorOf = (id: string): string => SERIES[Math.max(0, sources.indexOf(id)) % SERIES.length]!;
  const showSource = !fixedSource;

  return (
    <div className="log-viewer">
      <div className="toolbar" style={{ padding: '0 18px 12px' }}>
        <label className="input-wrap">
          <IconSearch size={14} />
          <span className="sr-only">Search logs</span>
          <input className="input" placeholder="Search logs" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        {showSource && (
          <select className="select" value={source} onChange={e => setSource(e.target.value)} aria-label="Process">
            <option value="all">All processes</option>
            {sources.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        )}
        <Segmented
          label="Stream" value={stream} onChange={setStream}
          options={[{ value: 'all', label: 'All' }, { value: 'stdout', label: 'stdout' }, { value: 'stderr', label: 'stderr' }]}
        />
        <span className="muted num" style={{ marginLeft: 'auto', fontSize: 12.5 }}>{visible.length.toLocaleString()} lines</span>
        {live && (
          <button type="button" className="btn sm" onClick={() => setPaused(p => !p)} aria-pressed={paused}>
            {paused ? <IconPlay size={13} /> : <IconPause size={13} />}{paused ? 'Resume' : 'Pause'}
          </button>
        )}
      </div>
      <div
        ref={box} className={`logs ${height}`} onScroll={onScroll} role="log" aria-live="off" tabIndex={0}
        onWheel={markUserScroll} onTouchMove={markUserScroll} onPointerDown={markUserScroll} onKeyDown={markUserScroll}
      >
        {visible.length === 0 ? (
          <div className="logs-empty">{lines.length === 0 ? 'No output yet.' : 'No lines match the filters.'}</div>
        ) : (
          visible.map((l, i) => (
            <div key={`${l.timestamp}-${i}`} className={l.stream === 'stderr' ? 'log-row err' : 'log-row'}>
              <span className="time">{clock(l.timestamp)}</span>
              {showSource ? <span className="src" title={l.id}><i style={{ ['--k' as string]: colorOf(l.id) }} />{l.id}</span> : <span />}
              <span className="msg">{l.stream === 'stderr' && <span className="sr-only">stderr: </span>}<Highlight text={l.line} query={query.trim()} /></span>
            </div>
          ))
        )}
        {!atBottom.current && !paused && visible.length > 0 && (
          <div className="follow-hint">
            <button type="button" className="btn sm" onClick={() => { const el = box.current; if (el) { el.scrollTop = el.scrollHeight; atBottom.current = true; } }}>
              <IconArrowDown size={13} />Jump to latest
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
