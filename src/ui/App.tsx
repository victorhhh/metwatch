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
import { ProcessTablePanel } from './widgets/process-table.widget.tsx';
import { appHints, isAppActionKey, notManagedMessage, removeRefusal, requestAppAction, type FlashTone } from './app-actions.ts';
import { LogsPanel }         from './widgets/logs.widget.tsx';
import { ProcessDetailPanel, createUsageHistory, type DetailTarget } from './widgets/process-detail.widget.tsx';
import { getProcesses } from '../core/state-manager.ts';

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
  | { kind: 'confirmRemove'; name: string }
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
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  const [selectedApp, setSelectedApp] = useState<string | null>(null);

  useEffect(() => {
    const onResize = (): void => setSize({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on('resize', onResize);
    return () => { stdout.off('resize', onResize); };
  }, [stdout]);

  // Managed processes can be added at runtime (IPC `start`), so re-read on lifecycle events.
  const [managedVersion, setManagedVersion] = useState(0);
  useEffect(() => {
    const bump = (): void => setManagedVersion(v => v + 1);
    const unsubs = [
      bus.on('managed:started', bump),
      bus.on('managed:stopped', bump),
      bus.on('managed:crashed', bump),
      bus.on('managed:restarted', bump),
      bus.on('managed:removed', ({ id }) => {
        bump();
        setDetail(d => (d?.managed === id ? null : d));
      }),
    ];
    return () => { for (const u of unsubs) u(); };
  }, []);

  // Stable identities so memoized panels don't re-render / re-subscribe on every App render
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const managedDefs = useMemo(() => launcher?.getAll() ?? [], [launcher, managedVersion]);
  const getManaged = useCallback(() => launcher?.getAll() ?? [], [launcher]);
  const usageHistory = useMemo(() => createUsageHistory(getManaged), [getManaged]);
  useEffect(() => bus.on('processes:updated', usageHistory.sample), [usageHistory]);
  const managedNames = useMemo(() => new Set(managedDefs.map(p => p.name)), [managedDefs]);
  const sources = useMemo(() => managedDefs.map(p => p.name), [managedDefs]);
  const findManaged = useCallback(
    (pid: number) => launcher?.getAll().find(p => p.status !== 'stopped' && (p.pid === pid || (p.pids?.includes(pid) ?? false))),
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

  useEffect(() => bus.on('ui:notice', ({ text, tone }) => showFlash(text, tone)), [showFlash]);

  useEffect(() => bus.on('process:kill:result', ({ pid, success, error }) => {
    showFlash(success ? `Process ${pid} terminated.` : `Kill failed for ${pid}: ${error ?? 'unknown error'}`, success ? 'success' : 'error');
  }), [showFlash]);

  const onKillRequest = useCallback((proc: ProcessInfo) => setMode({ kind: 'confirmKill', proc }), []);
  const onRemoveRequest = useCallback((name: string) => setMode({ kind: 'confirmRemove', name }), []);
  const onOpen = useCallback((proc: ProcessInfo, managedName: string | undefined) => {
    setDetail({ pid: proc.pid, name: proc.name, command: proc.command, ...(managedName ? { managed: managedName } : {}) });
  }, []);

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
    runtime:   visible.runtime && managedDefs.length > 0,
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

      case 'confirmRemove':
        if (input.toLowerCase() === 'y') {
          bus.emit('managed:remove:requested', { id: mode.name });
          showFlash(`Removing ${mode.name}…`, 'info');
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
        if (detail) return detailInput(input, key);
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
          if (managedDefs.length === 0) return showFlash('No managed processes yet — start one with `mw start <file>`', 'info');
          return toggle('runtime');
        }
        if (input === 'p') return toggle('processes');
        return;
    }
  });

  function detailInput(input: string, key: { escape: boolean; backspace: boolean; delete: boolean; leftArrow: boolean }): void {
    if (!detail) return;
    if (key.escape || key.backspace || key.delete || key.leftArrow) return setDetail(null);
    const managed = detail.managed ? managedDefs.find(p => p.name === detail.managed) ?? launcher?.getAll().find(p => p.name === detail.managed) : undefined;
    if (input === 'K') {
      const pid = managed ? (managed.pids?.[0] ?? managed.pid) : detail.pid;
      const proc = pid === null || pid === undefined ? undefined : getProcesses().find(p => p.pid === pid);
      if (!proc) return showFlash(`${detail.managed ?? detail.name} is not running`, 'error');
      return onKillRequest(proc);
    }
    if (!isAppActionKey(input) && input !== 'D') return;
    if (!managed) return showFlash(notManagedMessage(detail.name, detail.pid), 'error');
    if (input === 'D') {
      const refusal = removeRefusal(managed.name);
      return refusal ? showFlash(refusal, 'info') : onRemoveRequest(managed.name);
    }
    const { text, tone } = requestAppAction(input, managed);
    showFlash(text, tone);
  }

  const layout = computeLayout({ cols: size.cols, rows: size.rows, show });
  const detailHeight = Math.max(6, size.rows - 2 - layout.top.height);
  const normal = mode.kind === 'normal';

  // ── Footer content ────────────────────────────────────────────────────────
  let message: { text: string; color: InkColor } | null = flash;
  let hints: Hint[];
  const detailApp = detail?.managed ? managedDefs.find(p => p.name === detail.managed) : undefined;
  const cursorApp = selectedApp ? managedDefs.find(p => p.name === selectedApp) : undefined;
  if (mode.kind === 'confirmKill') {
    message = { text: `Kill ${mode.proc.name} (PID ${mode.proc.pid})?  y = yes, any other key = cancel`, color: 'red' };
    hints = [];
  } else if (mode.kind === 'confirmRemove') {
    message = { text: `Stop ${mode.name} and remove it from MetWatch?  y = yes, any other key = cancel`, color: 'red' };
    hints = [];
  } else if (mode.kind === 'filter') {
    message = null;
    hints = [{ key: `/${filter}▏`, label: 'type to filter' }, { key: 'Enter', label: 'keep' }, { key: 'Esc', label: 'clear' }];
  } else if (mode.kind === 'help') {
    hints = [{ key: 'Esc', label: 'close help' }];
  } else if (detail) {
    hints = [
      { key: 'Esc', label: 'back' },
      ...(detailApp ? appHints(detailApp) : []),
      { key: 'K', label: 'kill' }, { key: '?', label: 'help' }, { key: 'q', label: 'quit' },
    ];
  } else if (effectiveFocus === 'logs') {
    hints = [
      { key: '↑↓', label: 'scroll' }, { key: 'G', label: 'follow' }, { key: '←→', label: 'source' },
      { key: 'Tab', label: 'processes' }, { key: '?', label: 'help' }, { key: 'q', label: 'quit' },
    ];
  } else {
    hints = [
      // What the cursor is on comes first: this is how an app is started, stopped or removed.
      ...(cursorApp ? appHints(cursorApp) : []),
      { key: '↑↓', label: 'select' }, { key: '/', label: 'filter' }, { key: 'c m o', label: 'sort' },
      { key: 'Enter', label: 'details' }, { key: 'a f', label: 'all/watched' }, { key: 'K', label: 'kill' },
      ...(show.logs ? [{ key: 'Tab', label: 'logs' }] : []),
      { key: '?', label: 'help' }, { key: 'q', label: 'quit' },
    ];
  }

  return (
    <Box flexDirection="column" width={layout.cols} height={size.rows}>
      <Header host={host} width={layout.cols} managedCount={managedNames.size} externalCount={managedDefs.filter(p => p.source && p.source !== 'metwatch').length} />

      <Box flexDirection="row" height={layout.top.height} flexShrink={0}>
        <CpuPanel width={layout.top.cpu} height={layout.top.height} />
        <MemoryPanel width={layout.top.memory} height={layout.top.height} />
        {show.disk && <DiskPanel width={layout.top.disk} height={layout.top.height} />}
      </Box>

      {detail && (
        <ProcessDetailPanel
          target={detail}
          width={layout.cols}
          height={detailHeight}
          getManaged={getManaged}
          logManager={logManager ?? NULL_LOG_MANAGER}
          history={usageHistory}
        />
      )}

      {/* Hidden rather than unmounted while the detail view is open, so charts keep their history and the table its selection. */}
      <Box flexDirection="column" display={detail ? 'none' : 'flex'} flexShrink={0}>
      {layout.middle.height > 0 && (
        <Box flexDirection="row" height={layout.middle.height} flexShrink={0}>
          {layout.middle.network > 0 && <NetworkPanel width={layout.middle.network} height={layout.middle.height} />}
          {layout.middle.runtime > 0 && <RuntimePanel width={layout.middle.runtime} height={layout.middle.height} getManaged={getManaged} />}
        </Box>
      )}

      {layout.processes > 0 && (
        <ProcessTablePanel
          config={config}
          width={layout.cols}
          height={layout.processes}
          focused={effectiveFocus === 'processes'}
          active={normal && !detail && effectiveFocus === 'processes'}
          filter={filter}
          findManaged={findManaged}
          getManaged={getManaged}
          onKillRequest={onKillRequest}
          onOpen={onOpen}
          onFlash={showFlash}
          onRemoveRequest={onRemoveRequest}
          onSelectApp={setSelectedApp}
        />
      )}

      {layout.logs > 0 && (
        <LogsPanel
          logManager={logManager ?? NULL_LOG_MANAGER}
          sources={sources}
          width={layout.cols}
          height={layout.logs}
          focused={effectiveFocus === 'logs'}
          active={normal && !detail && effectiveFocus === 'logs'}
        />
      )}
      </Box>

      <Footer width={layout.cols} hints={hints} message={message} />

      {mode.kind === 'help' && <HelpOverlay width={layout.cols} height={size.rows} />}
    </Box>
  );
}
