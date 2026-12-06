// deploy-stamp.mjs — which commit is live in ~/.claude. deploy.mjs writes
// ~/.claude/nebi/DEPLOYED (commit, branch, dirty flag) after a verified copy;
// session start in the nebi-skill repo reads it and says in one line when the
// live files came from a dirty tree or a commit other than master's HEAD.
// Before this stamp, Dec 4-6 changes ran live for days without a commit
// (Mythos review 2026-12-06, R2 "silent actuators").
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const STAMP_FILE = 'DEPLOYED';

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 1500, env: { ...process.env, LC_ALL: 'C' } });
  // trimEnd, not trim: porcelain status lines start with a meaningful space.
  return result.status === 0 ? result.stdout.trimEnd() : null;
}

/** The repo's HEAD, branch and uncommitted paths, or null outside a git checkout. */
export function repoStamp(repoDir) {
  const commit = git(repoDir, ['rev-parse', 'HEAD']);
  if (!commit) return null;
  const status = git(repoDir, ['status', '--porcelain', '--untracked-files=normal']) ?? '';
  const changed = status ? status.split('\n').map(line => line.slice(3)) : [];
  return { commit, branch: git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'unknown', dirty: changed.length > 0, changed };
}

/** The warning deploy prints for a dirty tree (it never fails the deploy), or null when clean. */
export function dirtyWarning(stamp) {
  if (!stamp?.dirty) return null;
  const shown = stamp.changed.slice(0, 5).join(', ');
  const more = stamp.changed.length > 5 ? ` and ${stamp.changed.length - 5} more` : '';
  const count = `${stamp.changed.length} path${stamp.changed.length === 1 ? '' : 's'}`;
  return `WARNING: deploying uncommitted work (${count}: ${shown}${more}). Live files will not match any commit; commit, then redeploy.`;
}

export function writeStamp(nebiDir, stamp, now = new Date()) {
  const record = { commit: stamp.commit, branch: stamp.branch, dirty: stamp.dirty, changed: stamp.changed.length, deployedAt: now.toISOString() };
  fs.mkdirSync(nebiDir, { recursive: true });
  fs.writeFileSync(path.join(nebiDir, STAMP_FILE), JSON.stringify(record, null, 2) + '\n');
  return record;
}

export function readStamp(nebiDir) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(nebiDir, STAMP_FILE), 'utf8'));
    return typeof record?.commit === 'string' && /^[0-9a-f]{7,64}$/.test(record.commit) ? record : null;
  } catch {
    return null;
  }
}

/**
 * One session-start line when live ~/.claude may not match master, else null.
 * checkout is any worktree of the nebi-skill repo; master is read from its refs.
 */
export function driftLine(checkout, nebiDir, deployCommand = 'node deploy.mjs') {
  const stamp = readStamp(nebiDir);
  if (!stamp) return `Deploy stamp: ${path.join(nebiDir, STAMP_FILE)} is missing or unreadable, so the commit live in ~/.claude is unknown; the next ${deployCommand} from master writes it.`;
  const master = git(checkout, ['rev-parse', '--verify', '-q', 'refs/heads/master']);
  const short = sha => sha.slice(0, 7);
  const when = typeof stamp.deployedAt === 'string' ? ` on ${stamp.deployedAt.slice(0, 10)}` : '';
  const parts = [];
  if (stamp.dirty) parts.push(`was deployed from a dirty tree (${stamp.changed ?? 'some'} uncommitted paths on ${stamp.branch ?? 'unknown branch'})`);
  if (master && master !== stamp.commit) {
    const counts = git(checkout, ['rev-list', '--left-right', '--count', `${stamp.commit}...${master}`]);
    const [notOnMaster, behind] = counts ? counts.split(/\s+/).map(Number) : [];
    const commits = n => `${n} commit${n === 1 ? '' : 's'}`;
    const detail = counts ? `${commits(behind)} behind master${notOnMaster ? `, ${commits(notOnMaster)} not on master` : ''}` : 'a commit this repo does not have';
    parts.push(`runs ${short(stamp.commit)}, ${detail} (${short(master)})`);
  }
  if (!parts.length) return null;
  return `Deploy drift: live ~/.claude ${parts.join(' and ')}${when}. Check what is live before trusting it; deploy from a clean master to settle it.`;
}
