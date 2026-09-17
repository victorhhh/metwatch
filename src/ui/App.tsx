// ---------------------------------------------------------------------------
// App — top-level Ink component
//
// Owns:
//   - Layout: every panel gets an explicit size from computeLayout()
//   - Panel visibility (shared with managers so hidden panels aren't polled)
//   - Focus (processes ⇄ logs) and input modes (normal / filter / confirm kill / help)
//   - Footer: context key hints, or a transient message / confirmation prompt
//
// Input routing: every widget's useInput receives every key, so widgets only
// act while their `active` prop is true. App handles global keys in 'normal'
// mode and captures all keys while a modal mode is open.
// ---------------------------------------------------------------------------

import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { Box, useInput, useApp, useStdout } from 'ink';
import { bus } from '../core/event-bus.ts';
import type { ResolvedConfig } from '../types/config.types.ts';
import type { ProcessInfo } from '../types/process.types.ts';
import type { LauncherHandle } from '../core/launcher.ts';
import type { LogManagerHandle } from '../core/log-manager.ts';
import { computeLayout } from './layout.ts';
import type { InkColor } from './theme.ts';
import { Header, Footer, HelpOverlay, type HostInfo, type Hint } from './components/chrome.tsx';
import { CpuPanel }          from './widgets/cpu.widget.tsx';
import { MemoryPanel }       from './widgets/memory.widget.tsx';
import { DiskPanel }         from './widgets/disk.widget.tsx';
import { NetworkPanel }      from './widgets/network.widget.tsx';
import { RuntimePanel }      from './widgets/runtime.widget.tsx';
import { ProcessTablePanel, type FlashTone } from './widgets/process-table.widget.tsx';
import { LogsPanel }         from './widgets/logs.widget.tsx';

export type PanelVisibility = Record<'cpu' | 'memory' | 'disk' | 'network' | 'runtime' | 'processes' | 'logs', boolean>;

interface AppProps {
  config:          ResolvedConfig;
  launcher:        LauncherHandle | null;
  logManager:      LogManagerHandle | null;
  host:            HostInfo;
  onQuit:          () => void;
  /** Shared visibility state — mutated here, read by managers to skip hidden panels */
  panelVisibility: PanelVisibility;
}

type Focus = 'processes' | 'logs';
type Mode =
  | { kind: 'normal' }
  | { kind: 'filter' }
  | { kind: 'confirmKill'; proc: ProcessInfo }
  | { kind: 'help' };

const NULL_LOG_MANAGER: LogManagerHandle = {
  getLines:    () => [],
  getAllLines: () => [],
  clearLines:  () => undefined,
  destroy:     () => undefined,
};

const TONE_COLOR: Record<FlashTone, InkColor> = { info: 'cyan', success: 'green', error: 'red' };

export function App({ config, launcher, logManager, host, onQuit, panelVisibility }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [size, setSize] = useState(() => ({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }));
  const [visible, setVisible] = useState<PanelVisibility>(() => ({ ...panelVisibility }));
  const [focus, setFocus] = useState<Focus>('processes');
  const [mode, setMode] = useState<Mode>({ kind: 'normal' });
  const [filter, setFilter] = useState('');
  const [flash, setFlash] = useState<{ text: string; color: InkColor } | null>(null);

  useEffect(() => {
    const onResize = (): void => setSize({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on('resize', onResize);
    return () => { stdout.off('resize', onResize); };
  }, [stdout]);

  // Stable identities so memoized panels don't re-render / re-subscribe on every App render
  const managedDefs = useMemo(() => launcher?.getAll() ?? [], [launcher]);
  const managedNames = useMemo(() => new Set(managedDefs.map(p => p.name)), [managedDefs]);
  const sources = useMemo(() => managedDefs.map(p => p.name), [managedDefs]);
  const hasInspect = useMemo(() => managedDefs.some(p => p.inspect), [managedDefs]);
  const findManaged = useCallback(
    (pid: number) => launcher?.getAll().find(p => p.pid === pid && p.status !== 'stopped'),
    [launcher],
  );

  const showFlash = useCallback((text: string, tone: FlashTone): void => {
    setFlash({ text, color: TONE_COLOR[tone] });
  }, []);

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 3000);
    return () => clearTimeout(t);
  }, [flash]);

  useEffect(() => bus.on('process:kill:result', ({ pid, success, error }) => {
    showFlash(success ? `Process ${pid} terminated.` : `Kill failed for ${pid}: ${error ?? 'unknown error'}`, success ? 'success' : 'error');
  }), [showFlash]);

  const onKillRequest = useCallback((proc: ProcessInfo) => setMode({ kind: 'confirmKill', proc }), []);

  const toggle = useCallback((key: keyof PanelVisibility): void => {
    setVisible(v => {
      const next = { ...v, [key]: !v[key] };
      // Mutate shared state so managers skip polling for hidden panels
      panelVisibility[key] = next[key];
      return next;
    });
  }, [panelVisibility]);

  const quit = useCallback((): void => {
    onQuit();
    exit();
  }, [onQuit, exit]);

  const hasLogs = sources.length > 0;
  const show = {
    disk:      visible.disk,
    network:   visible.network,
    runtime:   visible.runtime && hasInspect,
    processes: visible.processes,
    logs:      visible.logs && hasLogs,
  };
  const effectiveFocus: Focus = !show.logs ? 'processes' : !show.processes ? 'logs' : focus;

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return quit();

    switch (mode.kind) {
      case 'help':
        if (input === '?' || input === 'q' || key.escape || key.return) setMode({ kind: 'normal' });
        return;

      case 'confirmKill':
        if (input.toLowerCase() === 'y') {
          bus.emit('process:kill:requested', { pid: mode.proc.pid });
          showFlash(`Sending SIGTERM to ${mode.proc.name} (${mode.proc.pid})…`, 'info');
        }
        setMode({ kind: 'normal' });
        return;

      case 'filter':
        if (key.escape) { setFilter(''); setMode({ kind: 'normal' }); return; }
        if (key.return) { setMode({ kind: 'normal' }); return; }
        if (key.backspace || key.delete) { setFilter(f => f.slice(0, -1)); return; }
        if (input && !key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow) {
          setFilter(f => (f + input).slice(0, 40));
        }
        return;

      case 'normal':
        if (input === 'q') return quit();
        if (input === '?') return setMode({ kind: 'help' });
        if (key.tab && show.logs && show.processes) return setFocus(f => (f === 'processes' ? 'logs' : 'processes'));
        if (input === 'l' && show.logs) return setFocus('logs');
        if (key.escape) {
          if (filter !== '' && effectiveFocus === 'processes') return setFilter('');
          return setFocus('processes');
        }
        if (input === '/' && show.processes) {
          setFocus('processes');
          return setMode({ kind: 'filter' });
        }
        if (input === 'd') return toggle('disk');
        if (input === 'n') return toggle('network');
        if (input === 'R') {
          if (!hasInspect) return showFlash('Runtime panel needs managed processes started with --inspect', 'info');
          return toggle('runtime');
        }
        if (input === 'p') return toggle('processes');
        return;
    }
  });

  const layout = computeLayout({ cols: size.cols, rows: size.rows, show });
  const normal = mode.kind === 'normal';

  // ── Footer content ────────────────────────────────────────────────────────
  let message: { text: string; color: InkColor } | null = flash;
  let hints: Hint[];
  if (mode.kind === 'confirmKill') {
    message = { text: `Kill ${mode.proc.name} (PID ${mode.proc.pid})?  y = yes, any other key = cancel`, color: 'red' };
    hints = [];
  } else if (mode.kind === 'filter') {
    message = null;
    hints = [{ key: `/${filter}▏`, label: 'type to filter' }, { key: 'Enter', label: 'keep' }, { key: 'Esc', label: 'clear' }];
  } else if (mode.kind === 'help') {
    hints = [{ key: 'Esc', label: 'close help' }];
  } else if (effectiveFocus === 'logs') {
    hints = [
      { key: '↑↓', label: 'scroll' }, { key: 'G', label: 'follow' }, { key: '←→', label: 'source' },
      { key: 'Tab', label: 'processes' }, { key: '?', label: 'help' }, { key: 'q', label: 'quit' },
    ];
  } else {
    hints = [
      { key: '↑↓', label: 'select' }, { key: '/', label: 'filter' }, { key: 'c m o', label: 'sort' },
      { key: 'a f', label: 'all/watched' }, { key: 'K', label: 'kill' },
      ...(managedNames.size > 0 ? [{ key: 'r s', label: 'restart/stop' }] : []),
      ...(show.logs ? [{ key: 'Tab', label: 'logs' }] : []),
      { key: '?', label: 'help' }, { key: 'q', label: 'quit' },
    ];
  }

  return (
    <Box flexDirection="column" width={layout.cols} height={size.rows}>
      <Header host={host} width={layout.cols} managedCount={managedNames.size} />

      <Box flexDirection="row" height={layout.top.height} flexShrink={0}>
        <CpuPanel width={layout.top.cpu} height={layout.top.height} />
        <MemoryPanel width={layout.top.memory} height={layout.top.height} />
        {show.disk && <DiskPanel width={layout.top.disk} height={layout.top.height} />}
      </Box>

      {layout.middle.height > 0 && (
        <Box flexDirection="row" height={layout.middle.height} flexShrink={0}>
          {layout.middle.network > 0 && <NetworkPanel width={layout.middle.network} height={layout.middle.height} />}
          {layout.middle.runtime > 0 && <RuntimePanel width={layout.middle.runtime} height={layout.middle.height} />}
        </Box>
      )}

      {layout.processes > 0 && (
        <ProcessTablePanel
          config={config}
          width={layout.cols}
          height={layout.processes}
          focused={effectiveFocus === 'processes'}
          active={normal && effectiveFocus === 'processes'}
          filter={filter}
          findManaged={findManaged}
          hasManaged={managedNames.size > 0}
          onKillRequest={onKillRequest}
          onFlash={showFlash}
        />
      )}

      {layout.logs > 0 && (
        <LogsPanel
          logManager={logManager ?? NULL_LOG_MANAGER}
          sources={sources}
          width={layout.cols}
          height={layout.logs}
          focused={effectiveFocus === 'logs'}
          active={normal && effectiveFocus === 'logs'}
        />
      )}

      <Footer width={layout.cols} hints={hints} message={message} />

      {mode.kind === 'help' && <HelpOverlay width={layout.cols} height={size.rows} />}
    </Box>
  );
}
