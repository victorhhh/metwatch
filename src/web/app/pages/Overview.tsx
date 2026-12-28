// ---------------------------------------------------------------------------
// Overview — host health at a glance, managed processes and recent events.
// ---------------------------------------------------------------------------

import React from 'react';
import { useLive } from '../lib/store.ts';
import { bytes, displayName, loadTone, percent, rate, uptime } from '../lib/format.ts';
import { href } from '../lib/router.ts';
import { Card, Empty, Meter, SourceBadge, StatTile, StatusPill } from '../components/ui.tsx';
import { Sparkline, TimeSeriesChart } from '../components/charts.tsx';
import { EventList } from '../components/events.tsx';
import { IconBoxes, IconCpu, IconDisk, IconMemory, IconNetwork } from '../components/icons.tsx';

export function Overview(): React.ReactElement {
  const system = useLive(s => s.system);
  const history = useLive(s => s.systemHistory);
  const processes = useLive(s => s.processes);
  const events = useLive(s => s.events);

  const cpu = system.cpu?.usage ?? null;
  const mem = system.memory;
  const fullest = [...(system.disk?.mounts ?? [])].sort((a, b) => b.percent - a.percent)[0];
  const net = system.network;
  const recent = history.slice(-60);

  const running = processes.filter(p => p.status === 'running').length;
  const crashed = processes.filter(p => p.status === 'crashed').length;
  const stopped = processes.filter(p => p.status === 'stopped').length;

  return (
    <>
      <div className="grid grid-4">
        <StatTile icon={<IconCpu />} label="CPU" value={cpu === null ? '—' : cpu.toFixed(0)} unit="%" meta={system.cpu ? `${system.cpu.coreCount} threads` : undefined}>
          <Meter value={cpu ?? 0} tone={loadTone(cpu)} label="CPU usage" />
          <Sparkline values={recent.map(s => s.cpu)} label="CPU usage trend, last two minutes" />
        </StatTile>
        <StatTile icon={<IconMemory />} label="Memory" value={mem ? mem.percent.toFixed(0) : '—'} unit="%" meta={mem ? `${bytes(mem.used)} of ${bytes(mem.total)}` : undefined}>
          <Meter value={mem?.percent ?? 0} tone={loadTone(mem?.percent)} label="Memory usage" />
          <Sparkline values={recent.map(s => s.memory)} color="var(--series-2)" label="Memory usage trend, last two minutes" />
        </StatTile>
        <StatTile icon={<IconDisk />} label={fullest ? `Disk ${fullest.mount}` : 'Disk'} value={fullest ? fullest.percent.toFixed(0) : '—'} unit="%" meta={fullest ? `${bytes(fullest.free)} free` : undefined}>
          <Meter value={fullest?.percent ?? 0} tone={loadTone(fullest?.percent)} label="Disk usage" />
          <div className="stat-meta">
            {system.disk?.io ? <><span>Read {rate(system.disk.io.readBytesPerSec)}</span><span>Write {rate(system.disk.io.writeBytesPerSec)}</span></> : <span>Measuring IO…</span>}
          </div>
        </StatTile>
        <StatTile icon={<IconNetwork />} label="Network" value={net ? rate(net.totalRxBytesPerSec) : '—'} meta={net ? <><span>↑ {rate(net.totalTxBytesPerSec)}</span>{net.tcp && <span>{net.tcp.established} TCP conns</span>}</> : undefined}>
          <Sparkline values={recent.map(s => s.rx)} label="Download rate, last minutes" />
        </StatTile>
      </div>

      <div className="grid grid-main">
        <Card
          title="Processes"
          sub={processes.length > 0 ? `${running} running${stopped ? ` · ${stopped} stopped` : ''}${crashed ? ` · ${crashed} crashed` : ''}` : undefined}
          right={<a className="btn sm" href={href({ page: 'processes' })}>View all</a>}
          flush
        >
          {processes.length === 0 ? (
            <Empty icon={<IconBoxes size={22} />} title="No managed processes">
              <p>Start one with <code>mw start app.ts --detach</code>, or run apps with <code>pm2 start</code> and <code>docker run</code> — they appear here automatically.</p>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead><tr><th>Name</th><th>Status</th><th className="r">CPU</th><th className="r">Memory</th><th className="r">Uptime</th><th className="r">Restarts</th></tr></thead>
                <tbody>
                  {processes.slice(0, 8).map(p => (
                    <tr key={p.name} className="clickable" onClick={() => { location.hash = href({ page: 'process', name: p.name }); }}>
                      <td><a className="cell-name" href={href({ page: 'process', name: p.name })}>{displayName(p)}{(p.instances ?? 1) > 1 && <span className="badge">×{p.instances}</span>}<SourceBadge source={p.source} /></a></td>
                      <td><StatusPill status={p.status} /></td>
                      <td className="r num">{percent(p.usage?.cpu)}</td>
                      <td className="r num">{bytes(p.usage?.memory)}</td>
                      <td className="r num">{uptime(p)}</td>
                      <td className="r num">{p.restarts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="Recent events" right={<a className="btn sm" href={href({ page: 'events' })}>View all</a>} flush>
          <EventList events={events} limit={7} />
        </Card>
      </div>

      <Card title="System load" sub="CPU and memory, since the dashboard opened">
        <TimeSeriesChart
          title="System load"
          height={220}
          yMax={100}
          format={v => `${Math.round(v)}%`}
          series={[
            { id: 'cpu', label: 'CPU', color: 'var(--series-1)', points: history.map(s => ({ t: s.at, v: s.cpu })) },
            { id: 'mem', label: 'Memory', color: 'var(--series-2)', points: history.map(s => ({ t: s.at, v: s.memory })) },
          ]}
        />
      </Card>
    </>
  );
}
