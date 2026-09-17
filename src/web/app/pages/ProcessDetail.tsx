// ---------------------------------------------------------------------------
// Process detail — status, actions, CPU/memory history, runtime metrics,
// live logs and events for one managed process or PM2 app.
// ---------------------------------------------------------------------------

import React, { useEffect, useMemo, useState } from 'react';
import type { HistoryPoint, LogLine, MonitorEvent } from '../../protocol.ts';
import { useLive } from '../lib/store.ts';
import { fetchEvents, fetchHistory, fetchLogs } from '../lib/api.ts';
import { bytes, displayName, loadTone, percent, uptime } from '../lib/format.ts';
import { href } from '../lib/router.ts';
import { Card, Empty, Meter, Segmented, SourceBadge, StatTile, StatusPill } from '../components/ui.tsx';
import { TimeSeriesChart } from '../components/charts.tsx';
import { LogViewer } from '../components/logs.tsx';
import { EventList } from '../components/events.tsx';
import { ProcessActions } from '../components/actions.tsx';
import { IconBoxes, IconChevronLeft, IconCpu, IconMemory, IconPulse, IconRestart } from '../components/icons.tsx';

type Range = 'live' | '60' | '360' | '1440' | '10080' | '43200';

export function ProcessDetail({ name }: { name: string }): React.ReactElement {
  const proc = useLive(s => s.processes.find(p => p.name === name));
  const live = useLive(s => s.usage[name]);
  const runtime = useLive(s => s.runtime.find(r => r.managedId === name));
  const allLogs = useLive(s => s.logs);
  const liveEvents = useLive(s => s.events);
  const sources = useLive(s => s.processes.map(p => p.name));

  const [range, setRange] = useState<Range>('live');
  const [history, setHistory] = useState<HistoryPoint[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [backlog, setBacklog] = useState<LogLine[]>([]);
  const [pastEvents, setPastEvents] = useState<MonitorEvent[]>([]);

  useEffect(() => {
    if (range === 'live') return;
    let cancelled = false;
    setHistoryError(null);
    fetchHistory(name, Number(range))
      .then(points => { if (!cancelled) setHistory(points); })
      .catch((e: unknown) => { if (!cancelled) setHistoryError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [name, range]);

  useEffect(() => {
    let cancelled = false;
    fetchLogs(name, 1_000).then(l => { if (!cancelled) setBacklog(l); }).catch(() => undefined);
    fetchEvents({ process: name, limit: 100 }).then(e => { if (!cancelled) setPastEvents(e); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [name]);

  // Backlog from the server + lines that arrived live, de-duplicated by timestamp/text.
  const logs = useMemo(() => {
    const seen = new Set(backlog.map(l => `${l.timestamp}|${l.stream}|${l.line}`));
    return backlog.concat(allLogs.filter(l => l.id === name && !seen.has(`${l.timestamp}|${l.stream}|${l.line}`)));
  }, [backlog, allLogs, name]);

  const events = useMemo(() => {
    const seen = new Set(pastEvents.map(e => `${e.at}|${e.kind}|${e.message}`));
    return pastEvents.concat(liveEvents.filter(e => e.process === name && !seen.has(`${e.at}|${e.kind}|${e.message}`)));
  }, [pastEvents, liveEvents, name]);

  if (!proc) {
    return (
      <Card>
        <Empty icon={<IconBoxes size={22} />} title={`No managed process named "${name}"`}>
          <p><a className="btn sm" href={href({ page: 'processes' })}>Back to processes</a></p>
        </Empty>
      </Card>
    );
  }

  const points = range === 'live'
    ? (live ?? []).map(p => ({ at: p.at, cpu: p.cpu, memory: p.memory }))
    : history ?? [];
  const heapUsed = runtime?.heapUsed ?? proc.runtime?.heapUsedBytes;
  const heapTotal = runtime?.heapTotal ?? proc.runtime?.heapTotalBytes;
  const lag = runtime?.eventLoopLag ?? proc.runtime?.eventLoopLagMs;
  const heapPct = heapUsed !== undefined && heapTotal ? (heapUsed / heapTotal) * 100 : null;

  return (
    <>
      <div className="crumbs"><IconChevronLeft size={14} /><a href={href({ page: 'processes' })}>Processes</a></div>

      <div className="detail-head">
        <h2>{displayName(proc)}</h2>
        <StatusPill status={proc.status} />
        <SourceBadge source={proc.source} />
        {(proc.instances ?? 1) > 1 && <span className="badge">{proc.instances} instances · {proc.execMode}</span>}
        <div className="actions"><ProcessActions process={proc} /></div>
      </div>

      <div className="grid grid-4">
        <StatTile icon={<IconCpu />} label="CPU" value={proc.usage ? proc.usage.cpu.toFixed(1) : '—'} unit="%">
          <Meter value={proc.usage?.cpu ?? 0} tone={loadTone(proc.usage?.cpu)} label="CPU" />
        </StatTile>
        <StatTile icon={<IconMemory />} label="Memory" value={bytes(proc.usage?.memory)} meta={heapUsed !== undefined ? `Heap ${bytes(heapUsed)}${heapTotal ? ` of ${bytes(heapTotal)}` : ''}` : undefined}>
          {heapPct !== null && <Meter value={heapPct} tone={loadTone(heapPct)} label="Heap usage" />}
        </StatTile>
        <StatTile icon={<IconPulse />} label="Uptime" value={uptime(proc)} meta={lag !== undefined ? `Event loop lag ${lag.toFixed(1)} ms` : proc.status === 'running' ? 'No runtime metrics' : undefined} />
        <StatTile icon={<IconRestart />} label="Restarts" value={proc.restarts} meta={proc.exitCode !== null ? `Last exit code ${proc.exitCode}` : undefined} />
      </div>

      <div className="toolbar">
        <Segmented label="Time range" value={range} onChange={setRange} options={[
          { value: 'live', label: 'Live' }, { value: '60', label: '1h' }, { value: '360', label: '6h' },
          { value: '1440', label: '24h' }, { value: '10080', label: '7d' }, { value: '43200', label: '30d' },
        ]} />
        <span className="muted" style={{ fontSize: 12.5 }}>
          {range === 'live' ? 'Collected since this page opened' : 'Sampled once per minute by the MetWatch daemon'}
        </span>
      </div>
      {historyError && range !== 'live' && <div className="banner">{historyError}</div>}

      <div className="grid grid-2">
        <Card title="CPU">
          <TimeSeriesChart
            title="CPU" height={200} format={v => `${v.toFixed(v < 10 ? 1 : 0)}%`}
            series={[{ id: 'cpu', label: 'CPU', color: 'var(--series-1)', points: points.map(p => ({ t: p.at, v: p.cpu })) }]}
            empty={range === 'live' ? 'Collecting…' : 'No samples in this range yet'}
          />
        </Card>
        <Card title="Memory">
          <TimeSeriesChart
            title="Memory" height={200} format={v => bytes(v, 0)} unit={1024 * 1024}
            series={[{ id: 'mem', label: 'Memory', color: 'var(--series-2)', points: points.map(p => ({ t: p.at, v: p.memory })) }]}
            empty={range === 'live' ? 'Collecting…' : 'No samples in this range yet'}
          />
        </Card>
      </div>

      <div className="grid grid-main">
        <Card title="Logs" flush className="fill">
          <LogViewer lines={logs} sources={sources} fixedSource={name} height="short" />
        </Card>
        <div className="grid" style={{ alignContent: 'start' }}>
          <Card title="Details">
            <dl className="kv">
              <dt>Command</dt><dd className="mono">{[proc.command, ...proc.args].join(' ')}</dd>
              {proc.cwd && <><dt>Directory</dt><dd className="mono">{proc.cwd}</dd></>}
              <dt>PID</dt><dd className="num">{proc.pids && proc.pids.length > 0 ? proc.pids.join(', ') : proc.pid ?? '—'}</dd>
              {proc.pmIds && <><dt>PM2 ids</dt><dd className="num">{proc.pmIds.join(', ')}</dd></>}
              <dt>Auto restart</dt><dd>{proc.autoRestart ? 'Yes' : 'No'}</dd>
              {proc.usage && <><dt>CPU now</dt><dd className="num">{percent(proc.usage.cpu)}</dd></>}
            </dl>
          </Card>
          <Card title="Events" flush>
            <EventList events={events} limit={12} showProcess={false} />
          </Card>
        </div>
      </div>
    </>
  );
}
