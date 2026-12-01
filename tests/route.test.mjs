import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { currentAccount, resolveRoute } from '../claude-home/nebi/route.mjs';

// Run as if outside any Claude session: a session's own CLAUDE_CONFIG_DIR (for example
// ~/.claude-team) would otherwise leak into the tests that read process.env.
delete process.env.CLAUDE_CONFIG_DIR;

const root = fileURLToPath(new URL('../', import.meta.url));
const routeScript = path.join(root, 'claude-home/nebi/route.mjs');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-route-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const MAIN = { label: 'Main Chrome', chromeProfile: 'Default', deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', codexBrowserId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
const RAPID = { label: 'RapidSneakers Chrome', chromeProfile: 'Profile 3', deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', codexBrowserId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
const PROJECT_B = { version: 1, ...RAPID, claudeAccount: 'b' };

let count = 0;
// A fresh home (with the repo's real browsers.json unless told otherwise) and an empty folder for repos.
function world({ browsers = true } = {}) {
  const dir = path.join(temp, `w${count++}`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'nebi'), { recursive: true });
  if (browsers) fs.copyFileSync(path.join(root, 'claude-home/nebi/browsers.json'), path.join(home, '.claude/nebi/browsers.json'));
  return { home, dir };
}

function repo(parent, name, { browser, gitFile = false } = {}) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  if (gitFile) fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
  else fs.mkdirSync(path.join(dir, '.git'));
  if (browser !== undefined) {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude/browser.json'), typeof browser === 'string' ? browser : JSON.stringify(browser));
  }
  return dir;
}

test('the shipped browsers.json holds both known devices', () => {
  const file = JSON.parse(fs.readFileSync(path.join(root, 'claude-home/nebi/browsers.json'), 'utf8'));
  assert.equal(file.version, 1);
  assert.deepEqual(file.accounts, { a: MAIN, b: RAPID });
});

test('currentAccount reads CLAUDE_CONFIG_DIR', () => {
  const home = '/Users/someone';
  assert.equal(currentAccount({}, home), 'a', 'unset');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '' }, home), 'a', 'empty counts as unset');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Users/someone/.claude' }, home), 'a');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Users/someone/.claude/' }, home), 'a', 'trailing slash');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '~/.claude' }, home), 'a', 'unexpanded tilde');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Users/someone/.claude-max2' }, home), 'b');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '~/.claude-max2' }, home), 'b');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Volumes/x/.claude-max2/' }, home), 'b', 'any path containing .claude-max2');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Users/someone/.claude-work' }, home), null, 'other dir');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Users/other/.claude' }, home), null, "another home's .claude");
  assert.equal(currentAccount(undefined, home), 'a', 'no env object');
});

test('the project file wins over the account default', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'cnlsneakers', { browser: PROJECT_B });
  const route = resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-max2') }, home });
  assert.deepEqual(route, { ...RAPID, claudeAccount: 'b', account: 'b', source: 'project', mismatch: false });
});

test('no project file gives the current account default', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'nebi-skill');
  assert.deepEqual(resolveRoute({ cwd, env: {}, home }),
    { ...MAIN, claudeAccount: 'a', account: 'a', source: 'account', mismatch: false });
  assert.deepEqual(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') }, home }),
    { ...MAIN, claudeAccount: 'a', account: 'a', source: 'account', mismatch: false });
  assert.deepEqual(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-max2') }, home }),
    { ...RAPID, claudeAccount: 'b', account: 'b', source: 'account', mismatch: false });
});

test('an unknown config dir with no project file has no route', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'plain');
  assert.equal(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: '/tmp/some-other-claude' }, home }), null);
});

test('a project file naming the other account is a mismatch', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'cnlsneakers', { browser: PROJECT_B });
  const onA = resolveRoute({ cwd, env: {}, home });
  assert.equal(onA.source, 'project');
  assert.equal(onA.account, 'a');
  assert.equal(onA.claudeAccount, 'b');
  assert.equal(onA.mismatch, true);
  assert.equal(onA.deviceId, RAPID.deviceId, 'the project browser still wins on a mismatch');
  const onOther = resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: '/tmp/some-other-claude' }, home });
  assert.equal(onOther.account, null);
  assert.equal(onOther.mismatch, true, 'an unknown account is not account b');
});

test('a project file without claudeAccount never mismatches', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'loose', { browser: { version: 1, ...RAPID } });
  const route = resolveRoute({ cwd, env: {}, home });
  assert.equal(route.claudeAccount, null);
  assert.equal(route.mismatch, false);
  assert.equal(route.source, 'project');
});

test('no project file and no browsers.json means no route', () => {
  const { home, dir } = world({ browsers: false });
  const cwd = repo(dir, 'bare');
  assert.equal(resolveRoute({ cwd, env: {}, home }), null);
  assert.equal(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-max2') }, home }), null);
});

test('broken JSON counts as no file and never throws', () => {
  const { home, dir } = world();
  for (const bad of ['{ "label": "Main', '', '[]', 'null', '"text"', '{}', '{"label": 7}']) {
    const cwd = repo(dir, `bad${count++}`, { browser: bad });
    assert.deepEqual(resolveRoute({ cwd, env: {}, home }),
      { ...MAIN, claudeAccount: 'a', account: 'a', source: 'account', mismatch: false }, `project file ${JSON.stringify(bad)}`);
  }
  fs.writeFileSync(path.join(home, '.claude/nebi/browsers.json'), '{ "accounts": ');
  assert.equal(resolveRoute({ cwd: repo(dir, 'bad-defaults'), env: {}, home }), null);
  fs.writeFileSync(path.join(home, '.claude/nebi/browsers.json'), JSON.stringify({ version: 1, accounts: { a: 'Main' } }));
  assert.equal(resolveRoute({ cwd: repo(dir, 'odd-defaults'), env: {}, home }), null);
});

test('a nested cwd finds the browser.json at its git root', () => {
  const { home, dir } = world();
  const top = repo(dir, 'cnlsneakers', { browser: PROJECT_B });
  const deep = path.join(top, 'growth', 'b-tiktok', 'raw');
  fs.mkdirSync(deep, { recursive: true });
  const route = resolveRoute({ cwd: deep, env: { CLAUDE_CONFIG_DIR: '~/.claude-max2' }, home });
  assert.equal(route.source, 'project');
  assert.equal(route.chromeProfile, 'Profile 3');
  assert.equal(route.mismatch, false);
  const missing = resolveRoute({ cwd: path.join(top, 'not', 'made', 'yet'), env: {}, home });
  assert.equal(missing.source, 'project', 'a cwd that does not exist yet still walks up');
});

test('the nearest .git is the root: a nested repo or worktree does not borrow the outer file', () => {
  const { home, dir } = world();
  const outer = repo(dir, 'outer', { browser: PROJECT_B });
  const inner = repo(outer, 'vendor/inner');
  assert.equal(resolveRoute({ cwd: path.join(inner, 'src'), env: {}, home }).source, 'account');
  const worktree = repo(outer, 'wt', { gitFile: true, browser: PROJECT_B });
  assert.equal(resolveRoute({ cwd: worktree, env: {}, home }).source, 'project', 'a .git file marks a root too');
});

test('a cwd outside any repo, or no cwd, uses the account default', () => {
  const { home, dir } = world();
  const loose = path.join(dir, 'loose-folder');
  fs.mkdirSync(loose);
  for (const cwd of [loose, undefined, '', 42]) {
    assert.equal(resolveRoute({ cwd, env: {}, home })?.source, 'account', `cwd ${String(cwd)}`);
  }
  assert.doesNotThrow(() => resolveRoute());
});

test('the CLI prints the route for a folder', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'cnlsneakers', { browser: PROJECT_B });
  const result = spawnSync(process.execPath, [routeScript, path.join(cwd, 'growth')], {
    encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude-max2') },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ...RAPID, claudeAccount: 'b', account: 'b', source: 'project', mismatch: false });
});

test('importing the module prints nothing', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(routeScript).href)})`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

// --- appended: previously uncovered branches ---

test('a cwd that is a file still routes through its parent repo', () => {
  const { home, dir } = world();
  const top = repo(dir, 'file-cwd', { browser: PROJECT_B });
  const aFile = path.join(top, 'README.md');
  fs.writeFileSync(aFile, '# hi\n');
  const route = resolveRoute({ cwd: aFile, env: {}, home });
  assert.equal(route.source, 'project', 'path.resolve(file) has no .git, so the walk starts at its parent');
  assert.equal(route.deviceId, RAPID.deviceId);
  const looseFile = path.join(dir, 'loose.md');
  fs.writeFileSync(looseFile, 'x\n');
  assert.equal(resolveRoute({ cwd: looseFile, env: {}, home }).source, 'account');
});

test('a symlinked .git marks a root; a dangling one does not', { skip: process.platform === 'win32' }, () => {
  const { home, dir } = world();
  const target = path.join(dir, 'real-git-dir');
  fs.mkdirSync(target);
  const linked = repo(dir, 'linked');
  fs.rmSync(path.join(linked, '.git'), { recursive: true, force: true });
  fs.symlinkSync(target, path.join(linked, '.git'), 'dir');
  fs.mkdirSync(path.join(linked, '.claude'));
  fs.writeFileSync(path.join(linked, '.claude/browser.json'), JSON.stringify(PROJECT_B));
  assert.equal(resolveRoute({ cwd: linked, env: {}, home }).source, 'project', 'existsSync follows the symlink');
  fs.rmSync(path.join(linked, '.git'));
  fs.symlinkSync(path.join(dir, 'missing-target'), path.join(linked, '.git'), 'dir');
  assert.equal(resolveRoute({ cwd: linked, env: {}, home }).source, 'account', 'a broken symlink is not a root');
});

test('a browser.json or browsers.json that is a directory counts as no file', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'dir-file');
  fs.mkdirSync(path.join(cwd, '.claude', 'browser.json'), { recursive: true });
  assert.deepEqual(resolveRoute({ cwd, env: {}, home }),
    { ...MAIN, claudeAccount: 'a', account: 'a', source: 'account', mismatch: false }, 'EISDIR is caught like bad JSON');
  fs.rmSync(path.join(home, '.claude/nebi/browsers.json'));
  fs.mkdirSync(path.join(home, '.claude/nebi/browsers.json'));
  assert.equal(resolveRoute({ cwd: repo(dir, 'dir-defaults'), env: {}, home }), null);
});

test('extra fields in the project file do not leak into the route', () => {
  const { home, dir } = world();
  const browser = { version: 1, label: 'Work Chrome', chromeProfile: 'Profile 9', deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', secret: 'leak', nested: { a: 1 }, claudeAccount: 'a' };
  const cwd = repo(dir, 'extra-fields', { browser });
  assert.deepEqual(resolveRoute({ cwd, env: {}, home }),
    { label: 'Work Chrome', chromeProfile: 'Profile 9', deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', claudeAccount: 'a', account: 'a', source: 'project', mismatch: false });
});

test('a project entry whose browser fields are all empty names no browser', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'empty-fields', { browser: { version: 1, label: '', chromeProfile: '', deviceId: '', codexBrowserId: '', claudeAccount: 'b' } });
  assert.deepEqual(resolveRoute({ cwd, env: {}, home }),
    { ...MAIN, claudeAccount: 'a', account: 'a', source: 'account', mismatch: false },
    'falls through to the account default; the project claudeAccount is never consulted');
});

test('browsers.json without the current account key means no route', () => {
  const { home, dir } = world({ browsers: false });
  const file = path.join(home, '.claude/nebi/browsers.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: { c: MAIN, b: RAPID } }));
  const cwd = repo(dir, 'missing-key');
  assert.equal(resolveRoute({ cwd, env: {}, home }), null, 'account a is absent from accounts');
  assert.deepEqual(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-max2') }, home }),
    { ...RAPID, claudeAccount: 'b', account: 'b', source: 'account', mismatch: false }, 'account b is present');
  fs.writeFileSync(file, JSON.stringify({ version: 1 }));
  assert.equal(resolveRoute({ cwd, env: {}, home }), null, 'no accounts key at all');
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: [MAIN] }));
  assert.equal(resolveRoute({ cwd, env: {}, home }), null, 'accounts as an array has no account key');
});

test('a non-string or null env is handled: the guard swallows the throw, null env means account a', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'weird-env');
  assert.equal(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: 42 }, home }), null, 'currentAccount throws on .includes of a number; resolveRoute catches');
  assert.deepEqual(resolveRoute({ cwd, env: null, home }),
    { ...MAIN, claudeAccount: 'a', account: 'a', source: 'account', mismatch: false }, 'env: null falls back to account a via optional chaining');
});

test('the home argument drives tilde expansion and the browsers.json lookup, with no filesystem check on the config dir', () => {
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '~/.claude' }, '/Users/someone'), 'a');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '~/.claude' }, '/Users/elsewhere'), 'a', 'tilde always expands to <home>/.claude, whatever home is');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '/Users/someone/.claude' }, '/Users/elsewhere'), null, 'an absolute path is compared against the home argument, not the real home');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: '~' }, '/Users/someone'), null, 'bare tilde is the home itself, not .claude');
  const gone = path.join(temp, 'never-created-home');
  assert.equal(currentAccount({ CLAUDE_CONFIG_DIR: path.join(gone, '.claude') }, gone), 'a', 'matching is by resolved path only');
  const { dir } = world({ browsers: false });
  const cwd = repo(dir, 'gone-home');
  assert.equal(resolveRoute({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(gone, '.claude') }, home: gone }), null,
    'a config dir that does not exist on disk still yields account a, but there is no browsers.json under it');
});

test('the CLI with no argument routes its own process.cwd()', () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'cli-cwd', { browser: PROJECT_B });
  const result = spawnSync(process.execPath, [routeScript], {
    encoding: 'utf8', cwd,
    env: { ...process.env, HOME: home },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ...RAPID, claudeAccount: 'b', account: 'a', source: 'project', mismatch: true });
});

test('the CLI prints null and exits 0 when there is no route', () => {
  const { home, dir } = world({ browsers: false });
  const loose = path.join(dir, 'loose');
  fs.mkdirSync(loose);
  const result = spawnSync(process.execPath, [routeScript, loose], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '/tmp/some-other-claude' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'null\n');
});

test('the CLI still prints when node is launched on a symlink to route.mjs', { skip: process.platform === 'win32' }, () => {
  const { home, dir } = world();
  const cwd = repo(dir, 'cli-symlink', { browser: PROJECT_B });
  const link = path.join(dir, 'route-link.mjs');
  fs.symlinkSync(routeScript, link, 'file');
  const result = spawnSync(process.execPath, [link, cwd], {
    encoding: 'utf8', env: { ...process.env, HOME: home },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ...RAPID, claudeAccount: 'b', account: 'a', source: 'project', mismatch: true });
});
