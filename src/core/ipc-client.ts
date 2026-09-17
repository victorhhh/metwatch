// ---------------------------------------------------------------------------
// IPC client
//
// Talks to the running MetWatch instance (TUI or daemon) on behalf of CLI
// commands, an attached TUI and the MCP server. See ipc.ts for the protocol.
//
// Local fallback: CLI/MCP processes may register a local handler (see
// local-backend.ts). When no instance is listening, requests are answered in
// process instead — which is how `mw logs pm2:web` works with only PM2
// running. Requests that truly need an instance (info, start, history…) get
// an error from that handler, so getInstanceInfo() still reports "none".
// ---------------------------------------------------------------------------

import net from 'net';
import {
  encodeMessage, getIpcEndpoint, parseResponse,
  type InstanceInfo, type IpcRequest, type IpcResponse,
} from './ipc.ts';
import { createLineSplitter } from '../utils/line-splitter.ts';

const CONNECT_TIMEOUT_MS = 1_500;
const NO_INSTANCE_CODE = 'MW_NO_INSTANCE';

function noInstanceError(): Error {
  return Object.assign(
    new Error('No running MetWatch instance found. Start one with `mw`, `mw daemon start` or `mw start <file> --detach`.'),
    { code: NO_INSTANCE_CODE },
  );
}

/** True if the error means nothing is listening on the IPC endpoint. */
export function isNoInstanceError(err: unknown): err is Error {
  return err instanceof Error && (err as Error & { code?: string }).code === NO_INSTANCE_CODE;
}

export interface IpcStream {
  /** Resolves when the server closes the connection or `close()` is called. */
  done:  Promise<void>;
  close: () => void;
}

/** In-process request handler used when no instance is listening. */
export type LocalHandler = (req: IpcRequest, onMessage: (msg: IpcResponse) => void) => IpcStream;

let localFallback: (() => Promise<LocalHandler | null>) | null = null;

/** Register (or clear) the in-process fallback for the default endpoint. */
export function setLocalFallback(factory: (() => Promise<LocalHandler | null>) | null): void {
  localFallback = factory;
}

/**
 * Send a request and invoke `onMessage` for every response line. The returned
 * `connected` promise rejects with a no-instance error if nothing listens and
 * no local fallback can answer.
 */
export function openIpcStream(
  req: IpcRequest,
  onMessage: (msg: IpcResponse) => void,
  endpoint?: string,
): { connected: Promise<void>; stream: IpcStream } {
  const useFallback = endpoint === undefined && localFallback !== null;
  const socket = net.connect(endpoint ?? getIpcEndpoint());
  let connected = false;
  let closedByUser = false;
  let local: IpcStream | null = null;
  let resolveConnected!: () => void;
  let rejectConnected!: (err: Error) => void;
  const connectedPromise = new Promise<void>((res, rej) => { resolveConnected = res; rejectConnected = rej; });
  let resolveDone!: () => void;
  const done = new Promise<void>((res) => { resolveDone = res; });

  const noInstance = (): void => {
    if (!useFallback || closedByUser) {
      rejectConnected(noInstanceError());
      resolveDone();
      return;
    }
    void (async () => {
      const handler = await localFallback!().catch(() => null);
      if (!handler || closedByUser) {
        rejectConnected(noInstanceError());
        resolveDone();
        return;
      }
      local = handler(req, onMessage);
      resolveConnected();
      await local.done;
      resolveDone();
    })();
  };

  const timer = setTimeout(() => {
    if (!connected) {
      socket.destroy();
      noInstance();
    }
  }, CONNECT_TIMEOUT_MS);

  socket.setEncoding('utf8');
  const lines = createLineSplitter((line) => {
    const msg = parseResponse(line);
    if (msg) onMessage(msg);
  });

  socket.once('connect', () => {
    connected = true;
    clearTimeout(timer);
    socket.write(encodeMessage(req));
    resolveConnected();
  });
  socket.on('data', (chunk: string) => lines.push(chunk));
  socket.once('error', () => {
    clearTimeout(timer);
    if (!connected) noInstance();
  });
  socket.once('close', () => {
    clearTimeout(timer);
    lines.flush();
    if (connected) resolveDone();
  });

  return {
    connected: connectedPromise,
    stream: {
      done,
      close: () => {
        closedByUser = true;
        socket.destroy();
        if (local) local.close();
        else if (!connected) resolveDone();
      },
    },
  };
}

/**
 * Send a request and invoke `onMessage` for every response line until the
 * server closes the connection. Rejects with a no-instance error if nothing
 * is listening.
 */
export async function sendIpcRequest(
  req: IpcRequest,
  onMessage: (msg: IpcResponse) => void,
  endpoint?: string,
): Promise<void> {
  const { connected, stream } = openIpcStream(req, onMessage, endpoint);
  await connected;
  await stream.done;
}

/** Send a request and collect every response message. */
export async function requestAll(req: IpcRequest, endpoint?: string): Promise<IpcResponse[]> {
  const out: IpcResponse[] = [];
  await sendIpcRequest(req, m => out.push(m), endpoint);
  return out;
}

/** Send a request that has exactly one reply. Throws on an `error` reply. */
export async function requestOne(req: IpcRequest, endpoint?: string): Promise<IpcResponse> {
  const [first] = await requestAll(req, endpoint);
  if (!first) throw new Error('The MetWatch instance closed the connection without replying.');
  if (first.type === 'error') throw new Error(first.message);
  return first;
}

/** Info about the running instance, or null if none is running. */
export async function getInstanceInfo(endpoint?: string): Promise<InstanceInfo | null> {
  try {
    const res = await requestOne({ type: 'info' }, endpoint);
    return res.type === 'info' ? res.info : null;
  } catch {
    return null;
  }
}
