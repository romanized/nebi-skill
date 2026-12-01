import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installLeakGuard } from '../scripts/install-leak-guard.mjs';

const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-leak-guard-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

let n = 0;
function repo({ hook = true, git = true } = {}) {
  const dir = path.join(temp, `r${n++}`);
  fs.mkdirSync(dir);
  if (git) spawnSync('git', ['init', '-q', dir]);
  if (hook) {
    fs.mkdirSync(path.join(dir, '.githooks'));
    fs.writeFileSync(path.join(dir, '.githooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
  }
  return dir;
}
const hooksPath = dir => spawnSync('git', ['-C', dir, 'config', '--local', 'core.hooksPath'], { encoding: 'utf8' }).stdout.trim();

test('sets core.hooksPath to .githooks once, prints one line, then stays quiet', () => {
  const dir = repo();
  assert.equal(hooksPath(dir), '');
  const line = installLeakGuard(dir);
  assert.match(line, /core\.hooksPath to \.githooks/);
  assert.equal(hooksPath(dir), '.githooks');
  assert.equal(installLeakGuard(dir), null, 'a second run changes nothing and prints nothing');
});

test('leaves an existing hooksPath alone', () => {
  const dir = repo();
  spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', 'my-hooks']);
  assert.equal(installLeakGuard(dir), null);
  assert.equal(hooksPath(dir), 'my-hooks');
});

test('does nothing without the hook file or outside a git work tree', () => {
  const bare = repo({ hook: false });
  assert.equal(installLeakGuard(bare), null);
  assert.equal(hooksPath(bare), '');
  const notGit = repo({ git: false });
  assert.equal(installLeakGuard(notGit), null);
});
