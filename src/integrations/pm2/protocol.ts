// ---------------------------------------------------------------------------
// PM2 wire protocol
//
// PM2's daemon talks over two local sockets using AMP framing:
//
//   message  = meta byte (version << 4 | argc) + argc × (uint32 BE length + bytes)
//   argument = "s:" + utf8 string | "j:" + JSON | raw bytes
//
//   rpc.sock  request/reply. Request args: [{type:'call', method, args}, id].
//             Reply args: [{args:[result…]} | {error, stack}, id].
//   pub.sock  publish only. Messages: [topic, payload].
//
// This is an independent implementation written from observed behaviour, so
// MetWatch (MIT) talks to PM2 as a separate program and bundles none of its
// AGPL code.
// ---------------------------------------------------------------------------

const VERSION = 1;
const MAX_ARGS = 15; // 4-bit argc

export function packArg(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(`s:${value}`, 'utf8');
  return Buffer.from(`j:${JSON.stringify(value ?? null)}`, 'utf8');
}

export function unpackArg(buf: Buffer): unknown {
  if (buf.length >= 2 && buf[1] === 0x3a) {
    if (buf[0] === 0x6a) return JSON.parse(buf.subarray(2).toString('utf8')); // j:
    if (buf[0] === 0x73) return buf.subarray(2).toString('utf8');             // s:
  }
  return buf;
}

export function encodeMessage(args: unknown[]): Buffer {
  if (args.length > MAX_ARGS) throw new Error(`AMP messages carry at most ${MAX_ARGS} arguments`);
  const parts = args.map(packArg);
  const out = Buffer.alloc(1 + parts.reduce((n, p) => n + 4 + p.length, 0));
  let off = 0;
  out[off++] = (VERSION << 4) | parts.length;
  for (const p of parts) {
    out.writeUInt32BE(p.length, off);
    off += 4;
    p.copy(out, off);
    off += p.length;
  }
  return out;
}

/** Incremental decoder: feed stream chunks, get complete messages. */
export function createMessageParser(onMessage: (args: unknown[]) => void, maxMessageBytes = 64 * 1024 * 1024): (chunk: Buffer) => void {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk: Buffer): void => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 1) return;
      const argc = pending[0]! & 0x0f;
      let off = 1;
      const raw: Buffer[] = [];
      for (let i = 0; i < argc; i++) {
        if (pending.length < off + 4) return;
        const len = pending.readUInt32BE(off);
        if (len > maxMessageBytes) throw new Error(`AMP argument of ${len} bytes exceeds the limit`);
        if (pending.length < off + 4 + len) return;
        raw.push(pending.subarray(off + 4, off + 4 + len));
        off += 4 + len;
      }
      pending = pending.subarray(off);
      let args: unknown[];
      try {
        args = raw.map(unpackArg);
      } catch {
        continue; // malformed JSON argument: drop the message
      }
      onMessage(args);
    }
  };
}
