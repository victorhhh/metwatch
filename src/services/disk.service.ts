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
// call returns null rates. Neither works on Windows, where IO comes from the
// raw PhysicalDisk(_Total) performance counters via the shared PowerShell
// session (~30ms; the very first CIM query can take ~2s, so it runs in the
// background and the panel shows "measuring IO…" until two samples exist).
// ---------------------------------------------------------------------------

import si from 'systeminformation';
import type { DiskMetrics, DiskMount, DiskIO } from '../types/metrics.types.ts';
import { getSharedPowerShell } from './powershell.ts';

const FS_SIZE_TTL_MS = 30_000;
const IS_WINDOWS     = process.platform === 'win32';

// ── Windows: raw perf counters ───────────────────────────────────────────────

const WIN_DISK_SCRIPT =
  "Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter \"Name='_Total'\" | ForEach-Object { " +
  "\"$($_.DiskReadBytesPersec)`t$($_.DiskWriteBytesPersec)`t$($_.DiskReadsPersec)`t$($_.DiskWritesPersec)`t$($_.Timestamp_Sys100NS)\" }";

export interface WinDiskSample {
  readBytes:  number;
  writeBytes: number;
  reads:      number;
  writes:     number;
  /** 100ns ticks */
  timestamp:  number;
}

export function parseWindowsDiskOutput(raw: string): WinDiskSample | null {
  const f = raw.trim().split('\t').map(Number);
  if (f.length < 5 || f.some(n => !Number.isFinite(n))) return null;
  return { readBytes: f[0]!, writeBytes: f[1]!, reads: f[2]!, writes: f[3]!, timestamp: f[4]! };
}

/** Rates between two raw counter samples; null if they can't be compared. Exported for tests. */
export function diskIoFromSamples(prev: WinDiskSample | null, curr: WinDiskSample | null): DiskIO | null {
  if (!prev || !curr) return null;
  const dtSec = (curr.timestamp - prev.timestamp) / 1e7;
  if (!(dtSec > 0)) return null;
  const rate = (a: number, b: number): number => (b >= a ? (b - a) / dtSec : 0);
  return {
    readBytesPerSec:  Math.round(rate(prev.readBytes, curr.readBytes)),
    writeBytesPerSec: Math.round(rate(prev.writeBytes, curr.writeBytes)),
    readIOPS:         Math.round(rate(prev.reads, curr.reads)),
    writeIOPS:        Math.round(rate(prev.writes, curr.writes)),
  };
}

let _winPrev: WinDiskSample | null = null;
let _winIo: DiskIO | null = null;
let _winInFlight = false;

/** Kick off a background sample; the latest computed rates are returned immediately. */
function sampleWindowsDiskIo(): DiskIO | null {
  if (!_winInFlight) {
    _winInFlight = true;
    void (async () => {
      try {
        const curr = parseWindowsDiskOutput(await getSharedPowerShell().run(WIN_DISK_SCRIPT, 10_000));
        _winIo = diskIoFromSamples(_winPrev, curr) ?? _winIo;
        if (curr) _winPrev = curr;
      } catch {
        // keep previous rates
      } finally {
        _winInFlight = false;
      }
    })();
  }
  return _winIo;
}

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

// Read-only images and virtual mounts that are always full or irrelevant:
// snap packages (squashfs, always 100%), ISO images, container layers,
// in-memory filesystems and WSL internals.
const IGNORED_FS_TYPES = new Set(['squashfs', 'fuse.snapfuse', 'iso9660', 'udf', 'overlay', 'tmpfs', 'devtmpfs', 'ramfs']);
const IGNORED_MOUNT_PREFIXES = ['/snap/', '/usr/lib/wsl/', '/mnt/wslg', '/var/lib/docker/', '/run/', '/dev/', '/sys/', '/proc/'];

/** Whether a mount is a real disk worth showing. Exported for tests. */
export function isRelevantMount(fs: { type?: string | null; mount?: string | null; size?: number | null }): boolean {
  if (!(fs.size && fs.size > 0)) return false;
  if (IGNORED_FS_TYPES.has((fs.type ?? '').toLowerCase())) return false;
  const mount = fs.mount ?? '';
  return !IGNORED_MOUNT_PREFIXES.some(prefix => mount.startsWith(prefix));
}

export async function fetchDiskMetrics(): Promise<DiskMetrics> {
  const now = Date.now();

  const [fsSizes, fsStats, disksIo] = await Promise.all([
    getFsSizes(),
    IS_WINDOWS ? Promise.resolve(null) : si.fsStats().catch(() => null),
    IS_WINDOWS ? Promise.resolve(null) : si.disksIO().catch(() => null),
  ]);

  const diskIo = IS_WINDOWS ? sampleWindowsDiskIo() : buildDiskIo(fsStats, disksIo);

  const mounts: DiskMount[] = fsSizes
    .filter(isRelevantMount)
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
    ioSupported: true,
    timestamp: now,
  };
}
