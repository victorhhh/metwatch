// ---------------------------------------------------------------------------
// Disk Service
//
// Wraps systeminformation filesystem APIs to produce normalized DiskMetrics.
//
//   si.fsSize()   → per-mount space usage. Capacity changes slowly and the
//                   call is expensive on Windows, so it is cached for
//                   FS_SIZE_TTL_MS.
//   si.fsStats()  → filesystem read/write BYTES per second (rx_sec / wx_sec)
//   si.disksIO()  → read/write OPERATIONS per second (rIO_sec / wIO_sec)
//
// Both IO calls compute rates against their previous invocation, so the first
// call returns null rates. Neither is supported on Windows — IO is reported as
// unavailable there instead of as a fake 0 B/s.
// ---------------------------------------------------------------------------

import si from 'systeminformation';
import type { DiskMetrics, DiskMount, DiskIO } from '../types/metrics.types.ts';

const FS_SIZE_TTL_MS = 30_000;
const IO_SUPPORTED   = process.platform !== 'win32';

let _fsSizeCache: si.Systeminformation.FsSizeData[] = [];
let _fsSizeTs    = 0;

async function getFsSizes(): Promise<si.Systeminformation.FsSizeData[]> {
  const now = Date.now();
  if (now - _fsSizeTs < FS_SIZE_TTL_MS) return _fsSizeCache;
  _fsSizeCache = await si.fsSize();
  _fsSizeTs    = now;
  return _fsSizeCache;
}

function nonNegative(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Build a DiskIO from raw fsStats / disksIO results.
 * Returns null when no byte rates are available (unsupported platform or
 * first sample). Exported for tests.
 */
export function buildDiskIo(
  fsStats: { rx_sec: number | null; wx_sec: number | null } | null,
  disksIo: { rIO_sec: number | null; wIO_sec: number | null } | null,
): DiskIO | null {
  const readBPS  = nonNegative(fsStats?.rx_sec);
  const writeBPS = nonNegative(fsStats?.wx_sec);
  if (readBPS === null || writeBPS === null) return null;

  return {
    readBytesPerSec:  Math.round(readBPS),
    writeBytesPerSec: Math.round(writeBPS),
    readIOPS:         Math.round(nonNegative(disksIo?.rIO_sec) ?? 0),
    writeIOPS:        Math.round(nonNegative(disksIo?.wIO_sec) ?? 0),
  };
}

export async function fetchDiskMetrics(): Promise<DiskMetrics> {
  const now = Date.now();

  const [fsSizes, fsStats, disksIo] = await Promise.all([
    getFsSizes(),
    IO_SUPPORTED ? si.fsStats().catch(() => null) : Promise.resolve(null),
    IO_SUPPORTED ? si.disksIO().catch(() => null) : Promise.resolve(null),
  ]);

  const diskIo = buildDiskIo(fsStats, disksIo);

  // Filter out pseudo-filesystems (tmpfs, devfs, etc.) that have 0 total size.
  const mounts: DiskMount[] = fsSizes
    .filter(fs => fs.size > 0)
    .map(fs => ({
      fs:      fs.fs     ?? 'unknown',
      mount:   fs.mount  ?? '/',
      type:    fs.type   ?? 'unknown',
      total:   fs.size   ?? 0,
      used:    fs.used   ?? 0,
      free:    (fs.size ?? 0) - (fs.used ?? 0),
      percent: fs.use    ?? 0,
    }));

  return {
    mounts,
    io: diskIo,
    ioSupported: IO_SUPPORTED,
    timestamp: now,
  };
}
