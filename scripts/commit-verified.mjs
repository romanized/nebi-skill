#!/usr/bin/env node
// commit-msg check for CLAUDE.md §6: a commit message carries a `Verified:` line naming the check and
// its result, or `Verified: none` with the reason. Merge, fixup!, squash! and revert commits are exempt.
// Wired by .githooks/commit-msg (enabled per clone with `git config core.hooksPath .githooks`).
// Usage: node scripts/commit-verified.mjs <message-file>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** null when the message is fine, else the reason it is not. */
export function checkMessage(message) {
  const lines = message.split(/\r?\n/).filter((line) => !line.startsWith('#'));
  const subject = lines.find((line) => line.trim()) ?? '';
  if (/^(Merge |fixup! |squash! |amend! |Revert ")/.test(subject)) return null;
  const verified = lines.find((line) => /^Verified:/.test(line));
  if (!verified) return 'missing a "Verified:" line (CLAUDE.md §6): name the check and its result, or "Verified: none" and why';
  if (!/^Verified:\s*\S{2,}/.test(verified)) return 'the "Verified:" line is empty: name the check and its result, or "none" and why';
  return null;
}

// realpath: import.meta.url is the real path, so a symlinked entry would otherwise run nothing.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const problem = checkMessage(fs.readFileSync(process.argv[2], 'utf8'));
  if (problem) {
    console.error(`commit-msg: ${problem}`);
    process.exit(1);
  }
}
