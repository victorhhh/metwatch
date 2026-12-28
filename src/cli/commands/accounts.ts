// ---------------------------------------------------------------------------
// CLI commands: user and token — accounts for remote access to the dashboard.
//
//   mw user add <name> [--role admin|viewer]     prompts for the password
//   mw user list | remove <name> | passwd <name> | role <name> <admin|viewer>
//   mw user 2fa <name> [--disable]               two-factor sign-in (TOTP)
//   mw token create --user <name> [--name <label>] [--role viewer]
//   mw token list | revoke <id|name>
//
// They edit <data dir>/accounts.json directly, so they work whether or not
// the daemon runs; a running daemon picks changes up on the next request.
// ---------------------------------------------------------------------------

import { HELP_TOKEN, HELP_USER } from '../help.ts';
import { EXIT_USAGE, fail, parseCommandArgs, printJson } from '../output.ts';
import { promptNewPassword } from '../prompt.ts';
import { accountsPath, createAccountStore, type Role } from '../../web/auth/accounts.ts';

const asRole = (v: unknown, json: boolean, help: string): Role => {
  if (v === undefined) return 'admin';
  if (v === 'admin' || v === 'viewer') return v;
  return fail('--role must be admin or viewer', { json, code: EXIT_USAGE, help });
};

const when = (ms: number): string => new Date(ms).toLocaleString();

export async function runUser(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    role:    { type: 'string' },
    disable: { type: 'boolean' },
    json:    { type: 'boolean' },
  }, HELP_USER);
  if (values.help) return void console.log(HELP_USER);
  const json = values.json === true;
  const [action, name, extra] = positionals;
  const store = createAccountStore();
  const need = (v: string | undefined, what: string): string => v ?? fail(`missing ${what}`, { json, code: EXIT_USAGE, help: HELP_USER });

  try {
    switch (action) {
      case 'add': {
        const user = need(name, 'user name');
        const role = values.role === undefined ? (store.hasUsers() ? 'viewer' : 'admin') : asRole(values.role, json, HELP_USER);
        const password = await promptNewPassword();
        const created = store.addUser(user, password, role);
        if (json) return printJson({ user: created.name, role: created.role, file: accountsPath() });
        console.log(`[MetWatch] User "${created.name}" created (${created.role}).`);
        if (!values.role && role === 'admin') console.log('[MetWatch] The first user is an admin. Add read-only users with --role viewer.');
        return;
      }
      case 'list':
      case undefined: {
        const users = store.users();
        if (json) return printJson(users.map(u => ({ name: u.name, role: u.role, createdAt: u.createdAt, twoFactor: u.totp !== undefined })));
        if (users.length === 0) return void console.log('[MetWatch] No users. Create one with `mw user add <name> --role admin`.');
        console.log('NAME                  ROLE    2FA  CREATED');
        for (const u of users) console.log(`${u.name.padEnd(22)}${u.role.padEnd(8)}${(u.totp ? 'on' : 'off').padEnd(5)}${when(u.createdAt)}`);
        return;
      }
      case 'remove': {
        const user = need(name, 'user name');
        if (!store.removeUser(user)) fail(`no user named "${user}"`, { json });
        if (json) return printJson({ removed: user });
        console.log(`[MetWatch] User "${user}" and their tokens were removed. Their sessions end on the next request.`);
        return;
      }
      case 'passwd': {
        const user = need(name, 'user name');
        if (!store.users().some(u => u.name === user.toLowerCase())) fail(`no user named "${user}"`, { json });
        store.setPassword(user, await promptNewPassword());
        if (json) return printJson({ user, passwordChanged: true });
        console.log(`[MetWatch] Password changed for "${user}".`);
        return;
      }
      case '2fa': {
        const user = need(name, 'user name');
        if (!store.users().some(u => u.name === user.toLowerCase())) fail(`no user named "${user}"`, { json });
        if (values.disable) {
          const had = store.disableTotp(user);
          if (json) return printJson({ user, twoFactor: false, changed: had });
          console.log(had
            ? `[MetWatch] Two-factor sign-in is off for "${user}".`
            : `[MetWatch] "${user}" did not have two-factor sign-in.`);
          return;
        }
        const { secret, uri } = store.enableTotp(user);
        if (json) return printJson({ user, twoFactor: true, secret, uri });
        console.log(`[MetWatch] Two-factor sign-in is on for "${user}". Add it to your authenticator app now:`);
        console.log('');
        console.log(`  ${uri}`);
        console.log('');
        console.log(`  Secret (if you type it by hand): ${secret}`);
        console.log('');
        console.log('[MetWatch] This secret is shown only once. Sign-ins now ask for the 6-digit code.');
        console.log('[MetWatch] Lost the phone? Run `mw user 2fa ' + user + ' --disable` on this machine.');
        return;
      }
      case 'role': {
        const user = need(name, 'user name');
        const role = asRole(need(extra, 'role (admin or viewer)'), json, HELP_USER);
        store.setRole(user, role);
        if (json) return printJson({ user, role });
        console.log(`[MetWatch] "${user}" is now ${role === 'admin' ? 'an admin' : 'a viewer'}.`);
        return;
      }
      default:
        fail(`unknown user action "${action}" (expected add, list, remove, passwd, role or 2fa)`, { json, code: EXIT_USAGE, help: HELP_USER });
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
}

export async function runToken(argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, {
    user: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string' },
    json: { type: 'boolean' },
  }, HELP_TOKEN);
  if (values.help) return void console.log(HELP_TOKEN);
  const json = values.json === true;
  const [action, target] = positionals;
  const store = createAccountStore();

  try {
    switch (action) {
      case 'create': {
        if (!values.user) fail('--user is required', { json, code: EXIT_USAGE, help: HELP_TOKEN });
        const role = values.role === undefined ? undefined : asRole(values.role, json, HELP_TOKEN);
        const { token, record } = store.createToken(values.user, values.name ?? 'cli', role);
        if (json) return printJson({ token, id: record.id, name: record.name, user: record.user, role: record.role });
        console.log(`[MetWatch] Token "${record.name}" for ${record.user} (${record.role}), id ${record.id}:`);
        console.log(token);
        console.log('[MetWatch] It is shown only once. Revoke it with `mw token revoke ' + record.id + '`.');
        return;
      }
      case 'list':
      case undefined: {
        const tokens = store.tokens();
        if (json) return printJson(tokens.map(({ hash: _hash, ...t }) => t));
        if (tokens.length === 0) return void console.log('[MetWatch] No tokens.');
        console.log('ID            NAME                      USER              ROLE    CREATED');
        for (const t of tokens) console.log(`${t.id.padEnd(14)}${t.name.slice(0, 24).padEnd(26)}${t.user.padEnd(18)}${t.role.padEnd(8)}${when(t.createdAt)}`);
        return;
      }
      case 'revoke': {
        if (!target) fail('missing token id or name', { json, code: EXIT_USAGE, help: HELP_TOKEN });
        const removed = store.revokeToken(target);
        if (removed === 0) fail(`no token with id or name "${target}"`, { json });
        if (json) return printJson({ revoked: removed });
        console.log(`[MetWatch] Revoked ${removed} token(s).`);
        return;
      }
      default:
        fail(`unknown token action "${action}" (expected create, list or revoke)`, { json, code: EXIT_USAGE, help: HELP_TOKEN });
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), { json });
  }
}
