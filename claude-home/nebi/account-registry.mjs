// The Claude accounts on this Mac, for every Node script in the pack. The list lives in
// ~/.agents/nebi/accounts.json (private: `claude-accounts add` writes it, and its emails and
// org ids stay out of this public repo); without a readable one, the four accounts below
// stand in, so a fresh machine keeps working. An account is known by its config folder:
// the default ~/.claude, or the last part of its configDir (~/.claude-max2 is ".claude-max2").
// The mods cannot import this file: hooks/accounts.ts in each mod follows the same rules.
// Node built-ins only, never throws.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The accounts this Mac had when the registry was introduced; used when it is missing or unreadable. */
export const BUILTIN_ACCOUNTS = Object.freeze({
  a: Object.freeze({ launcher: 'claude-nebi', label: 'Nebi', configDir: null }),
  b: Object.freeze({ launcher: 'claude-omer', label: 'Omer', configDir: '~/.claude-max2' }),
  c: Object.freeze({ launcher: 'claude-team', label: 'Team', configDir: '~/.claude-team' }),
  d: Object.freeze({ launcher: 'claude-team2', label: 'Team 2', configDir: '~/.claude-team2' }),
});

// An account id ("a", "team3") and the launcher that starts it ("claude-team3").
export const ACCOUNT_ID = /^[a-z][a-z0-9-]{0,15}$/;
export const LAUNCHER_NAME = /^claude-[a-z0-9][a-z0-9-]{0,31}$/;

export const registryPath = (home = os.homedir()) => path.join(home, '.agents', 'nebi', 'accounts.json');

/**
 * { id: { launcher, label, configDir } } from the registry: only those fields, only entries with
 * a valid id and launcher. The built-in four when the file is missing, broken or names none.
 */
export function readAccounts(home = os.homedir()) {
  try {
    const accounts = JSON.parse(fs.readFileSync(registryPath(home), 'utf8'))?.accounts;
    if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return BUILTIN_ACCOUNTS;
    const valid = Object.entries(accounts).flatMap(([id, entry]) => {
      if (!ACCOUNT_ID.test(id) || !entry || typeof entry !== 'object' || !LAUNCHER_NAME.test(entry.launcher ?? '')) return [];
      const configDir = typeof entry.configDir === 'string' && entry.configDir ? entry.configDir : null;
      const label = typeof entry.label === 'string' && entry.label ? entry.label : id;
      return [[id, { launcher: entry.launcher, label, configDir }]];
    });
    return valid.length ? Object.fromEntries(valid) : BUILTIN_ACCOUNTS;
  } catch {
    return BUILTIN_ACCOUNTS;
  }
}

/** The config folder an account runs from: ".claude" for the default, else its configDir's last part. */
export const folderOf = (entry) => (entry.configDir ? path.basename(entry.configDir.replace(/\/+$/, '')) : '.claude');

/** { ".claude": "a", ".claude-max2": "b", … } */
export const accountsByFolder = (accounts) => Object.fromEntries(Object.entries(accounts).map(([id, entry]) => [folderOf(entry), id]));

/** { a: "claude-nebi", … } */
export const launchersById = (accounts) => Object.fromEntries(Object.entries(accounts).map(([id, entry]) => [id, entry.launcher]));

/**
 * The account a CLAUDE_CONFIG_DIR value runs on: unset or ~/.claude is the default account (the
 * one without a configDir); any other folder is matched by name, so "/x/.claude-max2/" is b;
 * else null.
 */
export function accountForConfigDir(dir, { home = os.homedir(), accounts = readAccounts(home) } = {}) {
  const main = Object.keys(accounts).find((id) => !accounts[id].configDir) ?? null;
  if (!dir) return main;
  const expanded = dir === '~' || dir.startsWith('~/') ? path.join(home, dir.slice(1)) : dir;
  const resolved = path.resolve(expanded);
  if (resolved === path.resolve(home, '.claude')) return main;
  const folder = path.basename(resolved);
  return Object.keys(accounts).find((id) => accounts[id].configDir && folderOf(accounts[id]) === folder) ?? null;
}
