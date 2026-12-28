// ---------------------------------------------------------------------------
// Docker engine client — the handful of read-only endpoints MetWatch needs,
// plus stop/restart for containers the user already runs.
//
// MetWatch never creates, removes or kills containers: it only watches them
// and forwards the same stop/restart actions the managed panel offers.
// ---------------------------------------------------------------------------

import { dockerRequest, dockerStream, demuxLogs, type DockerStream } from './http.ts';

/** API version pinned in the path so a newer engine keeps the same shapes. */
const API = '/v1.41';

export interface DockerClient {
  socketPath: string;
  ping:       () => Promise<boolean>;
  version:    () => Promise<string | null>;
  list:       (all: boolean) => Promise<unknown[]>;
  inspect:    (id: string) => Promise<unknown>;
  stats:      (id: string) => Promise<unknown>;
  logs:       (id: string, tail: number) => Promise<Array<{ stream: 'stdout' | 'stderr'; text: string }>>;
  /** Follow a container's logs from `since` (unix seconds); returns a closable stream. */
  followLogs: (id: string, since: number, onLine: (line: { stream: 'stdout' | 'stderr'; text: string }) => void) => DockerStream;
  /** Follow a container's stats; the engine sends one JSON sample per second. */
  followStats: (id: string, onSample: (sample: unknown) => void) => DockerStream;
  stop:       (id: string) => Promise<void>;
  restart:    (id: string) => Promise<void>;
}

/** Default engine socket: named pipe on Windows, unix socket elsewhere. */
export function dockerSocketPath(): string {
  const host = process.env['DOCKER_HOST'];
  if (host?.startsWith('unix://')) return host.slice('unix://'.length);
  if (host?.startsWith('npipe://')) return host.slice('npipe://'.length).replace(/\//g, '\\');
  return process.platform === 'win32' ? String.raw`\\.\pipe\docker_engine` : '/var/run/docker.sock';
}

async function json(socketPath: string, path: string, timeoutMs?: number): Promise<unknown> {
  const res = await dockerRequest(socketPath, { path: `${API}${path}`, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  if (res.status >= 400) throw new Error(`Docker answered ${res.status} for ${path}`);
  return JSON.parse(res.body || 'null');
}

async function post(socketPath: string, path: string, timeoutMs: number): Promise<void> {
  const res = await dockerRequest(socketPath, { method: 'POST', path: `${API}${path}`, timeoutMs });
  // 304 = already in that state, which is not an error for stop/restart.
  if (res.status >= 400) {
    let message = res.body.trim();
    try {
      const parsed = JSON.parse(res.body) as { message?: string };
      if (parsed?.message) message = parsed.message;
    } catch { /* plain-text body */ }
    throw new Error(message || `Docker answered ${res.status}`);
  }
}

export function createDockerClient(socketPath = dockerSocketPath()): DockerClient {
  return {
    socketPath,
    async ping() {
      const res = await dockerRequest(socketPath, { path: '/_ping', timeoutMs: 3_000 });
      return res.status === 200;
    },
    async version() {
      const v = await json(socketPath, '/version') as { Version?: string } | null;
      return v?.Version ?? null;
    },
    async list(all) {
      const list = await json(socketPath, `/containers/json?all=${all ? 'true' : 'false'}`, 15_000);
      return Array.isArray(list) ? list : [];
    },
    inspect: (id) => json(socketPath, `/containers/${encodeURIComponent(id)}/json`),
    // One-shot stats: ~0.5s per container and no usable CPU delta (the engine
    // repeats the current values in precpu_stats), so the source prefers
    // followStats and keeps this for single lookups.
    stats: (id) => json(socketPath, `/containers/${encodeURIComponent(id)}/stats?stream=false`, 20_000),
    async logs(id, tail) {
      const res = await dockerRequest(socketPath, { path: `${API}/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}` });
      if (res.status >= 400) return [];
      return demuxLogs(res.bytes).lines;
    },
    followLogs(id, since, onLine) {
      let rest: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      return dockerStream(
        socketPath,
        `${API}/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&follow=1&since=${Math.floor(since)}`,
        (chunk) => {
          const out = demuxLogs(Buffer.concat([rest, chunk]));
          rest = out.rest;
          for (const line of out.lines) onLine(line);
        },
      );
    },
    followStats(id, onSample) {
      // One JSON document per line; a document can arrive split across chunks.
      let pending = '';
      return dockerStream(socketPath, `${API}/containers/${encodeURIComponent(id)}/stats?stream=true`, (chunk) => {
        pending += chunk.toString('utf8');
        const parts = pending.split(/\r?\n/);
        pending = parts.pop() ?? '';
        for (const part of parts) {
          if (!part.trim()) continue;
          try {
            onSample(JSON.parse(part));
          } catch {
            // A partial document: the next chunk completes it.
          }
        }
      });
    },
    stop: (id) => post(socketPath, `/containers/${encodeURIComponent(id)}/stop`, 30_000),
    restart: (id) => post(socketPath, `/containers/${encodeURIComponent(id)}/restart`, 30_000),
  };
}
