// ---------------------------------------------------------------------------
// Which server the dashboard is showing.
//
//   #/...            this computer (the MetWatch that serves the page)
//   #/s/<name>/...   a server saved with `mw remote add`, reached through this
//                    dashboard's proxy (/s/<name>/api, /s/<name>/ws)
// ---------------------------------------------------------------------------

const PREFIX = /^#\/s\/([A-Za-z0-9][A-Za-z0-9._-]{0,31})(?=\/|$)/;

/** Saved server name in the current URL, or null for this computer. */
export function currentServer(hash: string = location.hash): string | null {
  return PREFIX.exec(hash)?.[1] ?? null;
}

/** The hash without the server prefix, e.g. "#/processes". */
export function stripServer(hash: string): string {
  return hash.replace(PREFIX, '#') || '#/';
}

/** Hash prefix for links inside the current server. */
export function serverPrefix(server: string | null = currentServer()): string {
  return server ? `#/s/${server}` : '#';
}

/** API or WebSocket path for the server being shown. */
export function serverPath(path: string, server: string | null = currentServer()): string {
  return server ? `/s/${encodeURIComponent(server)}${path}` : path;
}
