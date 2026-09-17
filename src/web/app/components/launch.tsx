// ---------------------------------------------------------------------------
// Launch — start processes from the dashboard:
//   - configured ones (metwatch.config.json or `mw save`) that aren't running
//   - a new command, only when the dashboard runs with --allow-exec
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ConfiguredProcess } from '../../protocol.ts';
import { fetchConfigured, startConfigured, startProcess, type NewProcess } from '../lib/api.ts';
import { splitArgs } from '../lib/format.ts';
import { useLive } from '../lib/store.ts';
import { Card, useToast } from './ui.tsx';
import { IconPlay, IconPlus } from './icons.tsx';

export function LaunchCard(): React.ReactElement | null {
  const allowExec = useLive(s => s.host?.allowExec === true);
  const viewer = useLive(s => s.me?.role !== 'admin');
  // Refetch when the process list changes (something started or stopped).
  const names = useLive(s => s.processes.map(p => `${p.name}:${p.status}`));
  const [configured, setConfigured] = useState<ConfiguredProcess[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const toast = useToast();

  const load = useCallback(() => {
    fetchConfigured().then(setConfigured).catch(() => setConfigured([]));
  }, []);
  useEffect(() => { if (!viewer) load(); }, [load, viewer, names.join('|')]);

  const startable = (configured ?? []).filter(p => p.status === null || p.status === 'stopped' || p.status === 'crashed');
  if (viewer || configured === null || (startable.length === 0 && !allowExec)) return null;

  const start = async (name: string): Promise<void> => {
    setBusy(name);
    const res = await startConfigured(name);
    setBusy(null);
    toast(res.ok, res.message);
    load();
  };

  return (
    <Card
      title="Start a process"
      sub={startable.length > 0 ? 'Defined in metwatch.config.json or saved with mw save' : undefined}
      right={allowExec ? <button type="button" className="btn sm" onClick={() => setCreating(true)}><IconPlus size={13} />New process</button> : undefined}
      flush
    >
      {startable.length === 0 ? (
        <p className="muted" style={{ margin: 0, padding: '10px 18px 16px', fontSize: 13 }}>Every configured process is running.</p>
      ) : (
        <ul className="launch-list">
          {startable.map(p => (
            <li key={p.name}>
              <div className="launch-name">
                <strong>{p.name}</strong>
                <code className="mono muted">{[p.command, ...p.args].join(' ')}</code>
              </div>
              <span className="muted launch-state">{p.status === null ? 'Not started' : p.status === 'crashed' ? 'Crashed' : 'Stopped'}</span>
              <button type="button" className="btn sm" disabled={busy !== null} onClick={() => void start(p.name)}>
                <IconPlay size={12} />{busy === p.name ? 'Starting…' : 'Start'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {creating && <NewProcessDialog onClose={() => setCreating(false)} onStarted={load} />}
    </Card>
  );
}

function NewProcessDialog({ onClose, onStarted }: { onClose: () => void; onStarted: () => void }): React.ReactElement {
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [env, setEnv] = useState('');
  const [autoRestart, setAutoRestart] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const toast = useToast();

  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const parts = splitArgs(command);
    if (!name.trim() || parts.length === 0) return setError('Name and command are required.');
    const envVars: Record<string, string> = {};
    for (const line of env.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
      const eq = line.indexOf('=');
      if (eq <= 0) return setError(`Environment lines must look like KEY=value (got "${line}").`);
      envVars[line.slice(0, eq).trim()] = line.slice(eq + 1);
    }
    const def: NewProcess = {
      name: name.trim(), command: parts[0]!, args: parts.slice(1), autoRestart,
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(Object.keys(envVars).length > 0 ? { env: envVars } : {}),
    };
    setBusy(true);
    const res = await startProcess(def);
    setBusy(false);
    if (!res.ok) return setError(res.message);
    toast(true, res.message);
    onStarted();
    onClose();
  };

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="new-proc-title" onSubmit={(e) => void submit(e)}>
        <h3 id="new-proc-title">New process</h3>
        <p>Runs in the MetWatch daemon as your user, with auto-restart and logs.</p>
        <label className="field">
          <span>Name</span>
          <input ref={first} className="text" value={name} onChange={e => setName(e.target.value)} placeholder="api" maxLength={64} required />
        </label>
        <label className="field">
          <span>Command</span>
          <input className="text mono" value={command} onChange={e => setCommand(e.target.value)} placeholder="node server.js --port 3000" required />
          <small>Arguments are separated by spaces; use quotes for spaces inside one.</small>
        </label>
        <label className="field">
          <span>Working directory <em>(optional)</em></span>
          <input className="text mono" value={cwd} onChange={e => setCwd(e.target.value)} placeholder="Directory of the daemon" />
        </label>
        <label className="field">
          <span>Environment <em>(optional, one KEY=value per line)</em></span>
          <textarea className="text mono" rows={3} value={env} onChange={e => setEnv(e.target.value)} placeholder="PORT=3000" />
        </label>
        <label className="check">
          <input type="checkbox" checked={autoRestart} onChange={e => setAutoRestart(e.target.checked)} />
          Restart automatically when it crashes
        </label>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Starting…' : 'Start process'}</button>
        </div>
      </form>
    </div>
  );
}
