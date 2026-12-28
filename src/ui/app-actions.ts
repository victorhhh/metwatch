// ---------------------------------------------------------------------------
// App actions — what r / s / u / D do to a managed app, shared by the process
// table and the details view so both behave and read the same.
// ---------------------------------------------------------------------------

import { bus } from '../core/event-bus.ts';
import { isExternalName, type ManagedProcess } from '../types/managed-process.types.ts';
import type { Hint } from './components/chrome.tsx';

export type FlashTone = 'info' | 'success' | 'error';
export type AppActionKey = 'r' | 's' | 'u';

export function isAppActionKey(input: string): input is AppActionKey {
  return input === 'r' || input === 's' || input === 'u';
}

/** Ask for the action over the bus; returns the message for the footer. */
export function requestAppAction(key: AppActionKey, app: Pick<ManagedProcess, 'name' | 'status' | 'execMode'>): { text: string; tone: FlashTone } {
  const { name, status } = app;
  if (key === 's') {
    if (status === 'stopped') return { text: `${name} is already stopped — press r to start it`, tone: 'info' };
    bus.emit('managed:stop:requested', { id: name });
    return { text: `Stopping ${name}…`, tone: 'info' };
  }
  if (status === 'stopped') {
    bus.emit('managed:restart:requested', { id: name });
    return { text: `Starting ${name}…`, tone: 'info' };
  }
  if (key === 'r') {
    bus.emit('managed:restart:requested', { id: name });
    return { text: `Restarting ${name}…`, tone: 'info' };
  }
  bus.emit('managed:reload:requested', { id: name });
  return { text: `Reloading ${name} (${app.execMode === 'cluster' ? 'zero downtime' : 'restart'})…`, tone: 'info' };
}

/** Why D can't remove this app, or null when it can. */
export function removeRefusal(name: string): string | null {
  return isExternalName(name) ? `${name} is not removed from here: use ${name.startsWith('pm2:') ? '`pm2 delete`' : '`docker rm`'}` : null;
}

/** Key hints that apply to this app right now. */
export function appHints(app: Pick<ManagedProcess, 'name' | 'status' | 'source'>): Hint[] {
  const own = !isExternalName(app.name);
  return [
    { key: 'r', label: app.status === 'stopped' ? 'start' : 'restart' },
    ...(app.status === 'stopped' ? [] : [{ key: 's', label: 'stop' }]),
    ...(app.source === 'pm2' && app.status !== 'stopped' ? [{ key: 'u', label: 'reload' }] : []),
    ...(own ? [{ key: 'D', label: 'remove' }] : []),
  ];
}

/** Said when r / s / u / D is pressed on something MetWatch doesn't run. */
export function notManagedMessage(name: string, pid: number): string {
  return `${name} (${pid}) is a system process — these keys work on apps started with \`mw start\`, PM2 or Docker`;
}
