import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ciCommand, decide } from '../claude-home/hooks/actions-guard.mjs';

const HOOK = fileURLToPath(new URL('../claude-home/hooks/actions-guard.mjs', import.meta.url));
const NOW = new Date('2026-12-10T12:00:00Z');

const pace = (verdict, over = {}) => ({
  month: '2026-12', at: NOW.getTime() - 60000, verdict, used: 1500, quota: 3000, paceLine: 870, reserve: 300, dailyBudget: 60, daysLeft: 22, ...over,
});

// Injected clock, verdict and visibility; `calls` records what the guard touched.
const deps = ({ verdict = 'OK', record = pace(verdict), isPrivate = true, slug = 'nebi/shop' } = {}) => {
  const calls = { refresh: 0, visibility: 0 };
  return {
    calls,
    now: NOW,
    readPace: () => record,
    remoteSlug: () => slug,
    visibility: () => { calls.visibility++; return isPrivate; },
    refreshPace: () => { calls.refresh++; },
  };
};
const bash = (command, extra = {}) => ({ tool_name: 'Bash', cwd: '/work/shop', tool_input: { command }, ...extra });

test('recognises the commands that start CI, and ignores the rest', () => {
  for (const [cmd, kind] of [
    ['git push', 'git push'],
    ['git push -u origin feature', 'git push'],
    ['git add . && git commit -m x && git push origin main', 'git push'],
    ['git -C /work/other push', 'git push'],
    ['gh pr create --draft --title x', 'gh pr create'],
    ['gh pr ready 12', 'gh pr ready'],
    ['gh workflow run ci.yml', 'gh workflow run'],
    ['gh run rerun 99 --failed', 'gh run rerun'],
    ['NEBI_X=1 sudo git push', 'git push'],
  ]) assert.equal(ciCommand(cmd, '/work/shop')?.kind, kind, cmd);
  for (const cmd of [
    'git status', 'git pull', 'git commit -m "git push later"', 'git push --dry-run', 'git push -n',
    'gh pr view 3', 'gh pr list', 'gh run list', 'echo git push', 'grep -rn "gh pr create" docs',
    "git commit -F - <<'EOF'\nthen git push\nEOF\ngit status",
  ]) assert.equal(ciCommand(cmd, '/work/shop'), null, cmd);
});

test('follows cd, git -C and --repo to the target', () => {
  // path.resolve gives the native form (D:\\work\\api on Windows), so compare against the same.
  assert.equal(ciCommand('cd ../api && git push', '/work/shop').cwd, path.resolve('/work/api'));
  assert.equal(ciCommand('git -C /srv/site push', '/work/shop').cwd, path.resolve('/srv/site'));
  assert.equal(ciCommand('gh pr create -R nebi/shop', '/x').repo, 'nebi/shop');
  assert.equal(ciCommand('gh workflow run ci.yml --repo=nebi/api', '/x').repo, 'nebi/api');
});

test('OK stays silent and never looks up the repo', () => {
  const d = deps({ verdict: 'OK' });
  assert.equal(decide(bash('git push'), d), null);
  assert.equal(d.calls.visibility, 0);
  assert.equal(d.calls.refresh, 0);
});

test('SLOW allows with the facts and the cheap-push advice', () => {
  const out = decide(bash('git push'), deps({ verdict: 'SLOW' }));
  const h = out.hookSpecificOutput;
  assert.equal(h.hookEventName, 'PreToolUse');
  assert.equal(h.permissionDecision, undefined);
  assert.match(h.additionalContext, /1500 of 3000 used/);
  assert.match(h.additionalContext, /60 min\/day left for the 22 days/);
  assert.match(h.additionalContext, /Verify locally first, batch commits into one push, keep PRs as drafts, avoid re-runs/);
});

test('STOP denies with the facts and names the break-glass', () => {
  const out = decide(bash('gh pr create --draft'), deps({ verdict: 'STOP', record: pace('STOP', { used: 2800 }) }));
  const h = out.hookSpecificOutput;
  assert.equal(h.permissionDecision, 'deny');
  assert.match(h.permissionDecisionReason, /2800 of 3000 used/);
  assert.match(h.permissionDecisionReason, /ask Nebi/);
  assert.match(h.permissionDecisionReason, /NEBI_ACTIONS_BREAK_GLASS=1/);
});

test('break-glass in the command line lets a STOP through', () => {
  assert.equal(decide(bash('NEBI_ACTIONS_BREAK_GLASS=1 git push'), deps({ verdict: 'STOP' })), null);
  assert.equal(decide(bash('cd x && NEBI_ACTIONS_BREAK_GLASS=1 git push'), deps({ verdict: 'STOP' })), null);
  // Only the exact assignment counts.
  assert.ok(decide(bash('NEBI_ACTIONS_BREAK_GLASS=10 git push'), deps({ verdict: 'STOP' })));
  assert.ok(decide(bash('git push # NEBI_ACTIONS_BREAK_GLASS=0'), deps({ verdict: 'STOP' })));
});

test('public and unknown repos are skipped', () => {
  assert.equal(decide(bash('git push'), deps({ verdict: 'STOP', isPrivate: false })), null);
  assert.equal(decide(bash('git push'), deps({ verdict: 'STOP', isPrivate: null })), null);
  assert.equal(decide(bash('git push'), deps({ verdict: 'STOP', slug: null })), null);
});

test('commands that do not start CI are ignored, as are other tools', () => {
  const d = deps({ verdict: 'STOP' });
  assert.equal(decide(bash('git status && npm test'), d), null);
  assert.equal(decide({ tool_name: 'Edit', tool_input: { command: 'git push' } }, d), null);
  assert.equal(decide(bash('git push --dry-run'), d), null);
  assert.equal(d.calls.visibility, 0);
});

test('a stale verdict is used and refreshed; a missing or other-month one is silent and refreshed', () => {
  const stale = deps({ verdict: 'STOP', record: pace('STOP', { at: NOW.getTime() - 25 * 60000 }) });
  assert.equal(decide(bash('git push'), stale).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(stale.calls.refresh, 1);

  const fresh = deps({ verdict: 'STOP' });
  decide(bash('git push'), fresh);
  assert.equal(fresh.calls.refresh, 0);

  for (const record of [null, pace('STOP', { month: '2026-11' })]) {
    const d = deps({ record });
    assert.equal(decide(bash('git push'), d), null);
    assert.equal(d.calls.refresh, 1);
  }
});

test('any internal error allows, silently', () => {
  const boom = { ...deps({ verdict: 'STOP' }), remoteSlug: () => { throw new Error('no git'); } };
  assert.equal(decide(bash('git push'), boom), null);
  assert.equal(decide(bash('git push'), { ...deps(), readPace: () => { throw new Error('bad file'); } }), null);
  assert.equal(decide(null, deps()), null);
  assert.equal(decide({ tool_name: 'Bash', tool_input: { command: 42 } }, deps()), null);
});

// The process itself: real stdin, a fake state folder, a real git repo with a GitHub-looking remote.
test('as a hook process: denies on STOP in a private repo, is silent on bad input', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-actions-guard-')));
  try {
    const state = path.join(dir, 'state');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(state);
    fs.mkdirSync(repo);
    const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('remote', 'add', 'origin', 'https://github.com/nebi/shop.git');
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    fs.writeFileSync(path.join(state, 'actions-pace.json'), JSON.stringify(pace('STOP', { month, at: now.getTime() })));
    fs.writeFileSync(path.join(state, 'actions-repo-visibility.json'), JSON.stringify({ 'nebi/shop': { private: true, at: now.getTime() } }));
    const run = (input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, NEBI_STATE_DIR: state } });

    const denied = run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git push' } }));
    assert.equal(denied.status, 0, denied.stderr);
    assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const glass = run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'NEBI_ACTIONS_BREAK_GLASS=1 git push' } }));
    assert.equal(glass.status, 0);
    assert.equal(glass.stdout, '');

    fs.writeFileSync(path.join(state, 'actions-repo-visibility.json'), JSON.stringify({ 'nebi/shop': { private: false, at: now.getTime() } }));
    assert.equal(run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git push' } })).stdout, '');

    const junk = run('not json');
    assert.equal(junk.status, 0);
    assert.equal(junk.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
