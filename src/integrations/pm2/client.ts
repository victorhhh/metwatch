// ---------------------------------------------------------------------------
// PM2 daemon connections: RPC (request/reply) and the event bus (publish).
// ---------------------------------------------------------------------------

import net from 'net';
import os from 'os';
import { join } from 'path';
import { createMessageParser, encodeMessage } from './protocol.ts';

const CALL_TIMEOUT_MS = 10_000;

export function pm2Home(): string {
  return process.env['PM2_HOME'] ?? join(os.homedir(), '.pm2');
}

/** PM2 uses fixed, machine-wide pipe names on Windows and sockets in PM2_HOME elsewhere. */
export function pm2Endpoints(platform: NodeJS.Platform = process.platform): { rpc: string; pub: string } {
  if (platform === 'win32') return { rpc: '\\\\.\\pipe\\rpc.sock', pub: '\\\\.\\pipe\\pub.sock' };
  const home = pm2Home();
  return { rpc: join(home, 'rpc.sock'), pub: join(home, 'pub.sock') };
}

function connect(endpoint: string, timeoutMs = 1_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(endpoint);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('PM2 connection timed out')); }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); resolve(sock); });
    sock.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/**
 * PM2's RPC server appends its callback after the arguments it receives. If a
 * call carries fewer arguments than the method expects, the callback lands in
 * the wrong parameter and PM2 calls `undefined` — which crashes the whole PM2
 * daemon and every app it runs. So there is no generic call(): only these
 * methods, each with its exact argument list.
 */
export const PM2_RPC_ARGS = {
  getVersion:       () => [{}],                         // (env, cb)
  getMonitorData:   () => [{}],                         // (env, cb)
  restartProcessId: (pmId: number) => [{ id: pmId }],   // (opts, cb)
  reloadProcessId:  (pmId: number) => [{ id: pmId }],   // (opts, cb)
  stopProcessId:    (pmId: number) => [pmId],           // (id, cb)
} as const;

export interface Pm2Rpc {
  getVersion:       () => Promise<string | null>;
  getMonitorData:   () => Promise<unknown[]>;
  restartProcessId: (pmId: number) => Promise<void>;
  reloadProcessId:  (pmId: number) => Promise<void>;
  stopProcessId:    (pmId: number) => Promise<void>;
  close: () => void;
  onClose: (fn: () => void) => void;
}

export async function connectPm2Rpc(endpoint = pm2Endpoints().rpc): Promise<Pm2Rpc> {
  const sock = await connect(endpoint);
  const pending = new Map<string, { resolve: (v: unknown[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const closeHandlers: Array<() => void> = [];
  let seq = 0;
  let closed = false;

  sock.on('data', createMessageParser((args) => {
    const id = args[args.length - 1];
    const reply = args[0] as { args?: unknown[]; error?: string } | undefined;
    if (typeof id !== 'string') return;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (reply && typeof reply === 'object' && 'error' in reply) p.reject(new Error(String(reply.error)));
    else p.resolve(Array.isArray(reply?.args) ? reply.args : []);
  }));

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('PM2 connection closed'));
    }
    pending.clear();
    for (const fn of closeHandlers) fn();
  };
  sock.on('close', shutdown);
  sock.on('error', shutdown);

  const call = (method: keyof typeof PM2_RPC_ARGS, args: unknown[]): Promise<unknown[]> => {
    if (closed) return Promise.reject(new Error('PM2 connection closed'));
    return new Promise((resolve, reject) => {
      const id = `metwatch:${process.pid}:${seq++}`;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`PM2 call ${method} timed out`));
      }, CALL_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      sock.write(encodeMessage([{ type: 'call', method, args }, id]));
    });
  };

  return {
    async getVersion() {
      const [v] = await call('getVersion', PM2_RPC_ARGS.getVersion());
      return typeof v === 'string' ? v : null;
    },
    async getMonitorData() {
      const [list] = await call('getMonitorData', PM2_RPC_ARGS.getMonitorData());
      return Array.isArray(list) ? list : [];
    },
    async restartProcessId(pmId) { await call('restartProcessId', PM2_RPC_ARGS.restartProcessId(pmId)); },
    async reloadProcessId(pmId) { await call('reloadProcessId', PM2_RPC_ARGS.reloadProcessId(pmId)); },
    async stopProcessId(pmId) { await call('stopProcessId', PM2_RPC_ARGS.stopProcessId(pmId)); },
    close() {
      sock.destroy();
      shutdown();
    },
    onClose(fn) {
      closeHandlers.push(fn);
    },
  };
}

export interface Pm2Bus {
  close: () => void;
  onClose: (fn: () => void) => void;
}

export async function connectPm2Bus(onEvent: (topic: string, payload: unknown) => void, endpoint = pm2Endpoints().pub): Promise<Pm2Bus> {
  const sock = await connect(endpoint);
  const closeHandlers: Array<() => void> = [];
  let closed = false;
  sock.on('data', createMessageParser((args) => {
    if (typeof args[0] === 'string') onEvent(args[0], args[1]);
  }));
  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of closeHandlers) fn();
  };
  sock.on('close', shutdown);
  sock.on('error', shutdown);
  return {
    close() { sock.destroy(); shutdown(); },
    onClose(fn) { closeHandlers.push(fn); },
  };
}
