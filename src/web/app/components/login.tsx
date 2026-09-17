// ---------------------------------------------------------------------------
// Sign-in screen for dashboards with remote access.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef, useState } from 'react';
import { signIn } from '../lib/store.ts';
import { IconPulse } from './icons.tsx';

export function Login(): React.ReactElement {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => { first.current?.focus(); }, []);

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!username.trim() || !password) return;
    setBusy(true);
    setError(null);
    const problem = await signIn(username.trim(), password);
    setBusy(false);
    if (problem) {
      setError(problem);
      setPassword('');
    }
  };

  return (
    <div className="center-screen">
      <form className="card login" onSubmit={(e) => void submit(e)} aria-labelledby="login-title">
        <div className="brand-mark"><IconPulse /></div>
        <h1 id="login-title">Sign in to MetWatch</h1>
        <p className="muted">{location.host}</p>
        <label className="field">
          <span>Username</span>
          <input ref={first} className="text" autoComplete="username" autoCapitalize="none" spellCheck={false}
            value={username} onChange={e => setUsername(e.target.value)} required />
        </label>
        <label className="field">
          <span>Password</span>
          <input className="text" type="password" autoComplete="current-password"
            value={password} onChange={e => setPassword(e.target.value)} required />
        </label>
        {error && <div className="form-error" role="alert">{error}</div>}
        <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <p className="muted hint-small">Accounts are managed on the server with <code className="mono">mw user</code>.</p>
      </form>
    </div>
  );
}
