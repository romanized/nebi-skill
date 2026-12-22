// The Claude accounts on this Mac, by the rules of claude-home/nebi/account-registry.mjs,
// which a mod cannot import. The list is ~/.agents/nebi/accounts.json: register.tsx reads
// it and hands the parsed file here; without a readable one, the four built-in accounts
// stand in. An account is known by its config folder: the default ~/.claude, or the last
// part of its configDir (~/.claude-max2 is ".claude-max2"). Pure. nebi-browser,
// nebi-beacon, nebi-constellation, nebi-red-button and nebi-session-guard each carry this
// file; tests/route-parity.test.mjs keeps the copies byte-identical.

/** One account: the launcher that starts it and its config folder (null for the default ~/.claude). */
export type Account = { launcher: string; configDir: string | null }
export type Accounts = Readonly<Record<string, Account>>

/** Where the registry sits under HOME. */
export const REGISTRY = '.agents/nebi/accounts.json'

/** account-registry.mjs BUILTIN_ACCOUNTS: used when the registry is missing or unreadable. */
export const BUILTIN_ACCOUNTS: Accounts = {
  a: { launcher: 'claude-nebi', configDir: null },
  b: { launcher: 'claude-omer', configDir: '~/.claude-max2' },
  c: { launcher: 'claude-team', configDir: '~/.claude-team' },
  d: { launcher: 'claude-team2', configDir: '~/.claude-team2' },
}

const ACCOUNT_ID = /^[a-z][a-z0-9-]{0,15}$/
const LAUNCHER_NAME = /^claude-[a-z0-9][a-z0-9-]{0,31}$/

/** A string shaped like an account id ("a", "team3"): safe to draw and to use as a key. */
export const isAccountId = (value: unknown): value is string => typeof value === 'string' && ACCOUNT_ID.test(value)

/**
 * account-registry.mjs readAccounts, on the parsed file: its entries with a valid id and launcher, else the built-in four.
 * A configDir naming ~/.claude (or ~ itself) under `home` is the default account's, so it reads as null.
 */
export function accountsFrom(registry: Record<string, unknown> | null, home = ''): Accounts {
  const listed = registry?.accounts
  if (listed === null || typeof listed !== 'object' || Array.isArray(listed)) return BUILTIN_ACCOUNTS
  const valid: Record<string, Account> = {}
  for (const [id, entry] of Object.entries(listed as Record<string, unknown>)) {
    if (!isAccountId(id) || entry === null || typeof entry !== 'object') continue
    const { launcher, configDir } = entry as Record<string, unknown>
    if (typeof launcher !== 'string' || !LAUNCHER_NAME.test(launcher)) continue
    valid[id] = { launcher, configDir: typeof configDir === 'string' && configDir && !namesDefault(configDir, home) ? configDir : null }
  }

  return Object.keys(valid).length > 0 ? valid : BUILTIN_ACCOUNTS
}

/** accountsFrom on the file's text (null when it could not be read). */
export function accountsFromText(text: string | null, home = ''): Accounts {
  try {
    const value: unknown = text === null ? null : JSON.parse(text)

    return accountsFrom(value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null, home)
  } catch {
    return BUILTIN_ACCOUNTS
  }
}

/** Whether `id` is one of the accounts. */
export const isAccount = (id: unknown, accounts: Accounts): id is string => typeof id === 'string' && Object.hasOwn(accounts, id)

/** node's path.resolve(base, p) for POSIX: `.`, `..`, repeated and trailing slashes resolved. */
export function resolvePath(p: string, base = '/'): string {
  const parts: string[] = []
  for (const part of (p.startsWith('/') ? p : `${base}/${p}`).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }

  return `/${parts.join('/')}`
}

/** account-registry.mjs resolveDir: a config folder as an absolute path, a leading ~ expanded against `home`. */
export const resolveDir = (dir: string, home: string, cwd = '/') =>
  resolvePath((dir === '~' || dir.startsWith('~/')) && home ? `${home}/${dir.slice(1)}` : dir, cwd)

/** account-registry.mjs isDefaultDir: the default ~/.claude, written any way ("~/.claude/", the absolute path). False without a home. */
export const isDefaultDir = (dir: string, home: string, cwd = '/') => home !== '' && resolveDir(dir, home, cwd) === resolvePath(`${home}/.claude`)

/** account-registry.mjs namesDefault: a registry configDir for the default account, ~/.claude or ~ itself. */
const namesDefault = (configDir: string, home: string) => isDefaultDir(configDir, home) || (home !== '' && resolveDir(configDir, home) === resolvePath(home))

/** The last part of a path, trailing slashes dropped. */
export const lastPart = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? ''

/** The default account: the one without a configDir. */
export const mainAccount = (accounts: Accounts): string | null => Object.keys(accounts).find(id => accounts[id]?.configDir === null) ?? null

/** The account whose config folder has this name (".claude-max2" is b), else null. The default ~/.claude goes by path, not by name. */
export function accountInFolder(folder: string, accounts: Accounts): string | null {
  const found = Object.entries(accounts).find(([, account]) => account.configDir !== null && lastPart(account.configDir) === folder)

  return found?.[0] ?? null
}

/** The words `claude-profile <word>` takes for an account: each id and its launcher's name after "claude-" ("nebi", "team2"). */
export const accountWords = (accounts: Accounts) =>
  new Set(Object.entries(accounts).flatMap(([id, account]) => [id, account.launcher.slice('claude-'.length)]))
