// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 client over a local socket, for the Docker engine.
//
// Bun's fetch and node:http can't use the Windows named pipe (and fetch's
// `unix` option is unix-only), but `net` handles both, so MetWatch speaks the
// little HTTP it needs itself: one request per connection, Content-Length or
// chunked responses, plus a streaming mode for log follow.
//
// Only talks to the local engine socket; no proxies, redirects or TLS.
// ---------------------------------------------------------------------------

import net from 'net';

/** Node's Buffer type as produced by subarray/concat. */
type Bytes = Buffer<ArrayBufferLike>;

export interface DockerResponse {
  status: number;
  /** The body decoded as UTF-8 (JSON endpoints). */
  body: string;
  /** The raw body bytes — log streams are framed binary, not text. */
  bytes: Bytes;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  /** Path with query string, e.g. /v1.43/containers/json?all=true */
  path: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const requestHead = (method: string, path: string): string =>
  `${method} ${path} HTTP/1.1\r\nHost: docker\r\nAccept: application/json\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

/** Split a raw response into status, headers and the body bytes that follow. */
export function parseHead(buffer: Bytes): { status: number; headers: Record<string, string>; rest: Bytes } | null {
  const end = buffer.indexOf('\r\n\r\n');
  if (end === -1) return null;
  const [statusLine, ...lines] = buffer.subarray(0, end).toString('latin1').split('\r\n');
  const status = Number(statusLine?.split(' ')[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status, headers, rest: buffer.subarray(end + 4) };
}

/** Decode a chunked body; returns the decoded bytes and whether the end marker was seen. */
export function decodeChunked(buffer: Bytes): { body: Bytes; done: boolean; rest: Bytes } {
  const parts: Bytes[] = [];
  let offset = 0;
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const size = parseInt(buffer.subarray(offset, lineEnd).toString('latin1'), 16);
    if (Number.isNaN(size)) break;
    if (size === 0) return { body: Buffer.concat(parts), done: true, rest: Buffer.alloc(0) };
    const start = lineEnd + 2;
    if (buffer.length < start + size + 2) break;
    parts.push(buffer.subarray(start, start + size));
    offset = start + size + 2;
  }
  return { body: Buffer.concat(parts), done: false, rest: buffer.subarray(offset) };
}

/** One request/response against the engine socket. */
export function dockerRequest(socketPath: string, opts: RequestOptions): Promise<DockerResponse> {
  const { method = 'GET', path, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer: Bytes = Buffer.alloc(0);
    let settled = false;
    const finish = (err: Error | null, value?: DockerResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err); else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error(`Docker did not answer in ${timeoutMs / 1000}s`)), timeoutMs);

    socket.on('connect', () => socket.write(requestHead(method, path)));
    socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      const head = parseHead(buffer);
      if (!head) return finish(new Error('Docker closed the connection without a response'));
      const body = head.headers['transfer-encoding'] === 'chunked' ? decodeChunked(head.rest).body : head.rest;
      finish(null, { status: head.status, body: body.toString('utf8'), bytes: body });
    });
  });
}

export interface DockerStream {
  close: () => void;
}

/**
 * Streaming GET (log follow): `onData` receives body bytes as they arrive,
 * with chunked framing already removed.
 */
export function dockerStream(socketPath: string, path: string, onData: (chunk: Bytes) => void, onEnd?: (err?: Error) => void): DockerStream {
  const socket = net.connect(socketPath);
  let buffer: Bytes = Buffer.alloc(0);
  let head: ReturnType<typeof parseHead> = null;
  let chunked = false;

  socket.on('connect', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: docker\r\nAccept: application/json\r\n\r\n`));
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!head) {
      head = parseHead(buffer);
      if (!head) return;
      chunked = head.headers['transfer-encoding'] === 'chunked';
      buffer = head.rest;
      if (head.status >= 400) {
        socket.destroy();
        onEnd?.(new Error(`Docker answered ${head.status}`));
        return;
      }
    }
    if (chunked) {
      const decoded = decodeChunked(buffer);
      buffer = decoded.rest;
      if (decoded.body.length > 0) onData(decoded.body);
      if (decoded.done) socket.destroy();
    } else {
      onData(buffer);
      buffer = Buffer.alloc(0);
    }
  });
  socket.on('error', (err) => onEnd?.(err));
  socket.on('close', () => onEnd?.());

  return { close: () => socket.destroy() };
}

/**
 * Split Docker's multiplexed log stream into stdout/stderr messages. Each
 * frame is an 8-byte header (stream type, then a big-endian length) plus the
 * payload; containers with a TTY send plain text instead.
 */
export function demuxLogs(buffer: Bytes): { lines: Array<{ stream: 'stdout' | 'stderr'; text: string }>; rest: Bytes } {
  const lines: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
  let offset = 0;
  while (buffer.length - offset >= 8) {
    const type = buffer[offset];
    // A TTY container has no framing: treat anything unexpected as plain text.
    if (type !== 0 && type !== 1 && type !== 2) {
      return { lines: [...lines, { stream: 'stdout', text: buffer.subarray(offset).toString('utf8') }], rest: Buffer.alloc(0) };
    }
    const size = buffer.readUInt32BE(offset + 4);
    if (buffer.length - offset - 8 < size) break;
    lines.push({ stream: type === 2 ? 'stderr' : 'stdout', text: buffer.subarray(offset + 8, offset + 8 + size).toString('utf8') });
    offset += 8 + size;
  }
  return { lines, rest: buffer.subarray(offset) };
}
