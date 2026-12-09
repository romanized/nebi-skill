import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { laneName, markNested, planAction } from '../claude-home/nebi/worktrees.mjs';

const script = fileURLToPath(new URL('../claude-home/nebi/worktrees.mjs', import.meta.url));
// Paths go through path.resolve so the pure cases hold on the Windows CI runner too.
const R = (...p) => path.resolve('/r', ...p);
const root = R();
const base = { repo: 'app', main: R('app'), path: R('app-lane'), lane: 'lane', dirty: 0, unpushed: 0, merged: false, keepers: [], ageDays: 30, open: false, railway: false, recent: false, locked: false, nests: false };
const posixOnly = { skip: process.platform === 'win32' && 'the tidy tool reads lsof and pgrep, macOS only' };
const plan = (over, opts = {}) => planAction({ ...base, ...over }, { root, ...opts });

test('worktrees: merged and clean is removed, dirty or unpushed work is moved under .worktrees/<repo>/', () => {
  assert.equal(plan({ merged: true }).action, 'remove');
  assert.equal(plan({ ageDays: 30 }).action, 'remove');
  assert.deepEqual(plan({ dirty: 2, merged: true }), { action: 'move', reason: '2 uncommitted', target: R('.worktrees', 'app', 'lane') });
  assert.equal(plan({ unpushed: 3 }).action, 'move');
  assert.equal(plan({ ageDays: 2 }).action, 'move');
});

test('worktrees: ignored files that are not caches turn a removal into a move', () => {
  assert.equal(plan({ merged: true, keepers: ['src/img/generated/G01.png'] }).action, 'move');
  assert.equal(plan({ merged: true, keepers: ['.claude/'] }).action, 'move', 'an ignored .claude/ can hold a nested worktree');
});

test('worktrees: open, Railway-linked, recently changed, skipped or outside-root worktrees are kept', () => {
  for (const over of [{ open: true }, { railway: true }, { recent: true }, { locked: true }, { nests: true }, { path: path.resolve('/tmp/scratch/app-lane') }]) {
    assert.equal(plan({ merged: true, ...over }).action, 'keep', JSON.stringify(over));
  }
  assert.equal(plan({ merged: true }, { skip: new Set(['app']) }).action, 'keep');
});

test('worktrees: already under .worktrees/<repo>/ or the harness .claude/worktrees/ counts as in place', () => {
  assert.equal(plan({ dirty: 1, path: R('.worktrees', 'app', 'lane') }).action, 'ok');
  assert.equal(plan({ dirty: 1, path: R('app', '.claude', 'worktrees', 'wf_1') }).action, 'ok');
  assert.equal(plan({ merged: true, path: R('app', '.claude', 'worktrees', 'wf_1') }).action, 'remove', 'harness leftovers go once safe');
});

test('worktrees: a worktree with another inside it is flagged', () => {
  const rows = markNested([{ path: R('app-lane') }, { path: R('app-lane', '.claude', 'worktrees', 'x') }, { path: R('app-lane2') }]);
  assert.deepEqual(rows.map((r) => r.nests), [true, false, false]);
});

test('worktrees: lane names drop the repo prefix', () => {
  assert.equal(laneName('Karpet24', R('Karpet24-wt-webshop')), 'webshop');
  assert.equal(laneName('withdrawal-desk', R('withdrawal-desk-bol')), 'bol');
  assert.equal(laneName('withdrawal-desk', R('wdb-A0')), 'wdb-A0');
});

test('worktrees: tidy --apply removes a merged worktree, moves a dirty one, and keeps both branches', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-tidy-')));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const origin = path.join(tmp, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const gh = path.join(tmp, 'GitHub');
    fs.mkdirSync(gh);
    const app = path.join(gh, 'app');
    execFileSync('git', ['clone', '-q', origin, app], { stdio: 'ignore' });
    git(app, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(app, 'push', '-q', 'origin', 'main');
    git(app, 'remote', 'set-head', 'origin', 'main');
    git(app, 'worktree', 'add', '-q', '-b', 'done', path.join(gh, 'app-done'));
    git(app, 'worktree', 'add', '-q', '-b', 'wip', path.join(gh, 'app-wip'));
    fs.writeFileSync(path.join(gh, 'app-wip', 'draft.txt'), 'unsaved');
    const old = new Date(Date.now() - 86_400_000);
    for (const dir of [path.join(gh, 'app-done'), path.join(gh, 'app-wip')]) {
      for (const p of [dir, ...fs.readdirSync(dir).map((n) => path.join(dir, n))]) fs.utimesSync(p, old, old);
    }
    for (const name of ['app-done', 'app-wip']) fs.utimesSync(path.join(app, '.git', 'worktrees', name, 'index'), old, old);
    const r = spawnSync(process.execPath, [script, 'tidy', '--apply', '--root', gh, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout);
    assert.deepEqual(rows.map((x) => [x.lane, x.action, x.done]).sort(), [['done', 'remove', true], ['wip', 'move', true]]);
    assert.equal(fs.existsSync(path.join(gh, 'app-done')), false);
    assert.equal(fs.readFileSync(path.join(gh, '.worktrees', 'app', 'wip', 'draft.txt'), 'utf8'), 'unsaved');
    assert.match(git(app, 'branch', '--list', 'done', 'wip'), /done[\s\S]*wip/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: tidy --apply never deletes a worktree nested in an ignored .claude/ of a merged lane', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-nest-')));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const origin = path.join(tmp, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const gh = path.join(tmp, 'GitHub');
    fs.mkdirSync(gh);
    const app = path.join(gh, 'app');
    execFileSync('git', ['clone', '-q', origin, app], { stdio: 'ignore' });
    fs.writeFileSync(path.join(app, '.gitignore'), '.claude/\n');
    git(app, 'add', '.gitignore');
    git(app, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    git(app, 'push', '-q', 'origin', 'main');
    git(app, 'remote', 'set-head', 'origin', 'main');
    const outer = path.join(gh, 'app-outer');
    git(app, 'worktree', 'add', '-q', '-b', 'outer', outer);
    const inner = path.join(outer, '.claude', 'worktrees', 'x');
    git(app, 'worktree', 'add', '-q', '-b', 'inner', inner);
    fs.writeFileSync(path.join(inner, 'edit.txt'), 'keep me');
    const old = new Date(Date.now() - 86_400_000);
    const age = (dir) => { for (const n of fs.readdirSync(dir)) { const p = path.join(dir, n); if (n !== '.git' && fs.lstatSync(p).isDirectory()) age(p); fs.utimesSync(p, old, old); } fs.utimesSync(dir, old, old); };
    age(outer);
    for (const name of ['app-outer', 'x']) fs.utimesSync(path.join(app, '.git', 'worktrees', name, 'index'), old, old);
    const r = spawnSync(process.execPath, [script, 'tidy', '--apply', '--root', gh, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.some((x) => x.lane === 'outer' && x.action === 'remove'), false, JSON.stringify(rows));
    const survivors = [path.join(inner, 'edit.txt'), path.join(gh, '.worktrees', 'app', 'x', 'edit.txt')].filter((p) => fs.existsSync(p));
    assert.equal(survivors.length, 1, 'the inner worktree edit survives exactly once');
    assert.equal(fs.readFileSync(survivors[0], 'utf8'), 'keep me');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: when the open-folder lookup fails, every worktree counts as open and tidy --apply removes nothing', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-openfail-')));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const origin = path.join(tmp, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const gh = path.join(tmp, 'GitHub');
    fs.mkdirSync(gh);
    const app = path.join(gh, 'app');
    execFileSync('git', ['clone', '-q', origin, app], { stdio: 'ignore' });
    git(app, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(app, 'push', '-q', 'origin', 'main');
    git(app, 'remote', 'set-head', 'origin', 'main');
    git(app, 'worktree', 'add', '-q', '-b', 'done', path.join(gh, 'app-done'));
    const old = new Date(Date.now() - 86_400_000);
    const done = path.join(gh, 'app-done');
    for (const p of [done, ...fs.readdirSync(done).map((n) => path.join(done, n))]) fs.utimesSync(p, old, old);
    fs.utimesSync(path.join(app, '.git', 'worktrees', 'app-done', 'index'), old, old);
    // A PATH with git but without pgrep/lsof: the lookup fails, which must not read as "nothing open".
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const gitPath = process.env.PATH.split(path.delimiter).map((d) => path.join(d, 'git')).find((p) => fs.existsSync(p));
    fs.symlinkSync(gitPath, path.join(bin, 'git'));
    const r = spawnSync(process.execPath, [script, 'tidy', '--root', gh, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: bin },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING: could not list open Claude folders/);
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'keep', JSON.stringify(rows));
    assert.equal(rows[0].open, true, 'an unknown lookup is treated as open, not as empty');
    const applied = spawnSync(process.execPath, [script, 'tidy', '--apply', '--root', gh, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: bin },
    });
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout), [], 'nothing is removed or moved');
    assert.equal(fs.existsSync(done), true, 'the merged worktree survives');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- discover() and CLI branches -------------------------------------------------
// Git fixtures live in mkdtemp and are removed in finally. The module runs in a child process with a
// fake os.homedir (the real home is never read) and a fake PATH so pgrep/lsof are fast and deterministic.

const gitIn = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitIn = (wt, msg) => gitIn(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', msg);

function makeGh(tmp, { remote = true } = {}) {
  const gh = path.join(tmp, 'GitHub');
  fs.mkdirSync(gh, { recursive: true });
  const app = path.join(gh, 'app');
  if (remote) {
    const origin = path.join(tmp, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    execFileSync('git', ['clone', '-q', origin, app], { stdio: 'ignore' });
    commitIn(app, 'init');
    gitIn(app, 'push', '-q', 'origin', 'main');
    gitIn(app, 'remote', 'set-head', 'origin', 'main');
  } else {
    execFileSync('git', ['init', '-q', '-b', 'main', app]);
    commitIn(app, 'init');
  }
  return { gh, app };
}

function ageTree(dir, old) {
  fs.utimesSync(dir, old, old);
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (n === '.git' && fs.lstatSync(p).isDirectory()) continue;
    if (fs.lstatSync(p).isDirectory()) ageTree(p, old); else fs.utimesSync(p, old, old);
  }
}
function ageWorktree(app, wtPath, indexName) {
  const old = new Date(Date.now() - 86_400_000);
  ageTree(wtPath, old);
  const idx = path.join(app, '.git', 'worktrees', indexName, 'index');
  if (fs.existsSync(idx)) fs.utimesSync(idx, old, old);
}

function fakeBin(dir, scripts) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(p, 0o755);
  }
}

const moduleUrl = pathToFileURL(fs.realpathSync(script)).href;
const childEnv = (home, bin, extra = {}) => ({ ...process.env, HOME: home, PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH, ...extra });

// discover(rootDir) in a child with a fake home + fake PATH; the rows come back as JSON on stdout.
function runDiscover(rootDir, home, bin, extraEnv = {}) {
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `const mod = await import(${JSON.stringify(moduleUrl)});`,
    `process.stdout.write(JSON.stringify(mod.discover(${JSON.stringify(rootDir)})));`,
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], { encoding: 'utf8', env: childEnv(home, bin, extraEnv) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

// The CLI (main) in a child with a fake home + fake PATH; argv points at the real script so the main guard fires.
function runCli(args, home, bin) {
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `process.argv = [process.argv[0], ${JSON.stringify(fs.realpathSync(script))}, ...${JSON.stringify(args)}];`,
    `await import(${JSON.stringify(moduleUrl)});`,
  ].join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], { encoding: 'utf8', env: childEnv(home, bin) });
}

test('worktrees: planAction keepers reason on in-place rows, combined move reason, stale remove reason, root-itself path', () => {
  assert.deepEqual(plan({ merged: true, keepers: ['data.csv'], path: R('.worktrees', 'app', 'lane') }), { action: 'ok', reason: 'holds ignored files: data.csv' });
  assert.deepEqual(plan({ ageDays: 30 }), { action: 'remove', reason: 'clean, pushed, idle 30d' });
  assert.deepEqual(plan({ dirty: 1, unpushed: 2, merged: false, ageDays: 30 }), { action: 'move', reason: '1 uncommitted, 2 unpushed, unmerged', target: R('.worktrees', 'app', 'lane') });
  assert.deepEqual(plan({ merged: true, keepers: ['a', 'b', 'c', 'd'] }), { action: 'move', reason: 'holds ignored files: a, b, c', target: R('.worktrees', 'app', 'lane') });
  assert.equal(plan({ merged: true, path: R() }).action, 'keep', 'a worktree path equal to the root is not under it');
});

test('worktrees: discover lists linked worktrees and skips the main worktree, non-repos, .git-file dirs and prunable entries', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-disc-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp);
    gitIn(app, 'worktree', 'add', '-q', '-b', 'feat', path.join(gh, 'app-feat'));
    gitIn(app, 'worktree', 'add', '-q', '-b', 'gone', path.join(gh, 'app-gone'));
    fs.rmSync(path.join(gh, 'app-gone'), { recursive: true, force: true }); // -> prunable
    fs.mkdirSync(path.join(gh, 'notes'));
    fs.writeFileSync(path.join(gh, 'notes', 'todo.txt'), 'x');
    fs.mkdirSync(path.join(gh, 'sneaky'));
    fs.writeFileSync(path.join(gh, 'sneaky', '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n'); // a linked worktree dir is not a repo
    const rows = runDiscover(gh, home, bin);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const [row] = rows;
    assert.equal(row.repo, 'app');
    assert.equal(row.main, app);
    assert.equal(row.path, path.join(gh, 'app-feat'));
    assert.equal(row.branch, 'feat');
    assert.equal(row.lane, 'feat');
    assert.equal(row.locked, false);
    assert.equal(row.nests, false);
    assert.equal(row.dirty, 0);
    const empty = path.join(tmp, 'Empty'); fs.mkdirSync(empty);
    assert.deepEqual(runDiscover(empty, home, bin), [], 'a root without repos discovers nothing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: discover flags locked, detached, nested, in-place, railway and recent worktrees; planAction maps them', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-flags-')));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.railway'), { recursive: true });
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp);
    const feat = path.join(gh, 'app-feat');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'feat', feat);
    const lock = path.join(gh, 'app-lock');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'lock', lock);
    gitIn(app, 'worktree', 'lock', lock);
    const det = path.join(gh, 'app-det');
    gitIn(app, 'worktree', 'add', '-q', '--detach', det);
    const homeWt = path.join(gh, '.worktrees', 'app', 'home');
    fs.mkdirSync(path.dirname(homeWt), { recursive: true });
    gitIn(app, 'worktree', 'add', '-q', '-b', 'home', homeWt);
    const outer = path.join(gh, 'app-outer');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'outer', outer);
    const inner = path.join(outer, '.claude', 'worktrees', 'x');
    fs.mkdirSync(path.dirname(inner), { recursive: true });
    gitIn(app, 'worktree', 'add', '-q', '-b', 'inner', inner);
    const fresh = path.join(gh, 'app-fresh');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'fresh', fresh);
    fs.writeFileSync(path.join(home, '.railway', 'config.json'), JSON.stringify({ projects: { [feat]: {} } }));
    // Age everything except app-det and app-fresh, whose fresh index mtime keeps them "recent".
    for (const [wt, name] of [[feat, 'app-feat'], [lock, 'app-lock'], [homeWt, 'home'], [outer, 'app-outer'], [inner, 'x']]) ageWorktree(app, wt, name);
    const rows = runDiscover(gh, home, bin);
    assert.deepEqual(rows.map((r) => r.lane).sort(), ['det', 'feat', 'fresh', 'home', 'lock', 'outer', 'x']);
    const byLane = Object.fromEntries(rows.map((r) => [r.lane, r]));
    assert.equal(byLane.feat.railway, true, 'a railway config key naming the worktree path links it');
    assert.equal(byLane.feat.recent, false, 'aged worktree is not recent');
    assert.equal(byLane.feat.merged, true);
    assert.equal(byLane.feat.unpushed, 0);
    assert.equal(byLane.lock.locked, true);
    assert.equal(byLane.det.branch, '(detached)');
    assert.equal(byLane.det.recent, true, 'a fresh index mtime marks the worktree recent');
    assert.equal(byLane.fresh.recent, true);
    assert.equal(byLane.home.path, homeWt, 'a worktree already under .worktrees/<repo>/ is discovered');
    assert.equal(byLane.outer.nests, true, 'outer holds the inner worktree');
    assert.equal(byLane.x.nests, false);
    const planOf = (lane) => planAction(byLane[lane], { root: gh });
    assert.deepEqual(planOf('feat'), { action: 'keep', reason: 'Railway links this path' });
    assert.deepEqual(planOf('lock'), { action: 'keep', reason: 'locked' });
    assert.deepEqual(planOf('outer'), { action: 'keep', reason: 'holds another worktree' });
    assert.deepEqual(planOf('det'), { action: 'keep', reason: 'changed in the last 2 hours' });
    assert.deepEqual(planOf('home'), { action: 'remove', reason: 'merged and clean' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: discover marks a worktree open when a claude process has it as cwd (fake pgrep/lsof)', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-open-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  try {
    const { gh, app } = makeGh(tmp);
    const feat = path.join(gh, 'app-feat');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'feat', feat);
    const bin = path.join(tmp, 'bin');
    fakeBin(bin, { pgrep: 'echo 4242', lsof: String.raw`printf 'n%s\n' "$FAKE_LSOF_CWD"` });
    const rows = runDiscover(gh, home, bin, { FAKE_LSOF_CWD: feat });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].open, true);
    assert.deepEqual(planAction(rows[0], { root: gh }), { action: 'keep', reason: 'a Claude session has it open' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: discover on a repo without a remote falls back to the local default branch', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-noremote-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp, { remote: false });
    const side = path.join(gh, 'app-side');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'side', side);
    commitIn(side, 'wip');
    const rows = runDiscover(gh, home, bin);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].branch, 'side');
    assert.equal(rows[0].merged, false, 'side has a commit that local main lacks (defaultBranch fell back to main)');
    assert.equal(rows[0].unpushed, 2, 'with no remotes every commit counts as unpushed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: list (default command) prints the plan and changes nothing', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-list-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp);
    const done = path.join(gh, 'app-done');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'done', done);
    const wip = path.join(gh, 'app-wip');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'wip', wip);
    fs.writeFileSync(path.join(wip, 'draft.txt'), 'unsaved');
    ageWorktree(app, done, 'app-done');
    ageWorktree(app, wip, 'app-wip');
    const r = runCli(['--root', gh, '--json'], home, bin);
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout);
    assert.deepEqual(rows.map((x) => [x.lane, x.action]).sort(), [['done', 'remove'], ['wip', 'move']]);
    assert.ok(fs.existsSync(done) && fs.existsSync(path.join(wip, 'draft.txt')), 'list changed nothing');
    assert.match(gitIn(app, 'worktree', 'list'), /app-done[\s\S]*app-wip/);
    const plain = runCli(['list', '--root', gh], home, bin);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /remove app-done\s+\[merged and clean\]/);
    assert.match(plain.stdout, /move\s+app-wip -> \.worktrees\/app\/wip\s+\[1 uncommitted\]/);
    assert.match(plain.stdout, /2 worktrees: 1 remove, 1 move, 0 keep, 0 in place\. Nothing changed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: tidy without --apply changes nothing; --skip app,lib keeps whole repos', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-skip-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp);
    const origin = path.join(tmp, 'origin.git');
    const lib = path.join(gh, 'lib');
    execFileSync('git', ['clone', '-q', origin, lib], { stdio: 'ignore' });
    commitIn(lib, 'lib');
    gitIn(lib, 'push', '-q', 'origin', 'main');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'done', path.join(gh, 'app-done'));
    gitIn(lib, 'worktree', 'add', '-q', '-b', 'done', path.join(gh, 'lib-done'));
    ageWorktree(app, path.join(gh, 'app-done'), 'app-done');
    ageWorktree(lib, path.join(gh, 'lib-done'), 'lib-done');
    const planned = runCli(['tidy', '--root', gh, '--json'], home, bin);
    assert.equal(planned.status, 0, planned.stderr);
    assert.deepEqual(JSON.parse(planned.stdout).map((x) => [x.repo, x.action]).sort(), [['app', 'remove'], ['lib', 'remove']]);
    assert.ok(fs.existsSync(path.join(gh, 'app-done')) && fs.existsSync(path.join(gh, 'lib-done')), 'tidy without --apply removed nothing');
    const skipped = runCli(['tidy', '--skip', 'app,lib', '--root', gh, '--json'], home, bin);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.deepEqual(JSON.parse(skipped.stdout).map((x) => [x.repo, x.action, x.reason]).sort(), [['app', 'keep', 'repo skipped'], ['lib', 'keep', 'repo skipped']]);
    const r = runCli(['tidy', '--apply', '--skip', 'app,lib', '--root', gh, '--json'], home, bin);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [], 'with --apply only applied rows are printed; skipped repos apply nothing');
    assert.ok(fs.existsSync(path.join(gh, 'app-done')) && fs.existsSync(path.join(gh, 'lib-done')), '--skip left both worktrees in place');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: tidy --apply reports FAILED (done:false) when the move target already exists', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-exists-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp);
    const wip = path.join(gh, 'app-wip');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'wip', wip);
    fs.writeFileSync(path.join(wip, 'draft.txt'), 'unsaved');
    ageWorktree(app, wip, 'app-wip');
    fs.mkdirSync(path.join(gh, '.worktrees', 'app', 'wip'), { recursive: true });
    const r = runCli(['tidy', '--apply', '--root', gh, '--json'], home, bin);
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'move');
    assert.equal(rows[0].done, false);
    assert.match(rows[0].error, /target exists/);
    assert.ok(fs.existsSync(path.join(wip, 'draft.txt')), 'the dirty worktree was not moved away');
    assert.match(gitIn(app, 'worktree', 'list'), /app-wip/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: tidy --apply prunes stale worktree admin and removes only empty *.wt folders', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-prune-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const { gh, app } = makeGh(tmp);
    const done = path.join(gh, 'app-done');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'done', done);
    ageWorktree(app, done, 'app-done');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'gone', path.join(gh, 'app-gone'));
    fs.rmSync(path.join(gh, 'app-gone'), { recursive: true, force: true }); // prunable, skipped by discover
    fs.mkdirSync(path.join(gh, 'empty.wt'));
    fs.mkdirSync(path.join(gh, 'full.wt'));
    fs.writeFileSync(path.join(gh, 'full.wt', 'keep.txt'), 'x');
    const r = runCli(['tidy', '--apply', '--root', gh, '--json'], home, bin);
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout);
    assert.deepEqual(rows.map((x) => [x.lane, x.action, x.done]), [['done', 'remove', true]]);
    assert.ok(!fs.existsSync(done), 'the merged worktree was removed');
    assert.ok(!fs.existsSync(path.join(app, '.git', 'worktrees', 'app-gone')), 'worktree prune removed the stale admin entry');
    assert.ok(!fs.existsSync(path.join(gh, 'empty.wt')), 'empty .wt folder was rmdir-ed');
    assert.ok(fs.existsSync(path.join(gh, 'full.wt', 'keep.txt')), 'non-empty .wt folder was kept');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: list on a missing root exits nonzero instead of printing a plan', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-missing-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'exit 1' });
  try {
    const r = runCli(['list', '--root', path.join(tmp, 'nope'), '--json'], home, bin);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ENOENT/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: a pgrep failure other than "no match" (exit 2) is unknown, so every worktree counts as open', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-pgrep2-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  try {
    const { gh, app } = makeGh(tmp);
    const done = path.join(gh, 'app-done');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'done', done);
    ageWorktree(app, done, 'app-done');
    const bin = path.join(tmp, 'bin'); fakeBin(bin, { pgrep: 'echo "pgrep: bad option" >&2; exit 2' });
    const rows = runDiscover(gh, home, bin);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].open, true, 'exit 2 must not read as "no session open"');
    assert.equal(planAction(rows[0], { root: gh }).action, 'keep');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worktrees: tidy --apply looks again before acting and skips a worktree a session opened after the plan', posixOnly, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-stale-')));
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  try {
    const { gh, app } = makeGh(tmp);
    const done = path.join(gh, 'app-done');
    gitIn(app, 'worktree', 'add', '-q', '-b', 'done', done);
    ageWorktree(app, done, 'app-done');
    // The first pgrep call (the plan) finds nothing; the second (the re-check in apply) finds a session in the worktree.
    const count = path.join(tmp, 'pgrep-count');
    const bin = path.join(tmp, 'bin');
    fakeBin(bin, {
      pgrep: `n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${count}'; [ $n -ge 2 ] || exit 1; echo 4242`,
      lsof: `printf 'n%s\\n' '${done}'`,
    });
    const r = runCli(['tidy', '--apply', '--root', gh, '--json'], home, bin);
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout);
    assert.deepEqual(rows.map((x) => [x.lane, x.action, x.done, x.skipped, x.error]), [['done', 'remove', false, true, 'changed since the plan']]);
    assert.ok(fs.existsSync(done), 'the worktree a session just opened survives');
    fs.rmSync(count); // the text report: same race again
    const text = runCli(['tidy', '--apply', '--root', gh], home, bin);
    assert.match(text.stdout, /skipped \(changed since the plan\) remove/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
