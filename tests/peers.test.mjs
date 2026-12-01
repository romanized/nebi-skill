import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'nebi-peers-test-'));

const ALIVE_PID = process.pid; // the test runner is alive while the child runs
const DEAD_PID = 999999999; // ESRCH on any platform

// peers.mjs calls homedir() at import time, so run it through the homedir-override
// bootstrap. `-- --json` lands '--json' in the child's process.argv.
function runPeers(home, { json = false, env = {} } = {}) {
  const target = pathToFileURL(path.join(root, 'claude-home', 'nebi', 'peers.mjs')).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
  const args = ['--input-type=module', '--eval', bootstrap];
  if (json) args.push('--', '--json');
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function makeHome(name) {
  const home = path.join(fixtureRoot, name);
  mkdirSync(home, { recursive: true });
  return home;
}

function addSessions(home, folder, records) {
  const dir = path.join(home, folder, 'sessions');
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of records) {
    writeFileSync(path.join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

function touchSocket(name) {
  const socket = path.join(fixtureRoot, 'sockets', name);
  mkdirSync(path.dirname(socket), { recursive: true });
  writeFileSync(socket, '');
  return socket;
}

function liveRecord(overrides = {}) {
  return { pid: ALIVE_PID, messagingSocketPath: touchSocket(`s-${Math.random().toString(36).slice(2)}`), ...overrides };
}

test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

test('an empty home prints the no-sessions message, and --json prints an empty array', () => {
  const bare = makeHome('bare');
  assert.equal(runPeers(bare), 'No live Claude sessions found.\n');
  assert.equal(runPeers(bare, { json: true }), '[]\n', '--json wins even when empty');

  // A .claude folder without a sessions dir is skipped, same message.
  const noSessions = makeHome('no-sessions');
  mkdirSync(path.join(noSessions, '.claude'), { recursive: true });
  assert.equal(runPeers(noSessions), 'No live Claude sessions found.\n');

  // A sessions dir with no live records is also empty.
  const emptySessions = makeHome('empty-sessions');
  addSessions(emptySessions, '.claude', []);
  assert.equal(runPeers(emptySessions), 'No live Claude sessions found.\n');
  assert.equal(runPeers(emptySessions, { json: true }), '[]\n');
});

test('--json lists live sessions across account folders, sorted by account then name', () => {
  const home = makeHome('accounts');
  const s1 = touchSocket('a1');
  const s2 = touchSocket('a2');
  const s3 = touchSocket('b1');
  const s4 = touchSocket('c1');
  const s5 = touchSocket('d1');
  const s6 = touchSocket('custom1');
  addSessions(home, '.claude', [
    ['zeta.json', { pid: ALIVE_PID, messagingSocketPath: s1, name: 'zeta', status: 'running', cwd: '/Users/x/projA' }],
    ['minimal.json', { pid: ALIVE_PID, messagingSocketPath: s2 }], // name/status/cwd default to ''
    ['alpha.json', { pid: ALIVE_PID, messagingSocketPath: touchSocket('a3'), name: 'alpha', status: 'idle', cwd: '/Users/x/projB' }],
  ]);
  addSessions(home, '.claude-max2', [['beta.json', { pid: ALIVE_PID, messagingSocketPath: s3, name: 'beta', status: 'running', cwd: '/Users/x/projC' }]]);
  addSessions(home, '.claude-team', [['gamma.json', { pid: ALIVE_PID, messagingSocketPath: s4, name: 'gamma', status: 'running', cwd: '/Users/x/projD' }]]);
  addSessions(home, '.claude-team2', [['delta.json', { pid: ALIVE_PID, messagingSocketPath: s5, name: 'delta', status: 'idle', cwd: '/Users/x/projE' }]]);
  addSessions(home, '.claude-custom', [['custom.json', { pid: ALIVE_PID, messagingSocketPath: s6, name: 'custom', status: 'running', cwd: '/Users/x/projF' }]]);

  const peers = JSON.parse(runPeers(home, { json: true }));
  const order = peers.map((p) => [p.account, p.name]);
  // Sorted by account then name with localeCompare (not readdir/creation order:
  // zeta.json was created before alpha.json, but alpha sorts first).
  const resorted = [...peers]
    .sort((x, y) => x.account.localeCompare(y.account) || x.name.localeCompare(y.name))
    .map((p) => [p.account, p.name]);
  assert.deepEqual(order, resorted, 'output is sorted by account then name');
  assert.deepEqual(order.filter(([account]) => account === 'a'), [['a', ''], ['a', 'alpha'], ['a', 'zeta']],
    'empty name sorts first within an account');
  assert.deepEqual([...new Set(peers.map((p) => p.account))].sort(), ['.claude-custom', 'a', 'b', 'c', 'd'],
    'account letters come from the map; the unknown folder name is used as-is');
  const minimal = peers.find((p) => p.account === 'a' && p.address === `uds:${s2}`);
  assert.deepEqual(
    { name: minimal.name, status: minimal.status, project: minimal.project, isYou: minimal.isYou },
    { name: '', status: '', project: '', isYou: false },
    'missing name/status/cwd default to empty strings',
  );
  const zeta = peers.find((p) => p.name === 'zeta');
  assert.deepEqual(
    { account: zeta.account, status: zeta.status, project: zeta.project, address: zeta.address },
    { account: 'a', status: 'running', project: 'projA', address: `uds:${s1}` },
    'project is basename(cwd), address is uds:<socket>, account letter from the map',
  );
});

test('unreadable, incomplete, dead or socketless records are skipped', () => {
  const home = makeHome('skips');
  const good = touchSocket('good');
  const dead = touchSocket('dead');
  const noSocketFile = touchSocket('nofile');
  const zeroPid = touchSocket('zeropid');
  addSessions(home, '.claude', [
    ['good.json', { pid: ALIVE_PID, messagingSocketPath: good, name: 'good', cwd: '/x/good' }],
    ['corrupt.json', 'not json{'],
    ['empty-file.json', ''],
    ['array.json', '[1,2,3]'], // parses, but has no pid/socket
    ['no-pid.json', { messagingSocketPath: good, name: 'no-pid' }],
    ['zero-pid.json', { pid: 0, messagingSocketPath: zeroPid, name: 'zero-pid' }],
    ['no-socket-path.json', { pid: ALIVE_PID, name: 'no-socket-path' }],
    ['missing-socket-file.json', { pid: ALIVE_PID, messagingSocketPath: noSocketFile, name: 'ghost' }],
    ['dead-pid.json', { pid: DEAD_PID, messagingSocketPath: dead, name: 'dead' }],
    ['notes.txt', 'not a json file, ignored by the extension filter'],
  ]);
  rmSyncSafe(noSocketFile);

  const peers = JSON.parse(runPeers(home, { json: true }));
  assert.equal(peers.length, 1, `only the live record survives: ${JSON.stringify(peers)}`);
  assert.equal(peers[0].name, 'good');
  assert.equal(peers[0].address, `uds:${good}`);

  const plain = runPeers(home);
  assert.equal(plain.trim().split('\n').length, 1);
});

function rmSyncSafe(file) {
  try { rmSync(file, { force: true }); } catch { /* existsSync check below already covers it */ }
}

test('plain text output pads the columns and marks the caller with (you)', () => {
  const home = makeHome('plain');
  const mine = touchSocket('mine');
  const other = touchSocket('other');
  addSessions(home, '.claude', [
    ['main.json', { pid: ALIVE_PID, messagingSocketPath: mine, name: 'main', status: 'running', cwd: '/Users/x/myproj' }],
    ['side.json', { pid: ALIVE_PID, messagingSocketPath: other, name: 'side', status: 'idle', cwd: '/Users/x/otherproj' }],
  ]);

  const expectedMine = `a  ${'main'.padEnd(24)} ${'running'.padEnd(8)} ${'myproj'.padEnd(20)} uds:${mine}  (you)\n`;
  const expectedOther = `a  ${'side'.padEnd(24)} ${'idle'.padEnd(8)} ${'otherproj'.padEnd(20)} uds:${other}\n`;
  const out = runPeers(home, { env: { CLAUDE_CODE_MESSAGING_SOCKET: mine } });
  assert.equal(out, `${expectedMine}${expectedOther}`, 'lines sort by name: main before side');

  const peers = JSON.parse(runPeers(home, { json: true, env: { CLAUDE_CODE_MESSAGING_SOCKET: mine } }));
  assert.deepEqual(peers.map((p) => p.isYou), [true, false], 'isYou only for the matching socket');

  const none = JSON.parse(runPeers(home, { json: true }));
  assert.deepEqual(none.map((p) => p.isYou), [false, false], 'no env socket, nobody is you');
});

test('symlinked sessions dirs are deduped by realpath', { skip: process.platform === 'win32' }, () => {
  const home = makeHome('dedup');
  const socket = touchSocket('shared');
  const real = addSessions(home, '.claude', [
    ['only.json', { pid: ALIVE_PID, messagingSocketPath: socket, name: 'shared-session', cwd: '/x/shared' }],
  ]);
  mkdirSync(path.join(home, '.claude-max2'), { recursive: true });
  symlinkSync(real, path.join(home, '.claude-max2', 'sessions'), 'dir');

  const peers = JSON.parse(runPeers(home, { json: true }));
  assert.equal(peers.length, 1, `the symlinked folder must not list the same records twice: ${JSON.stringify(peers)}`);
  assert.equal(peers[0].address, `uds:${socket}`);
  const plain = runPeers(home);
  assert.equal(plain.trim().split('\n').length, 1);
});

test('.claude* entries without a sessions dir are skipped without crashing', () => {
  const home = makeHome('no-sessions-dirs');
  mkdirSync(path.join(home, '.claude'), { recursive: true }); // folder, no sessions
  mkdirSync(path.join(home, '.claude-team'), { recursive: true }); // folder, no sessions
  writeFileSync(path.join(home, '.claude-notes'), 'a plain file, not a folder');
  const socket = touchSocket('team');
  addSessions(home, '.claude-team2', [
    ['one.json', { pid: ALIVE_PID, messagingSocketPath: socket, name: 'one', status: 'running', cwd: '/x/one' }],
  ]);
  const peers = JSON.parse(runPeers(home, { json: true }));
  assert.deepEqual(peers.map((p) => [p.account, p.name]), [['d', 'one']]);
  assert.ok(existsSync(path.join(home, '.claude-notes')), 'nothing is written or removed under home');
});
