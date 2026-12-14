import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetPath = path.join(root, 'claude-home', 'nebi', 'context.mjs');
const targetUrl = pathToFileURL(targetPath).href;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const sessionKey = (harness, session) => `${harness}-${sha(String(session)).slice(0, 24)}`;

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-context-'));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// context.mjs derives STORE from hooks/runtime.mjs, which maps a source
// checkout (claude-home/) to <homedir>/.claude at import time. Importing it in
// a child whose homedir is redirected keeps every fixture under the disposable
// home. spec.fn calls an exported function with spec.args; spec.cli sets
// process.argv before the import so the CLI entry point runs (stdin stays free
// for the save payload).
function run(home, spec, env = {}) {
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'const spec = JSON.parse(process.env.NEBI_CONTEXT_SPEC);',
    `if (spec.cli) process.argv = [process.argv[0], ${JSON.stringify(targetPath)}, ...spec.cli];`,
    `const mod = await import(${JSON.stringify(targetUrl)});`,
    'if (spec.fn) {',
    '  try {',
    '    const result = await mod[spec.fn](...spec.args);',
    '    process.stdout.write(JSON.stringify({ ok: true, result: result === undefined ? null : result }));',
    '  } catch (error) {',
    '    process.stdout.write(JSON.stringify({ ok: false, error: String((error && error.message) || error) }));',
    '  }',
    '}',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: spec.input ?? '',
    encoding: 'utf8',
    env: { ...process.env, NEBI_CONTEXT_SPEC: JSON.stringify(spec), CODEX_THREAD_ID: '', CLAUDE_SESSION_ID: '', ...env },
  });
  let value = null;
  try { value = result.stdout ? JSON.parse(result.stdout) : null; } catch { value = null; }
  if (!spec.cli && value === null) value = { ok: false, error: `no JSON output (status ${result.status}): ${result.stderr}` };
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, value };
}
const call = (home, fn, args = [], env = {}) => run(home, { fn, args }, env);
const cli = (home, args, input, env) => run(home, { cli: args, input }, env);

function home(name) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const store = (homeDir) => path.join(homeDir, '.agents', 'nebi');
function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'root');
  return dir;
}
function fakeGitBin(homeDir, name, script) {
  const bin = path.join(homeDir, name);
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'git'), script);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}
const checkpoint = (goal, expectedRevision = null, extra = {}) => ({ expectedRevision, goal, lastState: 'L', nextStep: 'N', ...extra });

test('identify() classifies plain folders, repos, nested repos and worktrees with stable ids', () => {
  const h = home('identify');
  const plain = path.join(h, 'work', 'My Shop!!');
  fs.mkdirSync(plain, { recursive: true });
  const anchor = fs.realpathSync.native(path.resolve(plain));
  const folder = call(h, 'identify', [plain]);
  assert.equal(folder.value.ok, true, folder.value.error);
  assert.equal(folder.value.result.isGit, false);
  assert.equal(folder.value.result.name, 'My Shop!!');
  assert.equal(folder.value.result.anchor, anchor);
  assert.equal(folder.value.result.checkout, anchor);
  const slug = 'My Shop!!'.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48);
  assert.equal(slug, 'my-shop-');
  assert.equal(folder.value.result.id, `${slug}-${sha(`folder:${anchor}`).slice(0, 16)}`);

  const symbolsDir = path.join(h, '!!!');
  fs.mkdirSync(symbolsDir);
  assert.match(call(h, 'identify', [symbolsDir]).value.result.id, /^--[0-9a-f]{16}$/, 'a name without slug characters slugs to a bare dash');
  const longDir = path.join(h, 'n'.repeat(60));
  fs.mkdirSync(longDir);
  assert.match(call(h, 'identify', [longDir]).value.result.id, new RegExp(`^n{48}-[0-9a-f]{16}$`), 'slugs are capped at 48 chars');

  const repo = makeRepo(path.join(h, 'repo'));
  const sub = path.join(repo, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const top = call(h, 'identify', [repo]).value.result;
  const fromSub = call(h, 'identify', [sub]).value.result;
  assert.equal(top.isGit, true);
  assert.equal(top.name, 'repo');
  assert.equal(fromSub.id, top.id, 'a subdirectory keeps the repo identity');
  assert.equal(fromSub.checkout, fs.realpathSync.native(path.resolve(repo)));

  const inner = makeRepo(path.join(repo, 'inner'));
  const nested = call(h, 'identify', [inner]).value.result;
  assert.notEqual(nested.id, top.id, 'a nested repo is its own project');
  assert.equal(nested.name, 'inner');

  const wt = path.join(h, 'wt');
  git(repo, 'worktree', 'add', '-b', 'side', wt);
  const fromWt = call(h, 'identify', [wt]).value.result;
  assert.equal(fromWt.id, top.id, 'a worktree shares the project identity');
  assert.notEqual(fromWt.checkout, top.checkout, 'but keeps its own checkout');
  assert.equal(fromWt.checkout, fs.realpathSync.native(path.resolve(wt)));

  const missing = call(h, 'identify', [path.join(h, 'no-such-dir')]);
  assert.equal(missing.value.ok, false);
  assert.match(missing.value.error, /ENOENT/);
});

test('identify() refuses unreliable, malformed, hung or missing git answers', { skip: process.platform === 'win32' }, () => {
  const h = home('identify-fail');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);

  const badError = fakeGitBin(h, 'bin-error', '#!/usr/bin/env sh\necho "fatal: unable to read config" >&2\nexit 128\n');
  const r1 = call(h, 'identify', [cwd], badError);
  assert.equal(r1.value.ok, false);
  assert.match(r1.value.error, /Could not identify the project reliably/);

  const threeLines = fakeGitBin(h, 'bin-lines', '#!/usr/bin/env sh\nprintf "a\\nb\\nc\\n"\nexit 0\n');
  const r2 = call(h, 'identify', [cwd], threeLines);
  assert.equal(r2.value.ok, false);
  assert.match(r2.value.error, /invalid project identity/);

  const hang = fakeGitBin(h, 'bin-hang', '#!/usr/bin/env sh\nsleep 10\nexit 0\n');
  const r3 = call(h, 'identify', [cwd], hang);
  assert.equal(r3.value.ok, false, 'a hung git hits the identity timeout');
  assert.match(r3.value.error, /Could not identify the project reliably/);

  const emptyBin = path.join(h, 'bin-empty');
  fs.mkdirSync(emptyBin);
  const r4 = call(h, 'identify', [cwd], { PATH: emptyBin });
  assert.equal(r4.value.ok, false);
  assert.match(r4.value.error, /Could not identify the project reliably/);
});

test('observe() without a session id records nothing and creates no store', () => {
  const h = home('observe-no-session');
  const cwd = path.join(h, 'plain');
  fs.mkdirSync(cwd);
  const r = call(h, 'observe', [{ cwd }, 'start']);
  assert.equal(r.value.ok, true, r.value.error);
  assert.equal(r.value.result.sessionFile, null);
  assert.equal(r.value.result.sessionKey, null);
  assert.equal(r.value.result.file, null);
  assert.equal(fs.existsSync(store(h)), false);
});

test('observe() writes a session observation with git facts and keeps a bound task', () => {
  const h = home('observe');
  const repo = makeRepo(path.join(h, 'repo'));
  const first = call(h, 'observe', [{ cwd: repo, session: 's1' }, 'start']);
  assert.equal(first.value.ok, true, first.value.error);
  const scope = first.value.result;
  const key = sessionKey('claude', 's1');
  assert.equal(scope.sessionKey, key);
  assert.equal(scope.directory, path.join(store(h), 'projects', scope.project.id), 'STORE is derived from the redirected home');
  assert.equal(scope.sessionFile, path.join(scope.directory, 'sessions', `${key}.json`));
  const observation = JSON.parse(fs.readFileSync(scope.sessionFile, 'utf8'));
  assert.equal(observation.version, 1);
  assert.equal(observation.harness, 'claude');
  assert.equal(observation.event, 'start');
  assert.equal(observation.taskId, key, 'an unbound session observes under its own session key');
  assert.equal(observation.branch, 'main');
  assert.equal(observation.head, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(observation.dirty, false);
  assert.equal(observation.checkout, fs.realpathSync.native(path.resolve(repo)));

  // An explicit task binds a fresh session; later observations keep the binding.
  const bound = call(h, 'observe', [{ cwd: repo, session: 's2', task: 'chosen-task' }, 'start']);
  assert.equal(bound.value.ok, true, bound.value.error);
  const kept = call(h, 'observe', [{ cwd: repo, session: 's2' }, 'end']);
  const obs2 = JSON.parse(fs.readFileSync(bound.value.result.sessionFile, 'utf8'));
  assert.equal(kept.value.ok, true, kept.value.error);
  assert.equal(obs2.taskId, 'chosen-task', 'a bound task survives later observations');
  assert.equal(obs2.event, 'end');

  // A previously recorded taskId wins over a new explicit --task on observe.
  call(h, 'observe', [{ cwd: repo, session: 's1', task: 'other' }, 'end']);
  assert.equal(JSON.parse(fs.readFileSync(scope.sessionFile, 'utf8')).taskId, key);

  const bad = call(h, 'observe', [{ cwd: repo, session: 's3', task: 'Bad Task' }, 'start']);
  assert.equal(bad.value.ok, false);
  assert.match(bad.value.error, /Task id must contain only/);
});

test('observe() reports a held lock, changes nothing and leaves the lock for its owner', () => {
  const h = home('observe-lock');
  const repo = makeRepo(path.join(h, 'repo'));
  const first = call(h, 'observe', [{ cwd: repo, session: 's1' }, 'start']).value.result;
  const before = fs.readFileSync(first.sessionFile, 'utf8');
  const lock = `${first.sessionFile}.lock`;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const blocked = call(h, 'observe', [{ cwd: repo, session: 's1' }, 'end']);
  assert.equal(blocked.value.ok, false);
  assert.match(blocked.value.error, /being updated/);
  assert.match(blocked.value.error, /recorded PID/);
  assert.equal(fs.readFileSync(first.sessionFile, 'utf8'), before, 'a stale lock is never auto-removed or written through');
  assert.equal(fs.existsSync(lock), true);
  fs.rmSync(lock);
  const after = call(h, 'observe', [{ cwd: repo, session: 's1' }, 'end']);
  assert.equal(after.value.ok, true, after.value.error);
  assert.equal(JSON.parse(fs.readFileSync(first.sessionFile, 'utf8')).event, 'end');
  assert.equal(fs.existsSync(lock), false, 'a successful write removes only its own lock');
});

test('observe() degrades failed git facts to null instead of guessing a clean state', { skip: process.platform === 'win32' }, () => {
  const h = home('observe-facts');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const bin = fakeGitBin(h, 'bin', [
    '#!/usr/bin/env sh',
    'case "$4" in',
    '  --show-toplevel) printf "%s\\n%s\\n" "$2" "$2/.git"; exit 0 ;;',
    '  --abbrev-ref) echo main; exit 0 ;;',
    '  HEAD) echo 0123456789012345678901234567890123456789; exit 0 ;;',
    '  --porcelain) sleep 2; exit 0 ;;',
    'esac',
    'exit 1',
  ].join('\n') + '\n');
  const r = call(h, 'observe', [{ cwd, session: 's1' }, 'end'], bin);
  assert.equal(r.value.ok, true, r.value.error);
  const observation = JSON.parse(fs.readFileSync(r.value.result.sessionFile, 'utf8'));
  assert.equal(observation.branch, 'main');
  assert.equal(observation.head, '0123456789012345678901234567890123456789');
  assert.equal(observation.dirty, null, 'a timed-out git status is unknown, not clean');
  assert.equal(fs.existsSync(`${r.value.result.sessionFile}.lock`), false);
});

test('save() rejects malformed input before writing anything', () => {
  const h = home('save-validation');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);
  const noTarget = call(h, 'save', [{ cwd }, checkpoint('G')]);
  assert.equal(noTarget.value.ok, false);
  assert.match(noTarget.value.error, /Saving requires --session or an explicit --task/);

  for (const input of [null, [1, 2], { goal: 'g', lastState: 'l', nextStep: 'n' }]) {
    const r = call(h, 'save', [{ cwd, task: 't' }, input]);
    assert.equal(r.value.ok, false);
    assert.match(r.value.error, /Provide JSON with expectedRevision/);
  }
  const fields = [
    [call(h, 'save', [{ cwd, task: 't' }, checkpoint('  ')]), /goal must be a nonempty string/],
    [call(h, 'save', [{ cwd, task: 't' }, { expectedRevision: null, goal: 'g' }]), /lastState must be a nonempty string/],
    [call(h, 'save', [{ cwd, task: 't' }, { expectedRevision: null, goal: 'g', lastState: 'l' }]), /nextStep must be a nonempty string/],
    [call(h, 'save', [{ cwd, task: 't' }, { expectedRevision: null, goal: 'g', lastState: 'l', nextStep: 'n', notes: 5 }]), /notes must be a string/],
    [call(h, 'save', [{ cwd, task: 't' }, { expectedRevision: null, goal: 'g', lastState: 'l', nextStep: 'n', acceptance: 5 }]), /acceptance must be a string/],
    [call(h, 'save', [{ cwd, task: 'Bad_ID' }, checkpoint('g')]), /Task id must contain only/],
    [call(h, 'save', [{ cwd, task: '-lead' }, checkpoint('g')]), /Task id must contain only/],
    [call(h, 'save', [{ cwd, task: 'a'.repeat(102) }, checkpoint('g')]), /Task id must contain only/],
  ];
  for (const [r, pattern] of fields) {
    assert.equal(r.value.ok, false, JSON.stringify(r.value));
    assert.match(r.value.error, pattern);
  }
  assert.equal(fs.existsSync(store(h)), false, 'rejected input must not create the store');
});

test('save() rejects an unsupported status without writing a checkpoint', () => {
  const h = home('save-status');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);
  const r = call(h, 'save', [{ cwd, task: 't' }, checkpoint('g', null, { status: 'weird' })]);
  assert.equal(r.value.ok, false);
  assert.match(r.value.error, /Unsupported task status/);
  const projectsDir = path.join(store(h), 'projects');
  assert.equal(fs.existsSync(projectsDir), true, 'the project registers before the lock');
  const [id] = fs.readdirSync(projectsDir);
  assert.equal(fs.existsSync(path.join(projectsDir, id, 'tasks', 't', 'checkpoint.json')), false, 'no checkpoint is written');
});

test('save() enforces the expected revision, carries status/notes and never rewrites history', () => {
  const h = home('save-revision');
  const cwd = makeRepo(path.join(h, 'repo'));
  const first = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('G1', null, { status: 'blocked', notes: 'keep me', acceptance: 'suite green' })]);
  assert.equal(first.value.ok, true, first.value.error);
  const file = first.value.result.file;
  const raw1 = fs.readFileSync(file, 'utf8');
  assert.equal(first.value.result.revision, sha(raw1), 'the revision is the sha256 of the raw checkpoint file');
  assert.equal(first.value.result.checkpoint.status, 'blocked');
  assert.equal(first.value.result.checkpoint.notes, 'keep me');
  assert.equal(first.value.result.checkpoint.author, 'claude');

  for (const revision of [null, 'bogus']) {
    const stale = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('G2', revision)]);
    assert.equal(stale.value.ok, false);
    assert.match(stale.value.error, /changed since it was read/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), raw1, 'a rejected save changes nothing');

  const second = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('G2', first.value.result.revision)]);
  assert.equal(second.value.ok, true, second.value.error);
  assert.equal(second.value.result.checkpoint.status, 'blocked', 'status carries over when omitted');
  assert.equal(second.value.result.checkpoint.notes, 'keep me', 'notes carry over when omitted');
  assert.equal(second.value.result.checkpoint.acceptance, 'suite green', 'acceptance carries over when omitted');
  const history = path.join(path.dirname(file), 'history', `${first.value.result.revision}.json`);
  assert.equal(fs.readFileSync(history, 'utf8'), raw1, 'the previous revision is preserved verbatim in history');

  const sentinel = path.join(path.dirname(file), 'history', `${second.value.result.revision}.json`);
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'sentinel');
  const third = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('G3', second.value.result.revision)]);
  assert.equal(third.value.ok, true, third.value.error);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'sentinel', 'an existing history slot is never overwritten');

  let revision = third.value.result.revision;
  for (const status of ['active', 'blocked', 'done', 'cancelled', 'superseded', 'unverified']) {
    const r = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('G', revision, { status })]);
    assert.equal(r.value.ok, true, r.value.error);
    assert.equal(r.value.result.checkpoint.status, status);
    revision = r.value.result.revision;
  }
});

test('save() reports a held checkpoint lock and changes nothing', () => {
  const h = home('save-lock');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);
  const id = call(h, 'identify', [cwd]).value.result.id;
  const file = path.join(store(h), 'projects', id, 'tasks', 't1', 'checkpoint.json');
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid })); // a live writer; pid 1 does not exist on Windows
  const blocked = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('g')]);
  assert.equal(blocked.value.ok, false);
  assert.match(blocked.value.error, /being updated/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(lock), true, 'the foreign lock is left in place');
  fs.rmSync(lock);
  const ok = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('g')]);
  assert.equal(ok.value.ok, true, ok.value.error);
});

test('show() reports revision, change flags and checkout-ranked candidates', () => {
  const h = home('show');
  const repo = makeRepo(path.join(h, 'repo'));
  const wt = path.join(h, 'wt');
  git(repo, 'worktree', 'add', '-b', 'side', wt);
  const saveTask = (cwd, task, extra = {}) => {
    const r = call(h, 'save', [{ cwd, task }, checkpoint(`goal-${task}`, null, extra)]);
    assert.equal(r.value.ok, true, r.value.error);
    return r.value.result;
  };
  saveTask(repo, 'cur');
  saveTask(repo, 'a');
  saveTask(repo, 'b');
  saveTask(wt, 'w');
  saveTask(repo, 'done1', { status: 'done' });

  const shown = call(h, 'show', [{ cwd: repo, task: 'cur' }]).value.result;
  assert.equal(shown.checkpoint.goal, 'goal-cur');
  assert.equal(shown.revision, sha(fs.readFileSync(shown.file, 'utf8')));
  assert.equal(shown.checkoutChanged, false);
  assert.equal(shown.headChanged, false);
  assert.equal(shown.candidates.length, 3, 'the current task and finished tasks are not candidates');
  assert.equal(shown.candidates[2].taskId, 'w', 'same-checkout candidates rank ahead of other checkouts');
  assert.deepEqual(shown.candidates.slice(0, 2).map((c) => c.taskId).sort(), ['a', 'b']);
  assert.deepEqual(Object.keys(shown.candidates[0]).sort(), ['checkout', 'file', 'goal', 'status', 'taskId', 'updatedAt']);

  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'second');
  const moved = call(h, 'show', [{ cwd: repo, task: 'cur' }]).value.result;
  assert.equal(moved.headChanged, true, 'a new HEAD is flagged against the checkpoint');
  assert.equal(moved.checkoutChanged, false);
  const fromWt = call(h, 'show', [{ cwd: wt, task: 'cur' }]).value.result;
  assert.equal(fromWt.project.id, moved.project.id);
  assert.equal(fromWt.checkoutChanged, true, 'viewing the same task from a worktree flags the checkout');

  for (const t of ['c', 'd', 'e', 'f', 'g']) saveTask(repo, t);
  const capped = call(h, 'show', [{ cwd: repo, task: 'cur' }]).value.result;
  assert.equal(capped.candidates.length, 5, 'candidates are capped at five');
  assert.equal(capped.candidates.some((c) => c.taskId === 'w'), false, 'the cap drops the other-checkout task first');

  const fresh = call(h, 'show', [{ cwd: repo, session: 'brand-new' }]).value.result;
  assert.equal(fresh.checkpoint, null);
  assert.equal(fresh.revision, null);
  assert.equal(fresh.sessionKey, sessionKey('claude', 'brand-new'));
  assert.ok(fresh.file.endsWith(path.join('tasks', fresh.sessionKey, 'checkpoint.json')));
  assert.ok(fresh.candidates.length > 0);

  const tasksDir = path.dirname(shown.file).replace(/[/\\]cur$/, '');
  fs.mkdirSync(path.join(tasksDir, 'ghost'), { recursive: true });
  fs.writeFileSync(path.join(tasksDir, 'loose.txt'), 'x');
  const afterJunk = call(h, 'show', [{ cwd: repo, task: 'cur' }]).value.result;
  assert.equal(afterJunk.candidates.some((c) => c.taskId === 'ghost'), false, 'a task dir without a checkpoint is skipped');
});

test('show() and list() fail loudly on a corrupt checkpoint instead of hiding it', () => {
  const h = home('corrupt');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);
  const saved = call(h, 'save', [{ cwd, task: 't1' }, checkpoint('g')]).value.result;
  fs.writeFileSync(saved.file, 'not json{');
  const shown = call(h, 'show', [{ cwd, task: 't1' }]);
  assert.equal(shown.value.ok, false);
  assert.match(shown.value.error, /JSON/i);
  const listed = call(h, 'list', [{ cwd }]);
  assert.equal(listed.value.ok, false, 'listing the project surfaces the same corruption');
});

test('select() binds a session to an existing task of this project only', () => {
  const h = home('select');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);
  const other = path.join(h, 'q');
  fs.mkdirSync(other);
  call(h, 'save', [{ cwd, task: 't1' }, checkpoint('the goal')]);

  for (const options of [{ cwd }, { cwd, session: 's' }, { cwd, task: 't1' }]) {
    const r = call(h, 'select', [options]);
    assert.equal(r.value.ok, false);
    assert.match(r.value.error, /select requires both --session and --task/);
  }
  const missing = call(h, 'select', [{ cwd, session: 's', task: 'nope' }]);
  assert.match(missing.value.error, /That task does not exist in this project/);
  const foreign = call(h, 'select', [{ cwd: other, session: 's', task: 't1' }]);
  assert.match(foreign.value.error, /That task does not exist in this project/, 'a task of another project is not selectable here');

  const picked = call(h, 'select', [{ cwd, session: 's', task: 't1' }]);
  assert.equal(picked.value.ok, true, picked.value.error);
  assert.equal(picked.value.result.checkpoint.goal, 'the goal', 'select returns the newly bound task');
  const id = call(h, 'identify', [cwd]).value.result.id;
  const sessionFile = path.join(store(h), 'projects', id, 'sessions', `${sessionKey('claude', 's')}.json`);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).taskId, 't1');

  const lock = `${sessionFile}.lock`;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid })); // a live writer; pid 1 does not exist on Windows
  const blocked = call(h, 'select', [{ cwd, session: 's', task: 't1' }]);
  assert.equal(blocked.value.ok, false);
  assert.match(blocked.value.error, /being updated/);
  fs.rmSync(lock);
});

test('list() reads the current project, --all projects and the legacy inbox', () => {
  const h = home('list');
  const a = path.join(h, 'a');
  fs.mkdirSync(a);
  const b = path.join(h, 'b');
  fs.mkdirSync(b);
  call(h, 'save', [{ cwd: a, task: 't1' }, checkpoint('A task')]);
  call(h, 'save', [{ cwd: b, task: 't2' }, checkpoint('B task')]);

  const own = call(h, 'list', [{ cwd: a }]).value.result;
  assert.equal(own.projects.length, 1);
  assert.equal(own.projects[0].tasks.length, 1);
  assert.equal(own.projects[0].tasks[0].taskId, 't1');
  assert.equal(own.unassignedLegacyNotes.length, 0, 'the inbox is only reported with --all');

  const all = call(h, 'list', [{ cwd: a, all: true }]).value.result;
  assert.equal(all.projects.length, 2);
  assert.equal(all.unassignedLegacyNotes.length, 0);

  const inbox = path.join(store(h), 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'note.json'), '{}');
  fs.writeFileSync(path.join(inbox, 'note.txt'), 'x');
  const withInbox = call(h, 'list', [{ cwd: a, all: true }]).value.result;
  assert.deepEqual(withInbox.unassignedLegacyNotes, [path.join(inbox, 'note.json')], 'only .json inbox entries are legacy notes');

  const idA = call(h, 'identify', [a]).value.result.id;
  fs.mkdirSync(path.join(store(h), 'projects', idA, 'tasks', 'ghost'), { recursive: true });
  const filtered = call(h, 'list', [{ cwd: a }]).value.result;
  assert.equal(filtered.projects[0].tasks.length, 1, 'a task dir without a checkpoint is skipped');

  const c = path.join(h, 'c');
  fs.mkdirSync(c);
  const idC = call(h, 'identify', [c]).value.result.id;
  fs.mkdirSync(path.join(store(h), 'projects', idC, 'tasks', 'orphan'), { recursive: true });
  const noRegistration = call(h, 'list', [{ cwd: a, all: true }]).value.result;
  assert.equal(noRegistration.projects.some((p) => p.id === idC), false, 'a project dir without project.json is not listed');

  const h2 = home('list-readonly');
  const d = path.join(h2, 'd');
  fs.mkdirSync(d);
  const shown = call(h2, 'show', [{ cwd: d, session: 's' }]);
  assert.equal(shown.value.ok, true, shown.value.error);
  assert.equal(shown.value.result.checkpoint, null);
  assert.equal(fs.existsSync(store(h2)), false, 'show/list are read-only and create no store');
});

test('migrate() covers absent, template, unassigned, imported and repeated legacy notes', () => {
  const h = home('migrate');
  const cwd = path.join(h, 'repo');
  fs.mkdirSync(cwd);
  const nebi = path.join(h, '.claude', 'nebi');
  fs.mkdirSync(nebi, { recursive: true });
  const source = path.join(nebi, 'current-work.md');

  const absent = call(h, 'migrate', [{}]).value.result;
  assert.equal(absent.status, 'absent');
  assert.equal(absent.source, source);

  fs.writeFileSync(source, 'Project: [path or name]\nGoal: [current outcome]\n');
  assert.equal(call(h, 'migrate', [{}]).value.result.status, 'empty-template', 'the untouched template is not imported');
  fs.writeFileSync(source, 'Goal: no project line\n');
  assert.equal(call(h, 'migrate', [{}]).value.result.status, 'empty-template');

  const named = 'Project: just-a-name\nGoal: G\nLast state: L\nNext step: N\n';
  fs.writeFileSync(source, named);
  const unassigned = call(h, 'migrate', [{}]).value.result;
  assert.equal(unassigned.status, 'unassigned', 'a name without a path is never guessed');
  assert.ok(unassigned.file.startsWith(path.join(store(h), 'inbox')));
  const inboxRaw = fs.readFileSync(unassigned.file, 'utf8');
  assert.equal(JSON.parse(inboxRaw).projectLabel, 'just-a-name');
  assert.equal(JSON.parse(inboxRaw).content, named);
  assert.equal(call(h, 'migrate', [{}]).value.result.file, unassigned.file);
  assert.equal(fs.readFileSync(unassigned.file, 'utf8'), inboxRaw, 'repeat runs do not rewrite the inbox note');
  assert.equal(fs.readFileSync(source, 'utf8'), named, 'the source note is never modified');

  fs.writeFileSync(source, 'Project: another-name\nGoal: G2\nLast state: L\nNext step: N\n');
  const mapped = call(h, 'migrate', [{ project: cwd }]).value.result;
  assert.equal(mapped.status, 'imported-unverified', '--project explicitly maps a pathless label');
  const bogus = call(h, 'migrate', [{ project: path.join(h, 'nope') }]).value.result;
  assert.equal(bogus.status, 'unassigned', 'a nonexistent --project does not import');

  const recorded = `Project: repo (${cwd})\nGoal: Old work\nLast state: paused\nNext step: validate\n\nAn important decision.\n`;
  fs.writeFileSync(source, recorded);
  const imported = call(h, 'migrate', [{}]).value.result;
  assert.equal(imported.status, 'imported-unverified');
  const importedCheckpoint = JSON.parse(fs.readFileSync(imported.file, 'utf8'));
  assert.equal(importedCheckpoint.status, 'unverified');
  assert.equal(importedCheckpoint.goal, 'Old work');
  assert.match(importedCheckpoint.notes, /Imported from .*current-work\.md; not reverified/);
  assert.match(importedCheckpoint.notes, /An important decision\./, 'the note body survives in the checkpoint notes');
  assert.equal(fs.readFileSync(source, 'utf8'), recorded);
  const again = call(h, 'migrate', [{}]).value.result;
  assert.equal(again.status, 'already-imported', 'import is idempotent per note content');
  assert.equal(again.file, imported.file);

  fs.writeFileSync(source, `${recorded}Extra line.\n`);
  const changed = call(h, 'migrate', [{}]).value.result;
  assert.equal(changed.status, 'imported-unverified');
  assert.notEqual(changed.file, imported.file, 'changed content is a new legacy note, not an update');
  const all = call(h, 'list', [{ cwd, all: true }]).value.result;
  assert.equal(all.projects.length, 1);
  assert.equal(all.projects[0].tasks.length, 3, 'the --project mapping and both content variants imported');

  fs.writeFileSync(source, `Project: ${cwd}\nGoal: abs\n`);
  assert.equal(call(h, 'migrate', [{}]).value.result.status, 'imported-unverified', 'an absolute Project label is used directly');
  fs.writeFileSync(source, 'Project: win (C:\\\\Users\\\\nebi)\nGoal: w\n');
  assert.equal(call(h, 'migrate', [{}]).value.result.status, 'unassigned', 'a Windows path label is not importable on POSIX');
});

test('the CLI validates arguments, reads JSON stdin for save and honours the harness session env', () => {
  const h = home('cli');
  const cwd = path.join(h, 'p');
  fs.mkdirSync(cwd);

  const help = cli(h, ['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node context\.mjs show\|list\|save\|select\|migrate/);

  for (const args of [['frobnicate'], ['show', '--bogus'], ['show', '--cwd'], ['show', '--session=abc']]) {
    const r = cli(h, args);
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /Unknown (command|or incomplete argument)/, JSON.stringify(args));
  }

  const badJson = cli(h, ['save', '--cwd', cwd, '--task', 't'], 'not json{');
  assert.equal(badJson.status, 1);
  assert.ok(badJson.stderr.length > 0);
  const empty = cli(h, ['save', '--cwd', cwd, '--task', 't'], '');
  assert.equal(empty.status, 1, 'empty stdin is not valid JSON');

  const saved = cli(h, ['save', '--cwd', cwd, '--task', 't'], JSON.stringify(checkpoint('cli goal')));
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.value.checkpoint.goal, 'cli goal');

  const withClaude = cli(h, ['show', '--cwd', cwd], '', { CLAUDE_SESSION_ID: 'env-session' });
  assert.equal(withClaude.status, 0, withClaude.stderr);
  assert.equal(withClaude.value.sessionKey, sessionKey('claude', 'env-session'), 'the claude harness reads CLAUDE_SESSION_ID');
  const withCodex = cli(h, ['show', '--cwd', cwd], '', { CODEX_THREAD_ID: 'codex-thread' });
  assert.equal(withCodex.status, 0, withCodex.stderr);
  assert.equal(withCodex.value.sessionKey, null, 'CODEX_THREAD_ID is ignored by the claude harness');

  const raw = fs.readFileSync(saved.value.file, 'utf8');
  const stale = cli(h, ['save', '--cwd', cwd, '--task', 't'], JSON.stringify(checkpoint('stale', 'wrong-revision')));
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /changed since it was read/);
  assert.equal(fs.readFileSync(saved.value.file, 'utf8'), raw, 'a CLI-level stale save leaves the checkpoint alone');
});
