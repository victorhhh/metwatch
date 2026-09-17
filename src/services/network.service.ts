// ---------------------------------------------------------------------------
// Network Service
//
// Produces NetworkMetrics from cumulative per-interface counters. Rates are
// deltas between successive calls, so the first call reports zero rates.
//
// Platform strategy:
//   Windows      → .NET NetworkInterface statistics through the shared
//                  PowerShell session (~35ms per call; systeminformation's
//                  si.networkStats spawns PowerShell each time, ~500ms).
//   macOS/Linux  → si.networkStats('*') per tick, si.networkInterfaces()
//                  cached for 30 s (IP addresses and link state rarely change).
//
// Counter safety: a missing sample, a counter reset or an interface that
// re-appears must never produce a fake spike (e.g. 0 → 5 GB treated as 5 GB
// transferred in one tick). See computeRate().
// ---------------------------------------------------------------------------

import { readFile } from 'fs/promises';
import si from 'systeminformation';
import type { NetworkMetrics, NetworkInterface } from '../types/metrics.types.ts';
import { getSharedPowerShell } from './powershell.ts';

type TcpCounts = { established: number; listening: number };

// ── TCP socket counts ─────────────────────────────────────────────────────────

const WIN_TCP_SCRIPT =
  "$g = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties(); " +
  "\"$(@($g.GetActiveTcpConnections() | Where-Object { $_.State -eq 'Established' }).Count)`t$($g.GetActiveTcpListeners().Length)\"";

/**
 * Count ESTABLISHED (state 01) and LISTEN (state 0A) sockets in a
 * /proc/net/tcp or /proc/net/tcp6 table. Exported for tests.
 */
export function countProcNetTcp(table: string): TcpCounts {
  let established = 0;
  let listening = 0;
  for (const line of table.split('\n').slice(1)) {
    const state = line.trim().split(/\s+/)[3];
    if (state === '01') established++;
    else if (state === '0A') listening++;
  }
  return { established, listening };
}

async function readTcpCounts(): Promise<TcpCounts | null> {
  try {
    if (process.platform === 'win32') {
      const [e, l] = (await getSharedPowerShell().run(WIN_TCP_SCRIPT, 5_000)).trim().split('\t').map(Number);
      return Number.isFinite(e) && Number.isFinite(l) ? { established: e!, listening: l! } : null;
    }
    if (process.platform === 'linux') {
      const tables = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map(p => readFile(p, 'utf8').catch(() => '')));
      return tables.map(countProcNetTcp).reduce((a, b) => ({
        established: a.established + b.established,
        listening:   a.listening + b.listening,
      }));
    }
  } catch {
    // fall through
  }
  return null; // macOS would need netstat/lsof — too expensive to poll
}

/** Cumulative counters for one interface at one point in time. */
export interface IfaceCounters {
  iface:     string;
  operstate: 'up' | 'down' | 'unknown';
  loopback:  boolean;
  ip4:       string;
  ip6:       string;
  rxBytes:   number | null;
  txBytes:   number | null;
  rxPackets: number | null;
  txPackets: number | null;
  rxErrors:  number;
  txErrors:  number;
  rxDrops:   number;
  txDrops:   number;
}

// ── Rate computation ──────────────────────────────────────────────────────────

/**
 * Per-second rate between two cumulative counter readings. Returns 0 when
 * there is no valid baseline: first sample, missing value, a zero baseline
 * (counter not yet populated) or a counter that went backwards (reset).
 */
export function computeRate(prev: number | null | undefined, curr: number | null, dtSec: number): number {
  if (prev === null || prev === undefined || curr === null) return 0;
  if (prev <= 0 || curr < prev || dtSec <= 0) return 0;
  return (curr - prev) / dtSec;
}

// ── Windows: .NET via PowerShell ──────────────────────────────────────────────

// Must stay on one line (see powershell.ts). Tab-separated fields:
//   name, type, status, rxBytes, txBytes, rxPackets, txPackets,
//   rxErrors, txErrors, rxDrops, txDrops, ipv4, ipv6
const WIN_NET_SCRIPT =
  "[System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object { " +
  "$s = $_.GetIPStatistics(); $p = $_.GetIPProperties(); " +
  "$v4 = ($p.UnicastAddresses | Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1).Address; " +
  "$v6 = ($p.UnicastAddresses | Where-Object { $_.Address.AddressFamily -eq 'InterNetworkV6' } | Select-Object -First 1).Address; " +
  "\"$($_.Name)`t$($_.NetworkInterfaceType)`t$($_.OperationalStatus)`t$($s.BytesReceived)`t$($s.BytesSent)`t" +
  "$($s.UnicastPacketsReceived + $s.NonUnicastPacketsReceived)`t$($s.UnicastPacketsSent + $s.NonUnicastPacketsSent)`t" +
  "$($s.IncomingPacketsWithErrors)`t$($s.OutgoingPacketsWithErrors)`t$($s.IncomingPacketsDiscarded)`t$($s.OutgoingPacketsDiscarded)`t$v4`t$v6\" }";

function num(field: string | undefined): number | null {
  if (field === undefined || field.trim() === '') return null;
  const n = Number(field);
  return Number.isFinite(n) ? n : null;
}

export function parseWindowsNetOutput(raw: string): IfaceCounters[] {
  const out: IfaceCounters[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const f = line.split('\t');
    if (f.length < 13 || !f[0]) continue;
    const status = (f[2] ?? '').toLowerCase();
    out.push({
      iface:     f[0],
      loopback:  f[1] === 'Loopback',
      operstate: status === 'up' ? 'up' : status === 'down' ? 'down' : 'unknown',
      rxBytes:   num(f[3]),
      txBytes:   num(f[4]),
      rxPackets: num(f[5]),
      txPackets: num(f[6]),
      rxErrors:  num(f[7]) ?? 0,
      txErrors:  num(f[8]) ?? 0,
      rxDrops:   num(f[9]) ?? 0,
      txDrops:   num(f[10]) ?? 0,
      ip4:       f[11] ?? '',
      ip6:       f[12] ?? '',
    });
  }
  return out;
}

async function readCountersWindows(): Promise<IfaceCounters[]> {
  return parseWindowsNetOutput(await getSharedPowerShell().run(WIN_NET_SCRIPT, 5_000));
}

// ── macOS / Linux: systeminformation ──────────────────────────────────────────

const IFACE_CACHE_TTL = 30_000;
let _ifaceCache: Map<string, { ip4: string; ip6: string; operstate: string; internal: boolean }> = new Map();
let _ifaceCacheTs = 0;

async function getStaticIfaceMap(): Promise<typeof _ifaceCache> {
  const now = Date.now();
  if (now - _ifaceCacheTs < IFACE_CACHE_TTL) return _ifaceCache;

  const raw = await si.networkInterfaces();
  const arr = Array.isArray(raw) ? raw : [raw];
  _ifaceCache = new Map(arr.map(i => [
    i.iface,
    { ip4: i.ip4 ?? '', ip6: i.ip6 ?? '', operstate: i.operstate ?? '', internal: i.internal ?? false },
  ]));
  _ifaceCacheTs = now;
  return _ifaceCache;
}

function operstate(s: string | undefined): 'up' | 'down' | 'unknown' {
  if (s === 'up')   return 'up';
  if (s === 'down') return 'down';
  return 'unknown';
}

async function readCountersSi(): Promise<IfaceCounters[]> {
  const [stats, staticInfo] = await Promise.all([si.networkStats('*'), getStaticIfaceMap()]);
  const arr = Array.isArray(stats) ? stats : [stats];
  return arr.filter(s => s.iface).map((s): IfaceCounters => {
    const info = staticInfo.get(s.iface);
    return {
      iface:     s.iface,
      loopback:  info?.internal ?? (s.iface === 'lo' || s.iface.startsWith('lo0')),
      operstate: operstate(info?.operstate ?? s.operstate),
      ip4:       info?.ip4 ?? '',
      ip6:       info?.ip6 ?? '',
      rxBytes:   typeof s.rx_bytes === 'number' ? s.rx_bytes : null,
      txBytes:   typeof s.tx_bytes === 'number' ? s.tx_bytes : null,
      rxPackets: null,
      txPackets: null,
      rxErrors:  s.rx_errors  ?? 0,
      txErrors:  s.tx_errors  ?? 0,
      rxDrops:   s.rx_dropped ?? 0,
      txDrops:   s.tx_dropped ?? 0,
    };
  });
}

// ── Public API ────────────────────────────────────────────────────────────────

let _prev: { ts: number; byIface: Map<string, IfaceCounters> } | null = null;

const _collator = new Intl.Collator(undefined, { sensitivity: 'base' });

/** Turn two counter snapshots into NetworkMetrics. Exported for tests. */
export function buildNetworkMetrics(
  prev: { ts: number; byIface: Map<string, IfaceCounters> } | null,
  curr: IfaceCounters[],
  now: number,
): NetworkMetrics {
  const dtSec = prev ? (now - prev.ts) / 1000 : 0;
  const interfaces: NetworkInterface[] = [];
  let totalRx = 0;
  let totalTx = 0;

  for (const c of curr) {
    if (c.loopback) continue;
    const p = prev?.byIface.get(c.iface);
    const rx = computeRate(p?.rxBytes, c.rxBytes, dtSec);
    const tx = computeRate(p?.txBytes, c.txBytes, dtSec);
    totalRx += rx;
    totalTx += tx;
    interfaces.push({
      iface:           c.iface,
      ip4:             c.ip4,
      ip6:             c.ip6,
      operstate:       c.operstate,
      rxBytesPerSec:   Math.round(rx),
      txBytesPerSec:   Math.round(tx),
      rxPacketsPerSec: Math.round(computeRate(p?.rxPackets, c.rxPackets, dtSec)),
      txPacketsPerSec: Math.round(computeRate(p?.txPackets, c.txPackets, dtSec)),
      rxErrors:        c.rxErrors,
      txErrors:        c.txErrors,
      rxDrops:         c.rxDrops,
      txDrops:         c.txDrops,
    });
  }

  // Up interfaces first, then busiest, then by name
  interfaces.sort((a, b) => {
    if (a.operstate !== b.operstate) return a.operstate === 'up' ? -1 : b.operstate === 'up' ? 1 : 0;
    const traffic = (b.rxBytesPerSec + b.txBytesPerSec) - (a.rxBytesPerSec + a.txBytesPerSec);
    if (traffic !== 0) return traffic;
    return _collator.compare(a.iface, b.iface);
  });

  return {
    interfaces,
    totalRxBytesPerSec: Math.round(totalRx),
    totalTxBytesPerSec: Math.round(totalTx),
    tcp: null,
    timestamp: now,
  };
}

export async function fetchNetworkMetrics(): Promise<NetworkMetrics> {
  const [counters, tcp] = await Promise.all([
    process.platform === 'win32' ? readCountersWindows() : readCountersSi(),
    readTcpCounts(),
  ]);
  const now = Date.now();
  const metrics = buildNetworkMetrics(_prev, counters, now);
  _prev = { ts: now, byIface: new Map(counters.map(c => [c.iface, c])) };
  return { ...metrics, tcp };
}
