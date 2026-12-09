import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkMessage } from '../scripts/commit-verified.mjs';

test('a commit needs a non-empty Verified: line', () => {
  assert.equal(checkMessage('Fix the reaper\n\nVerified: node --test tests/reaper.test.mjs, 26/26\n'), null);
  assert.equal(checkMessage('Docs only\n\nVerified: none, prose change read back\n'), null);
  assert.match(checkMessage('Fix the reaper\n\nTests pass.\n'), /missing/);
  assert.match(checkMessage('Fix the reaper\n\nVerified:\n'), /empty/);
  assert.match(checkMessage('Fix\n# Verified: in a comment does not count\n'), /missing/);
});

test('merges, fixups and reverts are exempt', () => {
  for (const subject of ['Merge branch \'x\'', 'fixup! Fix the reaper', 'squash! Fix', 'Revert "Fix the reaper"']) {
    assert.equal(checkMessage(`${subject}\n`), null, subject);
  }
});

test('the commit-msg hook is wired to the checker', () => {
  const hook = fs.readFileSync(new URL('../.githooks/commit-msg', import.meta.url), 'utf8');
  assert.match(hook, /scripts\/commit-verified\.mjs/);
  // NTFS has no exec bit, so Windows reports mode & 0o111 as 0 for every file.
  if (process.platform !== 'win32') assert.ok(fs.statSync(new URL('../.githooks/commit-msg', import.meta.url)).mode & 0o111, 'hook must be executable');
});
