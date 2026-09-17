// ---------------------------------------------------------------------------
// Servers — every server saved with `mw remote add`, with live health, and a
// way into each one's full dashboard (proxied by this computer's MetWatch).
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import type { ServerEntry, ServerSummary } from '../../protocol.ts';
import { fetchLocalSummary, fetchServers } from '../lib/api.ts';
import { duration, loadTone } from '../lib/format.ts';
import { Card, Empty, Meter } from '../components/ui.tsx';
import { IconAlert, IconCheck, IconServer, IconX } from '../components/icons.tsx';

const REFRESH_MS = 15_000;

function Health({ summary }: { summary: ServerSummary }): React.ReactElement {
  const bar = (label: string, value: number | null): React.ReactElement => (
    <div className="server-metric">
      <span className="muted">{label}</span>
      <Meter value={value ?? 0} tone={loadTone(value)} label={`${label} usage`} />
      <span className="num">{value === null ? '—' : `${Math.round(value)}%`}</span>
    </div>
  );
  const p = summary.processes;
  return (
    <>
      {bar('CPU', summary.cpu)}
      {bar('Memory', summary.memory)}
      {bar('Disk', summary.disk)}
      <div className="server-facts">
        <span className={p.crashed > 0 ? 'tone-critical strong' : ''}>
          {p.running}/{p.total} running{p.crashed > 0 ? ` · ${p.crashed} crashed` : ''}{p.restarting > 0 ? ` · ${p.restarting} restarting` : ''}
        </span>
        {summary.alertsLastHour > 0 && (
          <span className="pill tone-serious"><IconAlert size={12} />{summary.alertsLastHour} alert{summary.alertsLastHour === 1 ? '' : 's'} (1h)</span>
        )}
        <span className="muted">{summary.platform} · up {duration(summary.uptimeSec * 1000)} · v{summary.version}</span>
      </div>
    </>
  );
}

function ServerCard({ title, subtitle, badge, entryHref, summary, error }: {
  title: string; subtitle: string; badge?: string; entryHref: string; summary: ServerSummary | null; error: string | null;
}): React.ReactElement {
  const online = summary !== null;
  return (
    <section className={`card server-card${online ? '' : ' offline'}`}>
      <header className="server-head">
        <div className="server-title">
          <a href={entryHref}><strong>{title}</strong></a>
          <span className="muted">{subtitle}</span>
        </div>
        {badge && <span className="badge">{badge}</span>}
        <span className={`pill tone-${online ? 'good' : 'critical'}`}>
          {online ? <IconCheck size={13} /> : <IconX size={13} />}{online ? 'Online' : 'Offline'}
        </span>
      </header>
      {summary ? <Health summary={summary} /> : <p className="server-error">{error ?? 'Waiting for the first reading…'}</p>}
      <a className="btn sm server-open" href={entryHref} aria-disabled={!online}>Open dashboard</a>
    </section>
  );
}

export function ServersPage(): React.ReactElement {
  const [servers, setServers] = useState<ServerEntry[] | null>(null);
  const [local, setLocal] = useState<ServerSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = (): void => {
      fetchServers()
        .then(res => { if (alive) { setServers(res.servers); setError(null); } })
        .catch((err: unknown) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
      fetchLocalSummary().then(s => { if (alive) setLocal(s); }).catch(() => undefined);
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const online = servers?.filter(s => s.online).length ?? 0;
  const crashed = servers?.reduce((n, s) => n + (s.summary?.processes.crashed ?? 0), 0) ?? 0;

  return (
    <div className="grid">
      <div className="servers-summary muted">
        {servers === null
          ? 'Checking servers…'
          : `${servers.length} saved server${servers.length === 1 ? '' : 's'} · ${online} online${crashed > 0 ? ` · ${crashed} crashed process${crashed === 1 ? '' : 'es'}` : ''} · refreshes every ${REFRESH_MS / 1000}s`}
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="server-grid">
        <ServerCard title="This computer" subtitle={local?.hostname ?? ''} entryHref="#/" summary={local} error={null} />
        {servers?.map(s => (
          <ServerCard
            key={s.name}
            title={s.name}
            subtitle={s.url.replace(/^https?:\/\//, '')}
            badge={s.role === 'admin' ? 'Admin' : 'Viewer'}
            entryHref={`#/s/${s.name}/`}
            summary={s.summary}
            error={s.error}
          />
        ))}
      </div>
      {servers !== null && servers.length === 0 && (
        <Card>
          <Empty icon={<IconServer size={22} />} title="No servers added yet">
            <p>On each server: <code>mw user add ana --role admin</code> and <code>mw daemon start --web --remote</code>.</p>
            <p>Then on this computer: <code>mw remote add prod https://server:9615</code> — it appears here.</p>
          </Empty>
        </Card>
      )}
    </div>
  );
}
