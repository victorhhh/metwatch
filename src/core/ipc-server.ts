// ---------------------------------------------------------------------------
// IPC server
//
// Runs inside the TUI process and answers `mw list | logs | stop` from other
// terminals. See ipc.ts for the protocol and endpoint.
//
// Only one MetWatch instance per user can own the endpoint. If another live
// instance already holds it, this server stays disabled (the TUI still works).
// ---------------------------------------------------------------------------

import net from 'net';
import { chmodSync, existsSync, unlinkSync } from 'fs';
import { bus } from './event-bus.ts';
import { encodeMessage, getIpcEndpoint, parseRequest, type IpcRequest, type IpcResponse } from './ipc.ts';
import { createLineSplitter } from '../utils/line-splitter.ts';
import type { LauncherHandle } from './launcher.ts';
import type { LogManagerHandle } from './log-manager.ts';

export interface IpcServerHandle {
  close: () => void;
}

interface IpcServerDeps {
  launcher:   LauncherHandle | null;
  logManager: LogManagerHandle | null;
  endpoint?:  string;
}

/** Resolve true if something is accepting connections on the endpoint. */
function endpointIsLive(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(endpoint);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error',   () => resolve(false));
  });
}

export async function startIpcServer(deps: IpcServerDeps): Promise<IpcServerHandle | null> {
  const { launcher, logManager } = deps;
  const endpoint = deps.endpoint ?? getIpcEndpoint();
  const isPipe   = endpoint.startsWith('\\\\.\\pipe\\');

  if (await endpointIsLive(endpoint)) return null;
  // A unix socket file left behind by a crashed instance blocks listen().
  if (!isPipe && existsSync(endpoint)) {
    try { unlinkSync(endpoint); } catch { return null; }
  }

  const followers = new Set<() => void>();

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let unsubFollow: (() => void) | null = null;

    const send = (msg: IpcResponse): void => {
      if (!socket.destroyed) socket.write(encodeMessage(msg));
    };

    const cleanup = (): void => {
      if (unsubFollow) {
        followers.delete(unsubFollow);
        unsubFollow();
        unsubFollow = null;
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    const handle = (req: IpcRequest): void => {
      const known = launcher?.getAll().map(p => p.name) ?? [];

      switch (req.type) {
        case 'list':
          send({ type: 'list', processes: launcher?.getAll() ?? [] });
          socket.end();
          return;

        case 'stop': {
          if (!launcher || known.length === 0) {
            send({ type: 'error', message: 'This MetWatch instance has no managed processes.' });
          } else if (req.name === 'all') {
            for (const name of known) launcher.stop(name);
            send({ type: 'ok', message: `Stopping ${known.length} managed process(es).` });
          } else if (known.includes(req.name)) {
            launcher.stop(req.name);
            send({ type: 'ok', message: `Stopping "${req.name}".` });
          } else {
            send({ type: 'error', message: `No managed process named "${req.name}". Known: ${known.join(', ')}` });
          }
          socket.end();
          return;
        }

        case 'logs': {
          if (!known.includes(req.name)) {
            send({
              type: 'error',
              message: known.length > 0
                ? `No managed process named "${req.name}". Known: ${known.join(', ')}`
                : 'This MetWatch instance has no managed processes.',
            });
            socket.end();
            return;
          }
          for (const line of (logManager?.getLines(req.name) ?? []).slice(-req.lines)) {
            send({ type: 'log', line });
          }
          if (!req.follow) {
            send({ type: 'end' });
            socket.end();
            return;
          }
          const unsub = bus.on('log:line', (line) => {
            if (line.id === req.name) send({ type: 'log', line });
          });
          unsubFollow = unsub;
          followers.add(unsub);
          return;
        }
      }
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
      handle(req);
    });
    socket.on('data', (chunk: string) => lines.push(chunk));
  });

  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(endpoint, () => resolve(true));
  });
  if (!listening) return null;

  if (!isPipe) {
    try { chmodSync(endpoint, 0o600); } catch { /* best effort */ }
  }

  return {
    close(): void {
      for (const unsub of followers) unsub();
      followers.clear();
      server.close();
      if (!isPipe) {
        try { unlinkSync(endpoint); } catch { /* already gone */ }
      }
    },
  };
}
