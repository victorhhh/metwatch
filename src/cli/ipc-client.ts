// ---------------------------------------------------------------------------
// IPC client
//
// Connects to a running MetWatch TUI (see core/ipc.ts) on behalf of the
// `mw list | logs | stop` commands.
// ---------------------------------------------------------------------------

import net from 'net';
import { encodeMessage, getIpcEndpoint, parseResponse, type IpcRequest, type IpcResponse } from '../core/ipc.ts';
import { createLineSplitter } from '../utils/line-splitter.ts';

const CONNECT_TIMEOUT_MS = 1_500;

const NO_INSTANCE_CODE = 'MW_NO_INSTANCE';

function noInstanceError(): Error {
  return Object.assign(
    new Error('No running MetWatch instance found. Start one with `mw` or `mw start <file>`.'),
    { code: NO_INSTANCE_CODE },
  );
}

/** True if the error means nothing is listening on the IPC endpoint. */
export function isNoInstanceError(err: unknown): err is Error {
  return err instanceof Error && (err as Error & { code?: string }).code === NO_INSTANCE_CODE;
}

/**
 * Send a request and invoke `onMessage` for every response line until the
 * server closes the connection. Rejects with an error for which
 * `isNoInstanceError()` is true if nothing is listening.
 */
export function sendIpcRequest(
  req: IpcRequest,
  onMessage: (msg: IpcResponse) => void,
  endpoint: string = getIpcEndpoint(),
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let connected = false;

    const timer = setTimeout(() => {
      if (!connected) {
        socket.destroy();
        reject(noInstanceError());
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
    });
    socket.on('data', (chunk: string) => lines.push(chunk));
    socket.once('error', (err) => {
      clearTimeout(timer);
      if (connected) reject(err);
      else reject(noInstanceError());
    });
    socket.once('close', () => {
      clearTimeout(timer);
      lines.flush();
      if (connected) resolve();
    });
  });
}
