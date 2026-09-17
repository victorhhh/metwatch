// ---------------------------------------------------------------------------
// Package version, read from package.json next to the sources.
// ---------------------------------------------------------------------------

import { readFileSync } from 'fs';
import { resolve } from 'path';

let _version: string | null = null;

export function getVersion(): string {
  if (_version !== null) return _version;
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../../package.json'), 'utf-8')) as { version?: string };
    _version = pkg.version ?? '0.0.0';
  } catch {
    _version = '0.0.0';
  }
  return _version;
}
