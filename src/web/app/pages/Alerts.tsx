// ---------------------------------------------------------------------------
// Alerts — edit alert rules and webhooks, send a test, save to the
// instance's metwatch.config.json (applied immediately, no restart).
// ---------------------------------------------------------------------------

import React, { useEffect, useState } from 'react';
import type { AlertTestResult, AlertWebhook, AlertsConfig } from '../../protocol.ts';
import { fetchAlerts, saveAlerts, testAlerts } from '../lib/api.ts';
import { Card, Empty, useToast } from '../components/ui.tsx';
import { IconAlert, IconCheck, IconPlus, IconSend, IconTrash, IconX } from '../components/icons.tsx';

const FORMATS: Array<{ value: AlertWebhook['format']; label: string }> = [
  { value: 'slack', label: 'Slack' },
  { value: 'discord', label: 'Discord' },
  { value: 'telegram', label: 'Telegram' },
  { value: 'json', label: 'JSON (any service)' },
];

const TELEGRAM_TOKEN = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

/** Hide the secret part of a webhook URL (path and query) in listings. */
function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return url;
  }
}

function NumberField({ label, value, onChange, min = 1, suffix, disabled }: {
  label: string; value: number; onChange: (n: number) => void; min?: number; suffix?: string; disabled?: boolean;
}): React.ReactElement {
  return (
    <label className="field inline">
      <span>{label}</span>
      <span className="with-suffix">
        <input
          className="text num" type="number" min={min} step={1} value={Number.isFinite(value) ? value : ''} disabled={disabled}
          onChange={e => onChange(e.target.value === '' ? Number.NaN : Math.floor(Number(e.target.value)))}
        />
        {suffix && <em>{suffix}</em>}
      </span>
    </label>
  );
}

export function AlertsPage(): React.ReactElement {
  const [loaded, setLoaded] = useState<{ alerts: AlertsConfig; configFile: string } | null>(null);
  const [draft, setDraft] = useState<AlertsConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<AlertTestResult[] | null>(null);
  const [newUrl, setNewUrl] = useState('');
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [newFormat, setNewFormat] = useState<AlertWebhook['format']>('slack');
  const toast = useToast();

  useEffect(() => {
    fetchAlerts()
      .then((res) => { setLoaded(res); setDraft(structuredClone(res.alerts)); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  if (error && !draft) return <Card><Empty icon={<IconAlert size={22} />} title="Alert settings are unavailable"><p>{error}</p></Empty></Card>;
  if (!draft || !loaded) return <div className="card skeleton" style={{ height: 320 }} />;

  const dirty = JSON.stringify(draft) !== JSON.stringify(loaded.alerts);
  const set = (patch: Partial<AlertsConfig>): void => setDraft({ ...draft, ...patch });

  const addWebhook = (): void => {
    if (newFormat === 'telegram') {
      const token = botToken.trim();
      const chat = chatId.trim();
      if (!TELEGRAM_TOKEN.test(token)) return setError('Paste the bot token from @BotFather (it looks like 123456789:ABC-DEF…).');
      if (!TELEGRAM_CHAT.test(chat)) return setError('Chat ID is a number (groups start with -100) or @channelname.');
      setError(null);
      set({ webhooks: [...draft.webhooks, { url: `https://api.telegram.org/bot${token}/sendMessage`, format: 'telegram', chatId: chat }] });
      setBotToken('');
      setChatId('');
      return;
    }
    const url = newUrl.trim();
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
    } catch {
      setError('Enter a full http(s) webhook URL.');
      return;
    }
    setError(null);
    set({ webhooks: [...draft.webhooks, { url, format: newFormat }] });
    setNewUrl('');
  };

  const invalid = (draft.restartLoop && !(draft.restartLoop.restarts >= 1 && draft.restartLoop.withinSec >= 1))
    || (draft.memoryMB !== null && !(draft.memoryMB >= 1))
    || !(draft.cooldownSec >= 0);

  const save = async (): Promise<void> => {
    setSaving(true);
    const res = await saveAlerts(draft);
    setSaving(false);
    toast(res.ok, res.message);
    if (res.ok) setLoaded({ ...loaded, alerts: structuredClone(draft) });
  };

  const test = async (): Promise<void> => {
    setTesting(true);
    setResults(null);
    try {
      setResults(await testAlerts());
    } catch (err) {
      toast(false, err instanceof Error ? err.message : String(err));
    }
    setTesting(false);
  };

  return (
    <div className="grid" style={{ maxWidth: 860 }}>
      <Card title="When to alert" sub="Applies right away and is saved to the config file">
        <div className="form-stack">
          <label className="check">
            <input type="checkbox" checked={draft.crash} onChange={e => set({ crash: e.target.checked })} />
            <span><strong>Crash</strong><small>A process exits with an error.</small></span>
          </label>

          <div className="form-row">
            <label className="check">
              <input
                type="checkbox" checked={draft.restartLoop !== null}
                onChange={e => set({ restartLoop: e.target.checked ? { restarts: 5, withinSec: 300 } : null })}
              />
              <span><strong>Crash loop</strong><small>Keeps crashing in a short time.</small></span>
            </label>
            <NumberField label="Crashes" value={draft.restartLoop?.restarts ?? 5} disabled={!draft.restartLoop}
              onChange={n => set({ restartLoop: { restarts: n, withinSec: draft.restartLoop?.withinSec ?? 300 } })} />
            <NumberField label="Within" suffix="s" value={draft.restartLoop?.withinSec ?? 300} disabled={!draft.restartLoop}
              onChange={n => set({ restartLoop: { restarts: draft.restartLoop?.restarts ?? 5, withinSec: n } })} />
          </div>

          <div className="form-row">
            <label className="check">
              <input type="checkbox" checked={draft.memoryMB !== null} onChange={e => set({ memoryMB: e.target.checked ? 512 : null })} />
              <span><strong>Memory limit</strong><small>A process uses more memory than this.</small></span>
            </label>
            <NumberField label="Limit" suffix="MB" value={draft.memoryMB ?? 512} disabled={draft.memoryMB === null}
              onChange={n => set({ memoryMB: n })} />
          </div>

          <div className="form-row">
            <span className="check-label"><strong>Quiet period</strong><small>Minimum time between two alerts of the same kind for a process.</small></span>
            <NumberField label="Cooldown" suffix="s" min={0} value={draft.cooldownSec} onChange={n => set({ cooldownSec: n })} />
          </div>
        </div>
      </Card>

      <Card
        title="Where to send them"
        sub={draft.webhooks.length === 0 ? 'Alerts are recorded in Events; add a webhook to be notified' : `${draft.webhooks.length} webhook${draft.webhooks.length === 1 ? '' : 's'}`}
        right={
          <button type="button" className="btn sm" disabled={testing || dirty || loaded.alerts.webhooks.length === 0} onClick={() => void test()}
            title={dirty ? 'Save your changes first' : undefined}>
            <IconSend size={13} />{testing ? 'Sending…' : 'Send test alert'}
          </button>
        }
        flush
      >
        {draft.webhooks.length > 0 && (
          <ul className="webhook-list">
            {draft.webhooks.map((w, i) => {
              // Results come back in webhook order (tests only run on saved settings).
              const result = results?.[i];
              return (
                <li key={`${w.url}-${i}`}>
                  <span className="badge">{FORMATS.find(f => f.value === w.format)?.label ?? w.format}</span>
                  {w.format === 'telegram'
                    ? <code className="mono" title="The bot token is hidden because it works like a password">chat {w.chatId}</code>
                    : <code className="mono" title="The rest of the URL is hidden because it works like a password">{maskUrl(w.url)}</code>}
                  {result && (
                    <span className={`pill tone-${result.ok ? 'good' : 'critical'}`}>
                      {result.ok ? <IconCheck size={13} /> : <IconX size={13} />}{result.ok ? 'Delivered' : result.error ?? 'Failed'}
                    </span>
                  )}
                  <button type="button" className="btn sm icon ghost" aria-label={`Remove webhook ${maskUrl(w.url)}`}
                    onClick={() => set({ webhooks: draft.webhooks.filter((_, j) => j !== i) })}>
                    <IconTrash size={14} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="webhook-add">
          <select className="select" value={newFormat} onChange={e => setNewFormat(e.target.value as AlertWebhook['format'])} aria-label="Webhook format">
            {FORMATS.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>
          {newFormat === 'telegram' ? (
            <>
              <input
                className="text mono" type="password" autoComplete="off" value={botToken} onChange={e => setBotToken(e.target.value)}
                placeholder="Bot token (123456789:ABC…)" aria-label="Telegram bot token"
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addWebhook(); } }}
              />
              <input
                className="text mono chat-id" value={chatId} onChange={e => setChatId(e.target.value)}
                placeholder="Chat ID" aria-label="Telegram chat ID"
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addWebhook(); } }}
              />
              <button type="button" className="btn" onClick={addWebhook} disabled={!botToken.trim() || !chatId.trim()}><IconPlus size={14} />Add</button>
            </>
          ) : (
            <>
              <input
                className="text mono" value={newUrl} onChange={e => setNewUrl(e.target.value)}
                placeholder={newFormat === 'discord' ? 'https://discord.com/api/webhooks/…' : newFormat === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://example.com/metwatch'}
                aria-label="Webhook URL" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addWebhook(); } }}
              />
              <button type="button" className="btn" onClick={addWebhook} disabled={!newUrl.trim()}><IconPlus size={14} />Add</button>
            </>
          )}
        </div>
        {newFormat === 'telegram' && (
          <p className="muted hint">
            Create a bot with <strong>@BotFather</strong> and copy its token. Then send your bot a message (or add it to your group) —
            the chat ID appears in <code className="mono">https://api.telegram.org/bot&lt;token&gt;/getUpdates</code> as <code className="mono">chat.id</code>.
          </p>
        )}
        {error && <div className="form-error" role="alert" style={{ margin: '0 18px 16px' }}>{error}</div>}
      </Card>

      <div className="save-bar">
        <span className="muted">Saved to <code className="mono">{loaded.configFile}</code></span>
        <button type="button" className="btn" disabled={!dirty || saving} onClick={() => setDraft(structuredClone(loaded.alerts))}>Discard</button>
        <button type="button" className="btn primary" disabled={!dirty || saving || Boolean(invalid)} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </div>
  );
}
