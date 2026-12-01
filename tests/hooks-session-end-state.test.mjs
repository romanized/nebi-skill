import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'nebi-session-end-'));
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

const TARGET = 'claude-home/hooks/session-end-state.mjs';

// Same bootstrap as tests/hooks.test.mjs: fake os.homedir() before the module
// import so every path the hook derives (ledgers, beacons, context store)
// lands inside the disposable home. Returns the raw spawn result so tests can
// assert on stderr and the exit code instead of assuming them.
function run(home, input, { env = {}, cwd, raw = false } = {}) {
  const target = pathToFileURL(path.join(root, TARGET)).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: raw ? input : JSON.stringify(input),
    encoding: 'utf8',
    cwd,
    env: { ...process.env, TE_SIDECALL: '', NEBI_EVAL: '', ...env },
  });
}

const ledgers = (home) => path.join(home, '.claude', 'nebi', 'ledgers');
const beacons = (home) => path.join(home, '.claude', 'nebi', 'beacons');
const beaconPath = (home, id) => path.join(beacons(home), `${id}.json`);
const DAY = 24 * 60 * 60 * 1000;

function writeLedger(home, name, ageDays) {
  mkdirSync(ledgers(home), { recursive: true });
  const file = path.join(ledgers(home), name);
  writeFileSync(file, '{}\n');
  const when = new Date(Date.now() - ageDays * DAY);
  utimesSync(file, when, when);
  return file;
}

const hookBeacon = (sessionId) => JSON.stringify({ version: 2, writer: 'hook', sessionId, kind: 'done', updatedAt: Date.now() });

// A instant stub git so observe() never depends on the real git's latency
// (a slow identity lookup makes observe throw and skips pruning — see the
// no-git test below).
let fastGitPath = null;
function fastGit() {
  if (fastGitPath) return fastGitPath;
  const bin = path.join(fixtureRoot, 'fast-git-bin');
  mkdirSync(bin, { recursive: true });
  const git = path.join(bin, 'git');
  writeFileSync(git, '#!/usr/bin/env sh\ncase "$4" in\n  --show-toplevel) printf "%s\\n%s\\n" "$2" "$2/.git"; exit 0 ;;\n  --abbrev-ref) echo main; exit 0 ;;\nesac\nexit 1\n');
  chmodSync(git, 0o755);
  fastGitPath = `${bin}${path.delimiter}${process.env.PATH}`;
  return fastGitPath;
}

function workdir(home, name = 'work') {
  const cwd = path.join(home, name);
  // The stub git resolves <cwd>/.git as the common dir, so it must exist.
  mkdirSync(path.join(cwd, '.git'), { recursive: true });
  return cwd;
}

function latestObservation(home) {
  const projects = path.join(home, '.agents', 'nebi', 'projects');
  const sessions = path.join(projects, readdirSync(projects)[0], 'sessions');
  return JSON.parse(readFileSync(path.join(sessions, readdirSync(sessions)[0]), 'utf8'));
}

test('session end prunes only .jsonl ledgers older than 7 days and survives bad entries', { skip: process.platform === 'win32' }, () => {
  const home = path.join(fixtureRoot, 'prune');
  const cwd = workdir(home);
  const old = writeLedger(home, 'old.jsonl', 8);
  const old2 = writeLedger(home, 'z-old.jsonl', 30);
  const fresh = writeLedger(home, 'six-days.jsonl', 6);
  const recent = writeLedger(home, 'recent.jsonl', 0);
  const txt = writeLedger(home, 'notes.txt', 30); // not a ledger: never touched
  // A directory named like a ledger: stat succeeds, rm fails, the per-entry
  // catch must keep the loop going.
  const badDir = path.join(ledgers(home), 'a-bad.jsonl');
  mkdirSync(badDir);
  const longAgo = new Date(Date.now() - 9 * DAY);
  utimesSync(badDir, longAgo, longAgo);

  const result = run(home, { cwd, session_id: 'prune' }, { env: { PATH: fastGit() } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(old), false, 'an 8-day-old ledger is pruned');
  assert.equal(existsSync(old2), false, 'one bad entry must not stop pruning the rest');
  assert.equal(existsSync(fresh), true, '6 days old is still within the window');
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(txt), true, 'non-.jsonl files are left alone');
  assert.equal(existsSync(badDir), true, 'the undeletable entry itself survives');
  assert.deepEqual(readdirSync(ledgers(home)).sort(),
    ['a-bad.jsonl', 'notes.txt', 'recent.jsonl', 'six-days.jsonl'].sort());
});

test('session end without a ledgers directory is a clean no-op', { skip: process.platform === 'win32' }, () => {
  const home = path.join(fixtureRoot, 'no-ledgers');
  const cwd = workdir(home);
  const result = run(home, { cwd, session_id: 'fresh' }, { env: { PATH: fastGit() } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(ledgers(home)), false, 'no ledgers directory is created');
});

test('session end prunes ledgers even without a session id and records no observation', () => {
  const home = path.join(fixtureRoot, 'no-session');
  const cwd = workdir(home);
  const old = writeLedger(home, 'old.jsonl', 10);
  const result = run(home, { cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(old), false, 'pruning sits outside the session guard');
  assert.equal(existsSync(path.join(home, '.agents')), false, 'no observation without a session id');
});

test('an eval run (NEBI_EVAL=1) records nothing, keeps the hook beacon, but still prunes ledgers', () => {
  const home = path.join(fixtureRoot, 'eval');
  const cwd = workdir(home);
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, 'eval-1'), hookBeacon('eval-1'));
  const old = writeLedger(home, 'old.jsonl', 10);
  const result = run(home, { cwd, session_id: 'eval-1' }, { env: { NEBI_EVAL: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(beaconPath(home, 'eval-1')), true, 'eval runs leave the hook beacon for the mod');
  assert.equal(existsSync(old), false, 'pruning still runs');
  assert.equal(existsSync(path.join(home, '.agents')), false, 'no observation is recorded');
});

test('a plugin sidecall (TE_SIDECALL=1) records nothing but still prunes ledgers', () => {
  const home = path.join(fixtureRoot, 'sidecall');
  const cwd = workdir(home);
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, 'side'), hookBeacon('side'));
  const old = writeLedger(home, 'old.jsonl', 10);
  const result = run(home, { cwd, session_id: 'side' }, { env: { TE_SIDECALL: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(beaconPath(home, 'side')), true, 'a sidecall removes no beacon');
  assert.equal(existsSync(old), false, 'pruning still runs');
  assert.equal(existsSync(path.join(home, '.agents')), false, 'no observation is recorded');
});

test('malformed stdin exits 0 with a stderr note, prunes old ledgers and writes nothing else', () => {
  const home = path.join(fixtureRoot, 'malformed');
  const cwd = workdir(home);
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, 'bad-stdin'), hookBeacon('bad-stdin'));
  const old = writeLedger(home, 'old.jsonl', 10);
  for (const payload of ['not json{', '']) {
    const result = run(home, payload, { raw: true });
    assert.equal(result.status, 0, `payload ${JSON.stringify(payload)} must not fail shutdown: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Nebi context snapshot skipped:/);
  }
  assert.equal(existsSync(old), false, 'pruning still runs when the payload cannot be read');
  assert.equal(existsSync(beaconPath(home, 'bad-stdin')), true, 'no beacon was removed');
  assert.equal(existsSync(path.join(home, '.agents')), false, 'no observation was written');
});

test('a null stdin payload is caught like malformed JSON and exits 0', () => {
  const home = path.join(fixtureRoot, 'null-payload');
  const cwd = workdir(home);
  const result = run(home, 'null', { raw: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Nebi context snapshot skipped:/);
  assert.equal(existsSync(path.join(home, '.agents')), false);
});

test('a non-object stdin payload prunes ledgers but records no observation', () => {
  const home = path.join(fixtureRoot, 'array-payload');
  const cwd = workdir(home);
  const old = writeLedger(home, 'old.jsonl', 10);
  const result = run(home, '[1,2]', { raw: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(path.join(home, '.agents')), false);
});

test('an unsafe or non-string session id never touches beacon files', { skip: process.platform === 'win32' }, () => {
  const home = path.join(fixtureRoot, 'unsafe');
  const cwd = workdir(home);
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, '.._evil'), hookBeacon('.._evil'));
  writeFileSync(beaconPath(home, '123'), hookBeacon('123'));
  writeFileSync(beaconPath(home, 'no-writer'), JSON.stringify({ version: 2, kind: 'done' }));
  for (const session_id of ['../evil', 123, 'no-writer']) {
    const result = run(home, { cwd, session_id }, { env: { PATH: fastGit() } });
    assert.equal(result.status, 0, `${JSON.stringify(session_id)}: ${result.stderr}`);
  }
  assert.equal(existsSync(beaconPath(home, '.._evil')), true,
    'a path-traversal id is refused before any file access');
  assert.equal(existsSync(beaconPath(home, '123')), true, 'a non-string id is refused');
  assert.equal(existsSync(beaconPath(home, 'no-writer')), true, 'only writer "hook" is deletable');
  // Sanity: the same home with a safe id still deletes its own hook beacon.
  writeFileSync(beaconPath(home, 'safe'), hookBeacon('safe'));
  assert.equal(run(home, { cwd, session_id: 'safe' }, { env: { PATH: fastGit() } }).status, 0);
  assert.equal(existsSync(beaconPath(home, 'safe')), false);
});

test('a corrupt beacon file is left in place and does not fail the hook', { skip: process.platform === 'win32' }, () => {
  const home = path.join(fixtureRoot, 'corrupt-beacon');
  const cwd = workdir(home);
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, 'corrupt'), '{not json');
  const result = run(home, { cwd, session_id: 'corrupt' }, { env: { PATH: fastGit() } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(beaconPath(home, 'corrupt'), 'utf8'), '{not json', 'an unreadable beacon survives');
  assert.equal(latestObservation(home).event, 'end', 'the observation still ran');
});

test('a failed project identification still exits 0, removes the hook beacon, and still prunes', () => {
  const home = path.join(fixtureRoot, 'no-git');
  const cwd = workdir(home);
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, 'nogit'), hookBeacon('nogit'));
  const old = writeLedger(home, 'old.jsonl', 10);
  const emptyBin = path.join(home, 'empty-bin');
  mkdirSync(emptyBin);
  // No git on PATH: identify() throws, the outer catch keeps shutdown alive.
  const result = run(home, { cwd, session_id: 'nogit' }, { env: { PATH: emptyBin } });
  assert.equal(result.status, 0, `SessionEnd must never fail shutdown: ${result.stderr}`);
  assert.match(result.stderr, /Nebi context snapshot skipped: Could not identify the project reliably/);
  assert.equal(existsSync(beaconPath(home, 'nogit')), false, 'beacon cleanup runs before the observation');
  assert.equal(existsSync(old), false, 'pruning runs even when the observation throws');
  assert.equal(existsSync(path.join(home, '.agents')), false, 'no partial observation was written');
});

test('session end without a cwd observes the process working directory', { skip: process.platform === 'win32' }, () => {
  const home = path.join(fixtureRoot, 'cwd-fallback');
  const project = path.join(home, 'work', 'fallback-project');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(beacons(home), { recursive: true });
  writeFileSync(beaconPath(home, 'nocwd'), hookBeacon('nocwd'));
  const result = run(home, { session_id: 'nocwd' }, { cwd: project, env: { PATH: fastGit() } });
  assert.equal(result.status, 0, result.stderr);
  const projects = path.join(home, '.agents', 'nebi', 'projects');
  const projectDir = path.join(projects, readdirSync(projects)[0]);
  assert.equal(JSON.parse(readFileSync(path.join(projectDir, 'project.json'), 'utf8')).name, 'fallback-project');
  const observation = latestObservation(home);
  assert.equal(observation.event, 'end');
  assert.equal(observation.harness, 'claude');
  assert.equal(observation.checkout, realpathSync.native(path.resolve(project)), 'cwd fell back to process.cwd()');
  assert.equal(existsSync(beaconPath(home, 'nocwd')), false);
});
