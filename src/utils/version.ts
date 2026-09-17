// ---------------------------------------------------------------------------
// Package version: baked in when compiling a binary (MW_BUILD_VERSION),
// otherwise read from package.json next to the sources.
// ---------------------------------------------------------------------------

import { readFileSync } from 'fs';
import { resolve } from 'path';

let _version: string | null = null;

/** Replaced at compile time by scripts/build-binary.ts. */
declare const MW_BUILD_VERSION: string | undefined;

export function getVersion(): string {
  if (_version !== null) return _version;
  if (typeof MW_BUILD_VERSION === 'string' && MW_BUILD_VERSION !== '') {
    _version = MW_BUILD_VERSION;
    return _version;
  }
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../../package.json'), 'utf-8')) as { version?: string };
    _version = pkg.version ?? '0.0.0';
  } catch {
    _version = '0.0.0';
  }
  return _version;
}
