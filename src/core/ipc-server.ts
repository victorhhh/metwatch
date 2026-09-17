// ---------------------------------------------------------------------------
// IPC server
//
// Runs inside the instance that owns managed processes — the TUI or the
// headless daemon — and serves CLI commands, an attached TUI and the MCP
// server. Request semantics live in request-handler.ts; this file is the
// socket transport. See ipc.ts for the protocol and endpoint.
//
// Only one MetWatch instance per user can own the endpoint. If another live
// instance already holds it, this server stays disabled (a TUI still works
// standalone; a daemon exits).
// ---------------------------------------------------------------------------

import net from 'net';
import { existsSync, unlinkSync } from 'fs';
import { encodeMessage, getIpcEndpoint, parseRequest, type IpcResponse } from './ipc.ts';
import { createRequestHandler, type RequestHandlerDeps } from './request-handler.ts';
import { createLineSplitter } from '../utils/line-splitter.ts';

export { selectLogLines } from './request-handler.ts';

export interface IpcServerHandle {
  close: () => void;
}

export interface IpcServerDeps extends RequestHandlerDeps {
  endpoint?: string;
}

/** Resolve true if something is accepting connections on the endpoint. */
export function endpointIsLive(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(endpoint);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error',   () => resolve(false));
  });
}

export async function startIpcServer(deps: IpcServerDeps): Promise<IpcServerHandle | null> {
  const endpoint = deps.endpoint ?? getIpcEndpoint();
  const isPipe   = endpoint.startsWith('\\\\.\\pipe\\');
  const handle   = createRequestHandler(deps);

  if (await endpointIsLive(endpoint)) return null;
  // A unix socket file left behind by a crashed instance blocks listen().
  if (!isPipe && existsSync(endpoint)) {
    try { unlinkSync(endpoint); } catch { return null; }
  }

  const streams = new Set<() => void>();

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let unsubStream: (() => void) | null = null;

    const send = (msg: IpcResponse): void => {
      if (!socket.destroyed) socket.write(encodeMessage(msg));
    };
    const cleanup = (): void => {
      if (unsubStream) {
        streams.delete(unsubStream);
        unsubStream();
        unsubStream = null;
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    const ctx = {
      send,
      end: () => socket.end(),
      stream: (unsubs: Array<() => void>) => {
        const unsub = (): void => { for (const u of unsubs) u(); };
        unsubStream = unsub;
        streams.add(unsub);
        if (socket.destroyed) cleanup();
      },
    };

    // One request per connection; ignore anything after the first line.
    let handled = false;
    const lines = createLineSplitter((line) => {
      if (handled) return;
      handled = true;
      const req = parseRequest(line);
      if (!req) {
        send({ type: 'error', message: 'Malformed request.' });
        socket.end();
        return;
      }
      void (async () => {
        try {
          await handle(req, ctx);
        } catch (err) {
          send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
          socket.end();
        }
      })();
    });
    socket.on('data', (chunk: string) => lines.push(chunk));
  });

  // Unix sockets live in a shared temp dir: create the file already private
  // (umask) instead of chmod-ing after listen, which would leave a window where
  // another local user could connect and start commands as this user. Windows
  // named pipes get a default DACL that only lets the creator, administrators
  // and SYSTEM write to them.
  const previousUmask = isPipe ? null : process.umask(0o177);
  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(endpoint, () => resolve(true));
  }).finally(() => {
    if (previousUmask !== null) process.umask(previousUmask);
  });
  if (!listening) return null;

  return {
    close(): void {
      for (const unsub of streams) unsub();
      streams.clear();
      server.close();
      if (!isPipe) {
        try { unlinkSync(endpoint); } catch { /* already gone */ }
      }
    },
  };
}
