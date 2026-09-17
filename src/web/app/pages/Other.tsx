// ---------------------------------------------------------------------------
// Logs, Events and System pages.
// ---------------------------------------------------------------------------

import React, { useMemo, useState } from 'react';
import type { ProcessInfo } from '../../protocol.ts';
import { useLive } from '../lib/store.ts';
import { bytes, loadTone, percent, rate } from '../lib/format.ts';
import { Card, Empty, Meter, Segmented } from '../components/ui.tsx';
import { LogViewer } from '../components/logs.tsx';
import { EventList } from '../components/events.tsx';
import { TimeSeriesChart } from '../components/charts.tsx';
import { IconSearch, IconTerminal } from '../components/icons.tsx';

export function LogsPage(): React.ReactElement {
  const logs = useLive(s => s.logs);
  const sources = useLive(s => s.processes.map(p => p.name));
  return (
    <Card flush>
      {sources.length === 0 && logs.length === 0 ? (
        <Empty icon={<IconTerminal size={22} />} title="No logs yet">
          <p>Output from managed processes and PM2 apps shows up here live.</p>
        </Empty>
      ) : (
        <div style={{ paddingTop: 4 }}><LogViewer lines={logs} sources={sources} /></div>
      )}
    </Card>
  );
}

export function EventsPage(): React.ReactElement {
  const events = useLive(s => s.events);
  const [kind, setKind] = useState<'all' | 'alerts' | 'crashes' | 'lifecycle'>('all');
  const list = events.filter(e =>
    kind === 'all' || (kind === 'alerts' && e.kind === 'alert') || (kind === 'crashes' && e.kind === 'crashed')
    || (kind === 'lifecycle' && (e.kind === 'started' || e.kind === 'stopped' || e.kind === 'restarted')));
  return (
    <Card
      title="Events"
      sub="Recorded by the MetWatch daemon; alerts are configured in metwatch.config.json"
      right={<Segmented label="Kind" value={kind} onChange={setKind} options={[
        { value: 'all', label: 'All' }, { value: 'alerts', label: 'Alerts' }, { value: 'crashes', label: 'Crashes' }, { value: 'lifecycle', label: 'Lifecycle' },
      ]} />}
      flush
    >
      <EventList events={list} />
    </Card>
  );
}

type TopSort = 'cpu' | 'memory' | 'name';

const TOP_PAGE = 25;

export function SystemPage(): React.ReactElement {
  const system = useLive(s => s.system);
  const history = useLive(s => s.systemHistory);
  const top = useLive(s => s.top);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<TopSort>('cpu');
  const [limit, setLimit] = useState(TOP_PAGE);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = top.filter((p: ProcessInfo) => q === '' || p.name.toLowerCase().includes(q) || String(p.pid).startsWith(q));
    return [...list].sort((a, b) => sort === 'cpu' ? b.cpu - a.cpu : sort === 'memory' ? b.memory - a.memory : a.name.localeCompare(b.name))  }, [top, query, sort]);
  const rows = matches.slice(0, limit);

  const cpu = system.cpu;
  const mem = system.memory;
  const net = system.network;

  return (
    <>
      <div className="grid grid-2">
        <Card title="CPU" sub={cpu ? `${cpu.model} · ${cpu.coreCount} threads${cpu.loadAvg ? ` · load ${cpu.loadAvg.map(n => n.toFixed(2)).join(' ')}` : ''}` : undefined}>
          {cpu ? (
            <div className="cores">
              {cpu.cores.map(c => (
                <div key={c.index} className="core">
                  <span className="muted num">#{c.index}</span>
                  <Meter value={c.usage} tone={loadTone(c.usage)} label={`Core ${c.index}`} />
                  <span className="num" style={{ textAlign: 'right' }}>{c.usage.toFixed(0)}%</span>
                </div>
              ))}
            </div>
          ) : <span className="muted">Collecting…</span>}
        </Card>
        <Card title="Memory" sub={mem ? `${bytes(mem.total)} total` : undefined}>
          {mem ? (
            <div className="grid" style={{ gap: 14 }}>
              <div>
                <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 6 }}><span>RAM</span><span className="num">{bytes(mem.used)} · {percent(mem.percent, 0)}</span></div>
                <Meter value={mem.percent} tone={loadTone(mem.percent)} label="RAM usage" />
              </div>
              {mem.swapTotal > 0 && (
                <div>
                  <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 6 }}><span>Swap</span><span className="num">{bytes(mem.swapUsed)} of {bytes(mem.swapTotal)}</span></div>
                  <Meter value={(mem.swapUsed / mem.swapTotal) * 100} tone={loadTone((mem.swapUsed / mem.swapTotal) * 100)} label="Swap usage" />
                </div>
              )}
              <dl className="kv"><dt>Available</dt><dd className="num">{bytes(mem.free)}</dd>{mem.cached > 0 && <><dt>Cached</dt><dd className="num">{bytes(mem.cached)}</dd></>}</dl>
            </div>
          ) : <span className="muted">Collecting…</span>}
        </Card>
      </div>

      <div className="grid grid-2">
        <Card title="Network" sub={net?.tcp ? `${net.tcp.established} established · ${net.tcp.listening} listening` : undefined}>
          <TimeSeriesChart
            title="Network throughput" height={200} format={v => rate(v)} unit={1024}
            series={[
              { id: 'rx', label: 'Download', color: 'var(--series-1)', points: history.map(s => ({ t: s.at, v: s.rx })) },
              { id: 'tx', label: 'Upload', color: 'var(--series-2)', points: history.map(s => ({ t: s.at, v: s.tx })) },
            ]}
          />
          {net && net.interfaces.length > 0 && (
            <div className="table-wrap" style={{ marginTop: 12 }}>
              <table className="data">
                <thead><tr><th>Interface</th><th>Address</th><th className="r">Down</th><th className="r">Up</th></tr></thead>
                <tbody>
                  {net.interfaces.filter(i => i.operstate === 'up').map(i => (
                    <tr key={i.iface}><td>{i.iface}</td><td className="mono muted">{i.ip4 || i.ip6 || '—'}</td><td className="r num">{rate(i.rxBytesPerSec)}</td><td className="r num">{rate(i.txBytesPerSec)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title="Disks" sub={system.disk?.io ? `Read ${rate(system.disk.io.readBytesPerSec)} · Write ${rate(system.disk.io.writeBytesPerSec)}` : undefined} flush>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Mount</th><th>Usage</th><th className="r">Used</th><th className="r">Free</th><th className="r">Size</th></tr></thead>
              <tbody>
                {(system.disk?.mounts ?? []).map(m => (
                  <tr key={m.mount}>
                    <td className="mono">{m.mount}</td>
                    <td><div className="cell-bar" style={{ justifyContent: 'flex-start' }}><Meter value={m.percent} tone={loadTone(m.percent)} label={`${m.mount} usage`} /><span className="num">{m.percent.toFixed(0)}%</span></div></td>
                    <td className="r num">{bytes(m.used)}</td>
                    <td className="r num">{bytes(m.free)}</td>
                    <td className="r num">{bytes(m.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      <Card
        title="Top processes"
        sub={`${top.length} processes on this machine`}
        right={<>
          <label className="input-wrap"><IconSearch size={14} /><span className="sr-only">Search processes</span><input className="input" placeholder="Name or PID" value={query} onChange={e => setQuery(e.target.value)} /></label>
          <Segmented label="Sort" value={sort} onChange={setSort} options={[{ value: 'cpu', label: 'CPU' }, { value: 'memory', label: 'Memory' }, { value: 'name', label: 'Name' }]} />
        </>}
        flush
      >
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th className="r">PID</th><th>Name</th><th className="r">CPU</th><th className="r">Memory</th><th className="r">Threads</th></tr></thead>
            <tbody>
              {rows.map(p => (
                <tr key={p.pid}>
                  <td className="r num muted">{p.pid}</td>
                  <td>{p.name}</td>
                  <td className="r"><div className="cell-bar num"><Meter value={p.cpu} tone={loadTone(p.cpu)} label={`${p.name} CPU`} />{percent(p.cpu)}</div></td>
                  <td className="r num">{bytes(p.memory)}</td>
                  <td className="r num muted">{p.threads || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {matches.length > rows.length && (
          <div className="table-more">
            <button type="button" className="btn sm" onClick={() => setLimit(l => l + TOP_PAGE)}>
              Show more <span className="muted num">({(matches.length - rows.length).toLocaleString()} hidden)</span>
            </button>
          </div>
        )}
      </Card>
    </>
  );
}
