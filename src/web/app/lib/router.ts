// ---------------------------------------------------------------------------
// Minimal hash router: #/, #/processes, #/processes/<name>, #/logs, #/events,
// #/system, #/alerts, #/servers — optionally inside a saved server:
// #/s/<server>/processes (see context.ts).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from 'react';
import { serverPrefix, stripServer } from './context.ts';

export type Route =
  | { page: 'overview' }
  | { page: 'processes' }
  | { page: 'process'; name: string }
  | { page: 'logs' }
  | { page: 'events' }
  | { page: 'system' }
  | { page: 'alerts' }
  | { page: 'servers' };

export function parseRoute(hash: string): Route {
  const parts = stripServer(hash).replace(/^#\/?/, '').split('/').filter(Boolean);
  switch (parts[0]) {
    case 'processes':
      return parts[1] ? { page: 'process', name: decodeURIComponent(parts.slice(1).join('/')) } : { page: 'processes' };
    case 'logs': return { page: 'logs' };
    case 'events': return { page: 'events' };
    case 'system': return { page: 'system' };
    case 'alerts': return { page: 'alerts' };
    case 'servers': return { page: 'servers' };
    default: return { page: 'overview' };
  }
}

/** Link to a page of the server being shown (the servers list always belongs to this computer). */
export function href(route: Route): string {
  if (route.page === 'servers') return '#/servers';
  const prefix = serverPrefix();
  switch (route.page) {
    case 'overview': return `${prefix}/`;
    case 'process': return `${prefix}/processes/${encodeURIComponent(route.name)}`;
    default: return `${prefix}/${route.page}`;
  }
}

export function useHash(): string {
  return useSyncExternalStore(
    (cb) => { window.addEventListener('hashchange', cb); return () => window.removeEventListener('hashchange', cb); },
    () => location.hash,
  );
}

export function useRoute(): Route {
  return parseRoute(useHash());
}
