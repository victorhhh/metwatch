// ---------------------------------------------------------------------------
// App shell — sidebar navigation, top bar, connection banners, routing.
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import { useLive } from './lib/store.ts';
import { duration } from './lib/format.ts';
import { href, useRoute, type Route } from './lib/router.ts';
import { ToastProvider } from './components/ui.tsx';
import { IconBell, IconBoxes, IconGrid, IconMoon, IconPulse, IconServer, IconSliders, IconSun, IconTerminal } from './components/icons.tsx';
import { AlertsPage } from './pages/Alerts.tsx';
import { Overview } from './pages/Overview.tsx';
import { Processes } from './pages/Processes.tsx';
import { ProcessDetail } from './pages/ProcessDetail.tsx';
import { EventsPage, LogsPage, SystemPage } from './pages/Other.tsx';

type Theme = 'light' | 'dark' | null;

function readTheme(): Theme {
  try {
    const t = localStorage.getItem('mw-theme');
    return t === 'light' || t === 'dark' ? t : null;
  } catch {
    return null;
  }
}

function useTheme(): [boolean, () => void] {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const systemDark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = theme ? theme === 'dark' : systemDark;
  useEffect(() => {
    if (theme) document.documentElement.dataset['theme'] = theme;
    else delete document.documentElement.dataset['theme'];
    try {
      if (theme) localStorage.setItem('mw-theme', theme); else localStorage.removeItem('mw-theme');
    } catch { /* storage unavailable */ }
  }, [theme]);
  return [dark, () => setTheme(dark ? 'light' : 'dark')];
}

const NAV: Array<{ route: Route; label: string; icon: React.ReactElement; match: Route['page'][] }> = [
  { route: { page: 'overview' }, label: 'Overview', icon: <IconGrid />, match: ['overview'] },
  { route: { page: 'processes' }, label: 'Processes', icon: <IconBoxes />, match: ['processes', 'process'] },
  { route: { page: 'logs' }, label: 'Logs', icon: <IconTerminal />, match: ['logs'] },
  { route: { page: 'events' }, label: 'Events', icon: <IconBell />, match: ['events'] },
  { route: { page: 'system' }, label: 'System', icon: <IconServer />, match: ['system'] },
  { route: { page: 'alerts' }, label: 'Alerts', icon: <IconSliders />, match: ['alerts'] },
];

const TITLES: Record<Route['page'], string> = {
  overview: 'Overview', processes: 'Processes', process: 'Process', logs: 'Logs', events: 'Events', system: 'System', alerts: 'Alert settings',
};

function Locked(): React.ReactElement {
  return (
    <div className="center-screen">
      <div className="card" style={{ maxWidth: 440, padding: 28, textAlign: 'center' }}>
        <div className="brand-mark" style={{ margin: '0 auto 12px' }}><IconPulse /></div>
        <h1 style={{ fontSize: 18, margin: '0 0 8px' }}>This dashboard is locked</h1>
        <p className="ink-2" style={{ margin: 0 }}>Open the link printed by <code className="mono">mw web</code> in your terminal. Each run creates a new private link.</p>
      </div>
    </div>
  );
}

export function App(): React.ReactElement {
  const route = useRoute();
  const [dark, toggleTheme] = useTheme();
  const status = useLive(s => s.status);
  const host = useLive(s => s.host);
  const processCount = useLive(s => s.processes.length);
  const alerts = useLive(s => s.events.filter(e => e.kind === 'alert' && Date.now() - e.at < 3_600_000).length);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 30_000); return () => clearInterval(t); }, []);

  if (status === 'locked') return <Locked />;

  const connection = status === 'live'
    ? { tone: 'good', label: host?.instance?.mode === 'tui' ? 'Attached to dashboard' : 'Connected to daemon' }
    : status === 'instance-lost'
      ? { tone: 'critical', label: 'Daemon stopped' }
      : { tone: 'warning', label: status === 'reconnecting' ? 'Reconnecting…' : 'Connecting…' };

  let page: React.ReactElement;
  switch (route.page) {
    case 'processes': page = <Processes />; break;
    case 'process': page = <ProcessDetail name={route.name} />; break;
    case 'logs': page = <LogsPage />; break;
    case 'events': page = <EventsPage />; break;
    case 'system': page = <SystemPage />; break;
    case 'alerts': page = <AlertsPage />; break;
    default: page = <Overview />;
  }

  return (
    <ToastProvider>
      <div className="shell">
        <nav className="sidebar" aria-label="Main">
          <div className="brand"><div className="brand-mark"><IconPulse /></div><span>MetWatch</span></div>
          {NAV.map(item => (
            <a key={item.label} className="nav-item" href={href(item.route)} aria-current={item.match.includes(route.page) ? 'page' : undefined}>
              {item.icon}{item.label}
              {item.label === 'Processes' && processCount > 0 && <span className="count num">{processCount}</span>}
              {item.label === 'Events' && alerts > 0 && <span className="count num" title="Alerts in the last hour">{alerts}</span>}
            </a>
          ))}
          <div className="sidebar-foot">
            <span className={`tone-${connection.tone}`} style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--ink-2)' }}>
              <span className={`dot${status === 'live' ? ' live' : ''}`} />{connection.label}
            </span>
            {host && <span>{host.hostname} · {host.platform}</span>}
            {host && <span>Up {duration(Date.now() - host.bootTime)} · v{host.version}</span>}
          </div>
        </nav>

        <div className="main">
          <header className="topbar">
            <h1>{route.page === 'process' ? 'Processes' : TITLES[route.page]}</h1>
            {host && <span className="muted" style={{ fontSize: 13 }}>{host.hostname}</span>}
            <span className="spacer" />
            <button type="button" className="btn icon ghost" onClick={toggleTheme} aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'} title="Toggle theme">
              {dark ? <IconSun /> : <IconMoon />}
            </button>
          </header>

          {status === 'instance-lost' && (
            <div className="banner" role="alert">
              The MetWatch daemon stopped. Start it again with <code className="mono">mw daemon start</code> — this page reconnects automatically.
            </div>
          )}

          <main className="content">
            {status === 'connecting' && !host ? (
              <div className="grid grid-4">{[0, 1, 2, 3].map(i => <div key={i} className="card skeleton" style={{ height: 132 }} />)}</div>
            ) : page}
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}
