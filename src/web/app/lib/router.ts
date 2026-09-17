// ---------------------------------------------------------------------------
// Minimal hash router: #/, #/processes, #/processes/<name>, #/logs, #/events, #/system, #/alerts
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from 'react';

export type Route =
  | { page: 'overview' }
  | { page: 'processes' }
  | { page: 'process'; name: string }
  | { page: 'logs' }
  | { page: 'events' }
  | { page: 'system' }
  | { page: 'alerts' };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  switch (parts[0]) {
    case 'processes':
      return parts[1] ? { page: 'process', name: decodeURIComponent(parts.slice(1).join('/')) } : { page: 'processes' };
    case 'logs': return { page: 'logs' };
    case 'events': return { page: 'events' };
    case 'system': return { page: 'system' };
    case 'alerts': return { page: 'alerts' };
    default: return { page: 'overview' };
  }
}

export function href(route: Route): string {
  switch (route.page) {
    case 'overview': return '#/';
    case 'process': return `#/processes/${encodeURIComponent(route.name)}`;
    default: return `#/${route.page}`;
  }
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(
    (cb) => { window.addEventListener('hashchange', cb); return () => window.removeEventListener('hashchange', cb); },
    () => location.hash,
  );
  return parseRoute(hash);
}
