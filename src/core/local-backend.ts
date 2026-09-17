// ---------------------------------------------------------------------------
// Local backend — answers IPC requests in-process when no MetWatch instance
// runs, so CLI commands and the MCP server can still list, tail, wait on and
// control PM2 apps.
//
// Registered by CLI entry points via enableLocalBackend(); created lazily on
// the first request that finds no instance, and torn down with
// disposeLocalBackend() so short-lived commands can exit.
// ---------------------------------------------------------------------------

import { loadConfig } from './config.ts';
import { createLauncher } from './launcher.ts';
import { createRegistry } from './registry.ts';
import { createRequestHandler } from './request-handler.ts';
import { collectSnapshot } from './snapshot.ts';
import { setLocalFallback, type IpcStream, type LocalHandler } from './ipc-client.ts';
import { createPm2Source, type Pm2SourceHandle } from '../integrations/pm2/source.ts';

let pending: Promise<{ handler: LocalHandler; pm2: Pm2SourceHandle | null }> | null = null;

async function create(): Promise<{ handler: LocalHandler; pm2: Pm2SourceHandle | null }> {
  const { config } = loadConfig();
  const pm2 = config.integrations.pm2 ? createPm2Source({ pollMs: 30_000, retryMs: 60 * 60_000 }) : null;
  await pm2?.start();

  const registry = createRegistry(createLauncher([]), pm2);
  const handle = createRequestHandler({
    registry,
    logManager: null,
    monitor: null,
    info: null,
    snapshot: (top) => collectSnapshot({ top, managed: registry.getAll() }),
  });

  const handler: LocalHandler = (req, onMessage) => {
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    let unsubs: Array<() => void> = [];
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      for (const u of unsubs) u();
      unsubs = [];
      resolveDone();
    };
    void (async () => {
      try {
        await handle(req, {
          send: (msg) => { if (!finished) onMessage(msg); },
          end: finish,
          stream: (u) => { unsubs = u; },
        });
      } catch (err) {
        onMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        finish();
      }
    })();
    const stream: IpcStream = { done, close: finish };
    return stream;
  };
  return { handler, pm2 };
}

export function enableLocalBackend(): void {
  setLocalFallback(async () => {
    pending ??= create();
    return (await pending).handler;
  });
}

export async function disposeLocalBackend(): Promise<void> {
  setLocalFallback(null);
  if (!pending) return;
  const { pm2 } = await pending;
  pm2?.stop();
  pending = null;
}
