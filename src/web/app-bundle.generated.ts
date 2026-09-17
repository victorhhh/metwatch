// ---------------------------------------------------------------------------
// Placeholder for the web app bundled at build time.
//
// `bun run build:binary` (scripts/build-binary.ts) replaces this file with the
// built dashboard so a compiled binary carries it, then restores this stub.
// When it is null, the server builds the app in memory at startup from
// src/web/app (what `bun run` does).
// ---------------------------------------------------------------------------

export interface EmbeddedApp {
  html: string;
  /** Published path → base64 contents and media type. */
  assets: Record<string, { type: string; base64: string }>;
}

export const EMBEDDED_APP: EmbeddedApp | null = null;
