// ---------------------------------------------------------------------------
// Processes — every managed process and PM2 app, filterable, with actions.
// ---------------------------------------------------------------------------

import React, { useMemo, useState } from 'react';
import type { WebProcess } from '../../protocol.ts';
import { useLive } from '../lib/store.ts';
import { bytes, displayName, loadTone, percent, uptime } from '../lib/format.ts';
import { href } from '../lib/router.ts';
import { Card, Empty, Meter, Segmented, SourceBadge, StatusPill } from '../components/ui.tsx';
import { ProcessActions } from '../components/actions.tsx';
import { LaunchCard } from '../components/launch.tsx';
import { IconBoxes, IconSearch } from '../components/icons.tsx';

type SortKey = 'name' | 'cpu' | 'memory' | 'restarts' | 'uptime';

export function Processes(): React.ReactElement {
  const processes = useLive(s => s.processes);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<'all' | 'running' | 'stopped' | 'crashed'>('all');
  const [source, setSource] = useState<'all' | 'pm2' | 'docker' | 'metwatch'>('all');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'name', desc: false });

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = processes.filter(p =>
      (status === 'all' || p.status === status || (status === 'stopped' && p.status === 'restarting'))
      && (source === 'all' || (p.source ?? 'metwatch') === source)
      && (q === '' || p.name.toLowerCase().includes(q) || `${p.command} ${p.args.join(' ')}`.toLowerCase().includes(q)));
    const val = (p: WebProcess): number | string => {
      switch (sort.key) {
        case 'name': return p.name;
        case 'cpu': return p.usage?.cpu ?? -1;
        case 'memory': return p.usage?.memory ?? -1;
        case 'restarts': return p.restarts;
        case 'uptime': return p.status === 'running' && p.startedAt ? -p.startedAt : Number.NEGATIVE_INFINITY;
      }
    };
    return [...list].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
      return sort.desc ? -c : c;
    });
  }, [processes, query, status, source, sort]);

  const th = (key: SortKey, label: string, right = false): React.ReactElement => (
    <th className={right ? 'r' : undefined} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button type="button" onClick={() => setSort(s => ({ key, desc: s.key === key ? !s.desc : key !== 'name' }))}>
        {label}{sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );

  // The source filter only appears once more than one source is in play.
  const sourceOptions = useMemo(() => {
    const present = new Set(processes.map(p => p.source ?? 'metwatch'));
    if (present.size < 2) return null;
    return [
      { value: 'all' as const, label: 'All sources' },
      ...([['metwatch', 'MetWatch'], ['pm2', 'PM2'], ['docker', 'Docker']] as const)
        .filter(([value]) => present.has(value))
        .map(([value, label]) => ({ value, label })),
    ];
  }, [processes]);

  return (
    <div className="grid">
    <Card flush>
      <div className="toolbar" style={{ padding: '4px 18px 14px' }}>
        <label className="input-wrap">
          <IconSearch size={14} />
          <span className="sr-only">Search processes</span>
          <input className="input" placeholder="Search by name or command" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        <Segmented label="Status" value={status} onChange={setStatus} options={[
          { value: 'all', label: 'All' }, { value: 'running', label: 'Running' }, { value: 'stopped', label: 'Stopped' }, { value: 'crashed', label: 'Crashed' },
        ]} />
        {sourceOptions && <Segmented label="Source" value={source} onChange={setSource} options={sourceOptions} />}
      </div>

      {processes.length === 0 ? (
        <Empty icon={<IconBoxes size={22} />} title="No managed processes">
          <p>Run <code>mw start server.ts --detach</code>, <code>pm2 start app.js</code> or <code>docker run</code>.</p>
        </Empty>
      ) : rows.length === 0 ? (
        <Empty title="Nothing matches these filters" />
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                {th('name', 'Name')}
                <th>Status</th>
                {th('cpu', 'CPU', true)}
                {th('memory', 'Memory', true)}
                {th('uptime', 'Uptime', true)}
                {th('restarts', 'Restarts', true)}
                <th className="r">PID</th>
                <th className="r"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(p => (
                <tr key={p.name} className="clickable" onClick={() => { location.hash = href({ page: 'process', name: p.name }); }}>
                  <td>
                    <a className="cell-name" href={href({ page: 'process', name: p.name })} onClick={e => e.stopPropagation()}>
                      {displayName(p)}
                      {(p.instances ?? 1) > 1 && <span className="badge" title={`${p.instances} instances (${p.execMode} mode)`}>×{p.instances}</span>}
                      <SourceBadge source={p.source} />
                    </a>
                  </td>
                  <td><StatusPill status={p.status} /></td>
                  <td className="r">
                    <div className="cell-bar num">
                      {p.usage && <Meter value={p.usage.cpu} tone={loadTone(p.usage.cpu)} label={`${p.name} CPU`} />}
                      {percent(p.usage?.cpu)}
                    </div>
                  </td>
                  <td className="r num">{bytes(p.usage?.memory)}</td>
                  <td className="r num">{uptime(p)}</td>
                  <td className="r num">{p.restarts}</td>
                  <td className="r num muted">{p.pids && p.pids.length > 1 ? `${p.pids.length} pids` : p.pid ?? '—'}</td>
                  <td className="r"><ProcessActions process={p} compact /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
    <LaunchCard />
    </div>
  );
}
