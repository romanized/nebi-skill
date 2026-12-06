import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirtyWarning, driftLine, readStamp, repoStamp, writeStamp } from '../claude-home/nebi/deploy-stamp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-deploy-stamp-'));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A repo on master with two commits, returning both shas. */
function repo(name) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'one\n');
  git(dir, 'add', 'tracked.txt');
  git(dir, 'commit', '-q', '-m', 'one');
  const first = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'two');
  return { dir, first, second: git(dir, 'rev-parse', 'HEAD') };
}

test('repoStamp names HEAD, the branch and every uncommitted path exactly', () => {
  const { dir, second } = repo('stamp');
  assert.deepEqual(repoStamp(dir), { commit: second, branch: 'master', dirty: false, changed: [] });
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  const stamp = repoStamp(dir);
  assert.equal(stamp.dirty, true);
  // The first porcelain line starts with a space (" M"); trimming it would eat the path's first letter.
  assert.deepEqual(stamp.changed.sort(), ['new.txt', 'tracked.txt']);
  assert.match(dirtyWarning(stamp), /^WARNING: deploying uncommitted work \(2 paths: /);
  assert.equal(dirtyWarning({ ...stamp, dirty: false }), null);
  assert.equal(repoStamp(temp), null, 'outside a checkout');
});

test('driftLine: silent when live is master and clean; one line for a missing stamp, a dirty deploy or a lag', () => {
  const { dir, first, second } = repo('drift');
  const nebi = path.join(temp, 'drift-home', '.claude', 'nebi');
  assert.match(driftLine(dir, nebi), /^Deploy stamp: .*DEPLOYED is missing or unreadable/);
  writeStamp(nebi, { commit: second, branch: 'master', dirty: false, changed: [] });
  assert.equal(readStamp(nebi).commit, second);
  assert.equal(driftLine(dir, nebi), null);
  writeStamp(nebi, { commit: second, branch: 'master', dirty: true, changed: ['a', 'b'] }, new Date('2026-12-06T12:00:00Z'));
  assert.equal(driftLine(dir, nebi), 'Deploy drift: live ~/.claude was deployed from a dirty tree (2 uncommitted paths on master) on 2026-12-06. Check what is live before trusting it; deploy from a clean master to settle it.');
  writeStamp(nebi, { commit: first, branch: 'master', dirty: false, changed: [] });
  assert.match(driftLine(dir, nebi), new RegExp(`^Deploy drift: live ~/\\.claude runs ${first.slice(0, 7)}, 1 commit behind master \\(${second.slice(0, 7)}\\) on `));
  // A deploy from a feature branch: behind master and holding a commit master lacks.
  git(dir, 'checkout', '-q', '-b', 'feature', first);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'branch work');
  writeStamp(nebi, { commit: git(dir, 'rev-parse', 'HEAD'), branch: 'feature', dirty: false, changed: [] });
  assert.match(driftLine(dir, nebi), /, 1 commit behind master, 1 commit not on master \(/);
  writeStamp(nebi, { commit: 'f'.repeat(40), branch: 'gone', dirty: false, changed: [] });
  assert.match(driftLine(dir, nebi), /runs fffffff, a commit this repo does not have/);
  fs.writeFileSync(path.join(nebi, 'DEPLOYED'), '{"commit":"not a sha"}');
  assert.equal(readStamp(nebi), null);
});

test('deploy warns on a dirty tree, never fails on it, and stamps the commit and dirty flag', () => {
  const clone = path.join(temp, 'clone');
  fs.cpSync(REPO_ROOT, clone, { recursive: true, filter: source => path.basename(source) !== '.git' });
  const deploy = (home, args = []) => spawnSync(process.execPath, [path.join(clone, 'deploy.mjs'), ...args, '--home', home], { cwd: clone, encoding: 'utf8' });
  const stampOf = home => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'nebi', 'DEPLOYED'), 'utf8'));

  // No git: no stamp, and a stale one is removed so it cannot lie.
  const noGit = path.join(temp, 'home-nogit');
  fs.mkdirSync(path.join(noGit, '.claude', 'nebi'), { recursive: true });
  fs.writeFileSync(path.join(noGit, '.claude', 'nebi', 'DEPLOYED'), '{"commit":"abcdef1"}');
  const plain = deploy(noGit);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Not a git checkout: no ~\/\.claude\/nebi\/DEPLOYED stamp written\./);
  assert.equal(fs.existsSync(path.join(noGit, '.claude', 'nebi', 'DEPLOYED')), false);

  git(clone, 'init', '-q', '-b', 'master');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'snapshot');
  const head = git(clone, 'rev-parse', 'HEAD');
  const clean = path.join(temp, 'home-clean');
  const cleanRun = deploy(clean);
  assert.equal(cleanRun.status, 0, cleanRun.stderr);
  assert.doesNotMatch(cleanRun.stderr, /WARNING: deploying uncommitted work/);
  assert.match(cleanRun.stdout, new RegExp(`Stamped ~/\\.claude/nebi/DEPLOYED: ${head.slice(0, 7)} on master, clean\\.`));
  assert.deepEqual({ ...stampOf(clean), deployedAt: 'x' }, { commit: head, branch: 'master', dirty: false, changed: 0, deployedAt: 'x' });

  fs.appendFileSync(path.join(clone, 'README.md'), '\nlocal edit\n');
  const dirty = path.join(temp, 'home-dirty');
  const dirtyRun = deploy(dirty);
  assert.equal(dirtyRun.status, 0, dirtyRun.stderr);
  assert.match(dirtyRun.stderr, /WARNING: deploying uncommitted work \(1 path: README\.md\)/);
  assert.equal(stampOf(dirty).dirty, true);
  assert.equal(stampOf(dirty).changed, 1);

  // --check warns too but writes nothing, the stamp included.
  const checkHome = path.join(temp, 'home-check');
  const check = deploy(checkHome, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stderr, /WARNING: deploying uncommitted work/);
  assert.equal(fs.existsSync(path.join(checkHome, '.claude', 'nebi', 'DEPLOYED')), false);
});
