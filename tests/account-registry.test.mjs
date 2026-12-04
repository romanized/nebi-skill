import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  accountForConfigDir, accountsByFolder, BUILTIN_ACCOUNTS, launchersById, readAccounts, registryPath,
} from '../claude-home/nebi/account-registry.mjs';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-account-registry-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

let n = 0;
// A fresh fake home, with the registry text when one is given.
function home(text) {
  const dir = path.join(temp, `h${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  if (text !== undefined) {
    fs.mkdirSync(path.dirname(registryPath(dir)), { recursive: true });
    fs.writeFileSync(registryPath(dir), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return dir;
}

const WORK = {
  about: 'test registry',
  accounts: {
    a: { launcher: 'claude-nebi', label: 'Nebi', configDir: null, email: 'nebi@example.com', orgId: 'org-a', mcpSkip: [] },
    e: { launcher: 'claude-work', label: 'Work', configDir: '~/.claude-work', mcpSkip: ['tilion'] },
  },
};

test('the registry file wins, with only the public fields of each entry', () => {
  assert.deepEqual(readAccounts(home(WORK)), {
    a: { launcher: 'claude-nebi', label: 'Nebi', configDir: null },
    e: { launcher: 'claude-work', label: 'Work', configDir: '~/.claude-work' },
  });
});

test('a missing registry gives the built-in four accounts', () => {
  assert.equal(readAccounts(home()), BUILTIN_ACCOUNTS);
  assert.deepEqual(Object.keys(BUILTIN_ACCOUNTS), ['a', 'b', 'c', 'd']);
  assert.deepEqual(launchersById(BUILTIN_ACCOUNTS), { a: 'claude-nebi', b: 'claude-omer', c: 'claude-team', d: 'claude-team2' });
});

test('a malformed registry gives the built-in accounts and never throws', () => {
  for (const text of ['{ "accounts": ', '', '[]', 'null', '"text"', '{}', '{"accounts": []}', '{"accounts": "a"}', '{"accounts": {}}']) {
    assert.equal(readAccounts(home(text)), BUILTIN_ACCOUNTS, text);
  }
  const folder = home();
  fs.mkdirSync(registryPath(folder), { recursive: true });
  assert.equal(readAccounts(folder), BUILTIN_ACCOUNTS, 'a directory where the file should be');
});

test('entries without a valid id or launcher are left out; none left means the built-in accounts', () => {
  const mixed = { accounts: { e: { launcher: 'claude-work', configDir: '~/.claude-work' }, B: { launcher: 'claude-b' }, f: { launcher: 'work' }, g: null, __proto__x: {} } };
  assert.deepEqual(readAccounts(home(mixed)), { e: { launcher: 'claude-work', label: 'e', configDir: '~/.claude-work' } });
  assert.equal(readAccounts(home({ accounts: { B: { launcher: 'claude-b' }, f: { launcher: 7 } } })), BUILTIN_ACCOUNTS);
});

test('the four built-in accounts by config folder, the way CLAUDE_CONFIG_DIR names them', () => {
  const at = '/Users/someone';
  const cases = [
    [undefined, 'a'], ['', 'a'], [`${at}/.claude`, 'a'], [`${at}/.claude/`, 'a'], ['~/.claude', 'a'],
    [`${at}/.claude-max2`, 'b'], ['~/.claude-max2', 'b'], ['/Volumes/x/.claude-max2/', 'b'],
    [`${at}/.claude-team`, 'c'], ['~/.claude-team', 'c'],
    [`${at}/.claude-team2`, 'd'], ['~/.claude-team2', 'd'], ['/Volumes/x/.claude-team2/', 'd'],
    [`${at}/.claude-team3`, null], [`${at}/.claude-work`, null], ['/Users/other/.claude', null],
  ];
  for (const [dir, want] of cases) assert.equal(accountForConfigDir(dir, { home: at, accounts: BUILTIN_ACCOUNTS }), want, String(dir));
});

test('a registry account is found by its folder, and one it leaves out is unknown', () => {
  const dir = home(WORK);
  const accounts = readAccounts(dir);
  assert.equal(accountForConfigDir(path.join(dir, '.claude-work'), { home: dir }), 'e');
  assert.equal(accountForConfigDir('~/.claude-work', { home: dir, accounts }), 'e');
  assert.equal(accountForConfigDir(undefined, { home: dir, accounts }), 'a');
  assert.equal(accountForConfigDir(path.join(dir, '.claude-max2'), { home: dir, accounts }), null);
  assert.deepEqual(accountsByFolder(accounts), { '.claude': 'a', '.claude-work': 'e' });
  assert.deepEqual(launchersById(accounts), { a: 'claude-nebi', e: 'claude-work' });
});

test('a configDir that names ~/.claude, written any way, is the default account', () => {
  for (const named of ['~', '~/', '~/.claude', '~/.claude/', '~/.claude/./', 'ABS', 'ABS/', 'HOME']) {
    const dir = home();
    const configDir = named.replace('ABS', path.join(dir, '.claude')).replace('HOME', dir);
    fs.mkdirSync(path.dirname(registryPath(dir)), { recursive: true });
    fs.writeFileSync(registryPath(dir), JSON.stringify({ accounts: { main: { launcher: 'claude-main', configDir }, e: { launcher: 'claude-work', configDir: '~/.claude-work' } } }));
    const accounts = readAccounts(dir);
    assert.equal(accounts.main.configDir, null, configDir);
    assert.deepEqual(accountsByFolder(accounts, dir), { '.claude': 'main', '.claude-work': 'e' }, configDir);
    for (const env of [undefined, '~/.claude', `${dir}/.claude/`]) assert.equal(accountForConfigDir(env, { home: dir }), 'main', `${configDir} ${env}`);
    // Handed in without readAccounts, the raw entry still counts as the default.
    const raw = { main: { launcher: 'claude-main', configDir }, e: { launcher: 'claude-work', configDir: '~/.claude-work' } };
    assert.equal(accountForConfigDir(undefined, { home: dir, accounts: raw }), 'main', configDir);
    assert.equal(accountForConfigDir(`${dir}/.claude-work`, { home: dir, accounts: raw }), 'e', configDir);
  }
});
