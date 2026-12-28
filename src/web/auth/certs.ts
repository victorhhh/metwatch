// ---------------------------------------------------------------------------
// TLS certificate for remote access.
//
// With no certificate configured, MetWatch creates a self-signed one on first
// use (ECDSA P-256, valid 10 years) in <data dir>/tls, covering this machine's
// hostname and addresses. Browsers show a warning for it once; `mw remote`
// pins it by fingerprint (trust on first use, like SSH). For a certificate
// browsers trust, pass your own (web.tls.cert / web.tls.key) or put a reverse
// proxy with Let's Encrypt in front.
//
// The X.509 encoder is minimal and self-contained so no openssl is needed.
// ---------------------------------------------------------------------------

import os from 'os';
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { isIP } from 'net';
import { join } from 'path';
import { dataDir, writeFileAtomic } from '../../utils/paths.ts';

// ── DER encoding ─────────────────────────────────────────────────────────────

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag: number, ...content: Buffer[]): Buffer => {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...items: Buffer[]): Buffer => tlv(0x30, ...items);
const set = (...items: Buffer[]): Buffer => tlv(0x31, ...items);
const explicit = (n: number, inner: Buffer): Buffer => tlv(0xa0 | n, inner);

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0]! + parts[1]!];
  for (const part of parts.slice(2)) {
    const stack = [part & 0x7f];
    for (let v = part >> 7; v > 0; v >>= 7) stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

/** Positive DER integer in its shortest form, the only one parsers accept. Exported for tests. */
export function integer(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const value = bytes.subarray(start);
  // A set high bit would read as negative: prepend 0x00.
  return tlv(0x02, value[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function time(d: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const body = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  const year = d.getUTCFullYear();
  // UTCTime through 2049, GeneralizedTime after (RFC 5280).
  return year < 2050
    ? tlv(0x17, Buffer.from(`${String(year % 100).padStart(2, '0')}${body}`))
    : tlv(0x18, Buffer.from(`${year}${body}`));
}

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  // IPv6: expand "::" and write 8 groups of 16 bits.
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t];
  return Buffer.concat(groups.map(g => { const b = Buffer.alloc(2); b.writeUInt16BE(parseInt(g || '0', 16)); return b; }));
}

// ── Certificate ──────────────────────────────────────────────────────────────

export interface GeneratedCert {
  cert: string;
  key:  string;
  fingerprint: string;
}

/** Names and addresses a certificate for this machine should cover. */
export function defaultSubjectNames(): string[] {
  const names = new Set<string>(['localhost', '127.0.0.1', '::1', os.hostname().toLowerCase()]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list ?? []) {
      if (!addr.internal) names.add(addr.address.replace(/%.*$/, ''));
    }
  }
  return [...names];
}

/** Create a self-signed ECDSA P-256 certificate for `names` (DNS names and IPs). */
export function generateSelfSignedCert(names: string[], opts: { days?: number; now?: Date } = {}): GeneratedCert {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const now = opts.now ?? new Date();
  const notBefore = new Date(now.getTime() - 60 * 60_000);
  const notAfter = new Date(now.getTime() + (opts.days ?? 3650) * 86_400_000);

  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(`MetWatch ${os.hostname()}`.slice(0, 64))))));
  const altNames = seq(...names.map(n => (isIP(n) ? tlv(0x87, ipBytes(n)) : tlv(0x82, Buffer.from(n)))));
  const keyId = createHash('sha1').update(spki).digest();

  const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
    seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, value));

  const extensions = seq(
    // Self-signed, so it is its own CA (like `openssl req -x509`); pathLen 0.
    extension('2.5.29.19', true, seq(tlv(0x01, Buffer.from([0xff])), tlv(0x02, Buffer.from([0])))),
    // digitalSignature + keyCertSign
    extension('2.5.29.15', true, tlv(0x03, Buffer.from([0x02, 0x84]))),
    extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),
    extension('2.5.29.14', false, tlv(0x04, keyId)),
    extension('2.5.29.17', false, altNames),
  );

  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ecdsaSha256,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    explicit(3, extensions),
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, ecdsaSha256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));

  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { cert, key, fingerprint: certFingerprint(cert) };
}

/** SHA-256 fingerprint as colon-separated hex, the format browsers show. */
export function certFingerprint(pem: string): string {
  return new X509Certificate(pem).fingerprint256;
}

export interface TlsMaterial {
  cert: string;
  key: string;
  fingerprint: string;
  /** Where it came from, for messages */
  source: 'generated' | 'self-signed' | 'configured' | 'acme' | 'acme-cached';
  certPath: string;
}

export function selfSignedPaths(): { cert: string; key: string } {
  const dir = join(dataDir(), 'tls');
  return { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') };
}

/**
 * Configured certificate files, or the self-signed one in the data dir
 * (created on first use). Throws with a clear message when files are unusable.
 */
export function loadTls(configured: { cert: string; key: string } | null, opts: { regenerate?: boolean } = {}): TlsMaterial {
  if (configured) {
    let cert: string;
    let key: string;
    try {
      cert = readFileSync(configured.cert, 'utf-8');
      key = readFileSync(configured.key, 'utf-8');
    } catch (err) {
      throw new Error(`Could not read the TLS certificate or key: ${err instanceof Error ? err.message : String(err)}`);
    }
    const x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error('The TLS key does not match the certificate.');
    return { cert, key, fingerprint: x509.fingerprint256, source: 'configured', certPath: configured.cert };
  }

  const paths = selfSignedPaths();
  if (!opts.regenerate && existsSync(paths.cert) && existsSync(paths.key)) {
    const cert = readFileSync(paths.cert, 'utf-8');
    const key = readFileSync(paths.key, 'utf-8');
    const x509 = new X509Certificate(cert);
    if (new Date(x509.validTo).getTime() > Date.now() + 7 * 86_400_000) {
      return { cert, key, fingerprint: x509.fingerprint256, source: 'self-signed', certPath: paths.cert };
    }
  }
  const generated = generateSelfSignedCert(defaultSubjectNames());
  writeFileAtomic(paths.key, generated.key, 0o600);
  writeFileAtomic(paths.cert, generated.cert, 0o644);
  return { ...generated, source: 'generated', certPath: paths.cert };
}
