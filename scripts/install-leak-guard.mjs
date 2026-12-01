// Turns on the repo's pre-commit leak guard (.githooks/pre-commit) for this clone.
// deploy.mjs calls it, so the guard cannot be forgotten on a new checkout.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Sets core.hooksPath to .githooks when the repo has the hook and no hooksPath is configured.
 * Idempotent: a repo that already has any hooksPath (ours or the owner's own) is left alone.
 * Returns the line to print when it changed something, else null.
 */
export function installLeakGuard(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, '.githooks', 'pre-commit'))) return null;
  const git = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  if (git('rev-parse', '--is-inside-work-tree').stdout.trim() !== 'true') return null;
  if (git('config', 'core.hooksPath').stdout.trim()) return null;
  if (git('config', 'core.hooksPath', '.githooks').status !== 0) return null;
  return 'Leak guard on: set git core.hooksPath to .githooks, so every commit here runs scripts/secret-guard.mjs.';
}
