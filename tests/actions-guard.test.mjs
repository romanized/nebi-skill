import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ciCommand, decide, touchesBreakGlass } from '../claude-home/hooks/actions-guard.mjs';

const HOOK = fileURLToPath(new URL('../claude-home/hooks/actions-guard.mjs', import.meta.url));
const NOW = new Date('2026-12-10T12:00:00Z');

const pace = (verdict, over = {}) => ({
  month: '2026-12', at: NOW.getTime() - 60000, verdict, used: 1500, quota: 3000, paceLine: 870, reserve: 300, dailyBudget: 60, daysLeft: 22, ...over,
});

// Injected clock, verdict and visibility; `calls` records what the guard touched.
const deps = ({ verdict = 'OK', record = pace(verdict), isPrivate = true, slug = 'nebi/shop', glass = false } = {}) => {
  const calls = { refresh: 0, visibility: 0 };
  return {
    calls,
    now: NOW,
    readPace: () => record,
    remoteSlug: () => slug,
    visibility: () => { calls.visibility++; return isPrivate; },
    refreshPace: () => { calls.refresh++; },
    breakGlass: () => glass,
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

test('STOP denies with the facts, asks for a report, and gives the agent no bypass of its own', () => {
  const out = decide(bash('gh pr create --draft'), deps({ verdict: 'STOP', record: pace('STOP', { used: 2800 }) }));
  const h = out.hookSpecificOutput;
  assert.equal(h.permissionDecision, 'deny');
  assert.match(h.permissionDecisionReason, /2800 of 3000 used/);
  assert.match(h.permissionDecisionReason, /report that the push is waiting on the CI budget/);
  assert.match(h.permissionDecisionReason, /actions-budget\.mjs --break-glass nebi\/shop` in a terminal/);
  // Works headless too: nothing asks for an approval nobody can give, and no inline switch is offered.
  assert.doesNotMatch(h.permissionDecisionReason, /ask Nebi|approves|NEBI_ACTIONS_BREAK_GLASS/);
});

test('only a break-glass Nebi opened lets a STOP through; the old inline switch does nothing', () => {
  assert.equal(decide(bash('git push'), deps({ verdict: 'STOP', glass: true })), null);
  assert.ok(decide(bash('NEBI_ACTIONS_BREAK_GLASS=1 git push'), deps({ verdict: 'STOP' })));
  assert.ok(decide(bash('cd x && NEBI_ACTIONS_BREAK_GLASS=1 git push'), deps({ verdict: 'STOP' })));
});

test('an agent cannot open or forge the break-glass, whatever the verdict', () => {
  for (const command of [
    'node ~/.claude/nebi/actions-budget.mjs --break-glass nebi/shop',
    'script -q /dev/null node actions-budget.mjs --break-glass nebi/shop',
    `echo '{"nebi/shop":"2026-12-10"}' > ~/.agents/nebi/state/actions-break-glass.json`,
  ]) {
    const out = decide(bash(command), deps({ verdict: 'OK' }));
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', command);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /only Nebi opens the CI break-glass/);
  }
  assert.equal(decide(bash('node actions-budget.mjs --brief'), deps({ verdict: 'STOP' })), null);
  // Writing about it is fine: a commit message, a quoted note, a heredoc body.
  for (const prose of [
    'git commit -m "only actions-budget.mjs --break-glass <owner/repo> lifts a STOP"',
    "cat > note.md <<'EOF'\nNebi runs actions-budget.mjs --break-glass nebi/shop; agents never touch actions-break-glass.json\nEOF",
  ]) assert.equal(decide(bash(prose), deps({ verdict: 'OK' })), null, prose);
});

test('public and unknown repos are skipped', () => {
  assert.equal(decide(bash('git push'), deps({ verdict: 'STOP', isPrivate: false })), null);
  // Unknown visibility passes under SLOW; under STOP it waits (see the g1-5 test below).
  assert.equal(decide(bash('git push'), deps({ verdict: 'SLOW', isPrivate: null })), null);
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

    const inline = run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'NEBI_ACTIONS_BREAK_GLASS=1 git push' } }));
    assert.equal(JSON.parse(inline.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // An old day's break-glass is ignored; today's lets the push through.
    fs.writeFileSync(path.join(state, 'actions-break-glass.json'), JSON.stringify({ 'nebi/shop': '2020-01-01' }));
    assert.equal(JSON.parse(run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git push' } })).stdout).hookSpecificOutput.permissionDecision, 'deny');
    fs.writeFileSync(path.join(state, 'actions-break-glass.json'), JSON.stringify({ 'Nebi/Shop': now.toISOString().slice(0, 10) }));
    const glass = run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git push' } }));
    assert.equal(glass.status, 0);
    assert.equal(glass.stdout, '');
    fs.rmSync(path.join(state, 'actions-break-glass.json'));

    fs.writeFileSync(path.join(state, 'actions-repo-visibility.json'), JSON.stringify({ 'nebi/shop': { private: false, at: now.getTime() } }));
    assert.equal(run(JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git push' } })).stdout, '');

    const junk = run('not json');
    assert.equal(junk.status, 0);
    assert.equal(junk.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CI commands behind wrappers and shells, and the gh forms that also start runs, are seen (g1-1)', () => {
  const api = 'gh api (starts CI)';
  for (const [cmd, kind] of [
    ['timeout 120 git push origin main', 'git push'],
    ['nice git push', 'git push'],
    ['caffeinate git push', 'git push'],
    ['bash -c "git push"', 'git push'],
    ['eval "git push"', 'git push'],
    ['xargs -n1 git push', 'git push'],
    ['echo "$(git push 2>&1)"', 'git push'],
    ['gh pr merge 12 --squash', 'gh pr merge'],
    ['gh pr reopen 3', 'gh pr reopen'],
    ['gh pr update-branch 3', 'gh pr update-branch'],
    ['gh api repos/o/r/actions/workflows/ci.yml/dispatches -X POST', api],
    ['gh api -f ref=main repos/o/r/actions/workflows/ci.yml/dispatches', api],
    ['gh api --method=POST repos/o/r/actions/runs/9/rerun', api],
    ['gh api -XPOST repos/o/r/actions/runs/9/rerun-failed-jobs', api],
    ['gh api -X PUT repos/o/r/pulls/4/merge', api],
  ]) assert.equal(ciCommand(cmd, '/work/shop')?.kind, kind, cmd);
  assert.equal(ciCommand('gh api repos/o/r/actions/workflows/ci.yml/dispatches -X POST', '/x').repo, 'o/r');
  assert.equal(ciCommand('bash -c "cd ../api && git push"', '/work/shop').cwd, path.resolve('/work/api'));
  for (const cmd of [
    'gh api repos/o/r/pulls/4/merge', // a GET only asks whether it is merged
    'gh api repos/o/r/actions/runs',
    'gh api -X POST repos/o/r/issues -f title=x',
    `python3 -c 'print("git push")'`,
    'echo "bash -c git push"',
    'timeout 30 git status',
  ]) assert.equal(ciCommand(cmd, '/work/shop'), null, cmd);
});

test('reading the state files or searching for the flag passes; writing them is denied (g1-3, g5-10)', () => {
  const saved = process.env.NEBI_STATE_DIR;
  delete process.env.NEBI_STATE_DIR;
  try {
    const state = '~/.agents/nebi/state';
    for (const command of [
      'grep -c -- "--break-glass" claude-home/nebi/actions-budget.mjs',
      "grep -c -- '--break-glass' claude-home/nebi/actions-budget.mjs",
      'grep -rn -- --break-glass claude-home',
      'rg -n -- --break-glass claude-home',
      'git grep -n -e --break-glass',
      `cat ${state}/actions-break-glass.json`,
      `ls ${state} | grep actions-break-glass`,
      'git diff -- claude-home/nebi/actions-break-glass.md',
      `cp ${state}/actions-pace.json /tmp/pace-copy.json`,
      'echo "{}" > /tmp/fixture/actions-pace.json', // a fixture in another folder is not the state file
      `jq .verdict ${state}/actions-pace.json`,
      'echo "{}" > "$STATE/actions-pace.json"', // a folder known only at run time: a fixture, not the state file
    ]) assert.equal(decide(bash(command), deps({ verdict: 'OK' })), null, command);
    for (const command of [
      `tee ${state}/actions-break-glass.json`,
      `cp /tmp/x ${state}/actions-break-glass.json`,
      'echo "{}" > "$STATE/actions-break-glass.json"',
      'B=actions-budget.mjs; node $B --break-glass nebi/shop',
      'grep -q x f && node actions-budget.mjs --break-glass nebi/shop',
    ]) {
      const out = decide(bash(command), deps({ verdict: 'OK' }));
      assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', command);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /only Nebi opens the CI break-glass/);
    }
    for (const command of [
      `echo '{}' > ${state}/actions-pace.json`,
      `echo '{}' >> $HOME/.agents/nebi/state/actions-repo-visibility.json`,
      `cp /tmp/actions-pace.json ${state}/`,
      `cd ${state} && rm actions-pace.json`,
      `mv ${state}/actions-repo-visibility.json /tmp/gone.json`,
      `sed -i '' 's/STOP/OK/' ${state}/actions-pace.json`,
    ]) {
      const out = decide(bash(command), deps({ verdict: 'OK' }));
      assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', command);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /written only by actions-budget\.mjs.*For a test fixture, write to a temp folder/);
    }
    assert.equal(touchesBreakGlass('rm actions-pace.json', path.join(os.homedir(), '.agents', 'nebi', 'state')), 'state');
    assert.equal(touchesBreakGlass('rm actions-break-glass.json', path.join(os.homedir(), '.agents', 'nebi', 'state')), 'break-glass');
    assert.equal(touchesBreakGlass('rm actions-pace.json', '/work/shop'), false);
  } finally {
    if (saved !== undefined) process.env.NEBI_STATE_DIR = saved;
  }
});

test('the file tools cannot write the state files either (g1-4)', () => {
  const saved = process.env.NEBI_STATE_DIR;
  delete process.env.NEBI_STATE_DIR;
  try {
    const state = path.join(os.homedir(), '.agents', 'nebi', 'state');
    for (const [tool_name, tool_input] of [
      ['Write', { file_path: path.join(state, 'actions-break-glass.json'), content: '{}' }],
      ['Edit', { file_path: path.join(state, 'actions-pace.json'), old_string: 'STOP', new_string: 'OK' }],
      ['MultiEdit', { file_path: '~/.agents/nebi/state/actions-repo-visibility.json', edits: [] }],
      ['NotebookEdit', { notebook_path: path.join(state, 'actions-break-glass.json') }],
    ]) {
      const out = decide({ tool_name, tool_input, cwd: '/work/shop' }, deps({ verdict: 'OK' }));
      assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', tool_name);
      const isGlass = /break-glass/.test(tool_input.file_path ?? tool_input.notebook_path);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, isGlass ? /only Nebi opens the CI break-glass/ : /written only by actions-budget\.mjs/);
    }
    for (const [tool_name, tool_input] of [
      ['Write', { file_path: '/work/shop/notes/break-glass.md', content: 'x' }],
      ['Write', { file_path: path.join(state, 'current-work.json'), content: '{}' }],
      ['Write', { file_path: '/tmp/fixture/actions-pace.json', content: '{}' }],
      ['Read', { file_path: path.join(state, 'actions-break-glass.json') }],
      ['Write', {}],
    ]) assert.equal(decide({ tool_name, tool_input, cwd: '/work/shop' }, deps({ verdict: 'STOP' })), null, JSON.stringify(tool_input));
  } finally {
    if (saved !== undefined) process.env.NEBI_STATE_DIR = saved;
  }
});

test('STOP with unknown visibility waits instead of guessing; a break-glass still passes (g1-5)', () => {
  const out = decide(bash('git push'), deps({ verdict: 'STOP', isPrivate: null }));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /GitHub did not answer whether it is/);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Retry in a minute/);
  // Guard item 5: it still says how Nebi lifts it.
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Nebi can allow pushes to nebi\/shop for today by running `node ~\/\.claude\/nebi\/actions-budget\.mjs --break-glass nebi\/shop` in a terminal/);
  assert.equal(decide(bash('git push'), deps({ verdict: 'STOP', isPrivate: null, glass: true })), null);
  assert.equal(decide(bash('git push'), deps({ verdict: 'SLOW', isPrivate: null })), null);
});

const reasonOf = (command) => decide(bash(command), deps({ verdict: 'OK' }))?.hookSpecificOutput ?? {};

test('a merge or push chained behind an unread check is denied, with the gated form (g3-3, g4-13, g7-9)', () => {
  for (const [command, why] of [
    // 2026-12-01: an ff-merge chained after a background ci_local, main moved while CI read FAILED.
    ['tools/ci_local.sh > /tmp/ci_local.log 2>&1 & sleep 240; git merge --ff-only look-5', /runs in the background/],
    ['tools/ci_local.sh; git merge --ff-only feat', /joined to "tools\/ci_local\.sh" by ";"/],
    // 2026-12-04: main fast-forwarded in the same command that read ci_local's output.
    ['tail -30 /tmp/ci_local.log; git -C ../main merge --ff-only acfac1ff', /only reads the CI result/],
    ['npm test 2>&1 | tail -5 && git push origin main', /"npm test" is piped into "tail -5"/],
    ['npm test\ngit push', /by a new line/],
    ['node scripts/verify.mjs || true; gh pr merge 12 --squash', /"\|\|" after "node scripts\/verify\.mjs"/],
    ['bash -c "npm test; git push"', /joined to "npm test" by ";"/],
    ['out=$(npm test 2>&1 | tail -3); echo "$out"; git push', /"npm test" runs inside \$\( … \)/],
    ['cd web && pnpm vitest run; git push', /joined to "pnpm vitest run" by ";"/],
    ['npm test && git commit -m x; git push', /joined to "npm test" by ";"/],
    // 2026-12-20, 2026-12-21: MeiMei's runner, which the guard did not know.
    ['lune run tests -- heroes/ 2>&1 | tail -1 && git push', /"lune run tests -- heroes\/" is piped into "tail -1"/],
    // Printing the status gates nothing.
    ['npm test | tail -3; echo "exit $?"; git push', /"npm test" is piped into "tail -3"/],
    // The runner behind an option that takes a value.
    ['npm --prefix app test | tail -3 && git push', /is piped into "tail -3"/],
    ['pnpm --filter web test; git push', /by ";"/],
    ['uv run pytest -q; git push', /joined to "uv run pytest -q" by ";"/],
    ['uv run --with pytest-xdist pytest -q | tail -1 && git push', /is piped into "tail -1"/],
  ]) {
    const h = reasonOf(command);
    assert.equal(h.permissionDecision, 'deny', command);
    assert.match(h.permissionDecisionReason, why, command);
    assert.match(h.permissionDecisionReason, /Gate it: `.+`\. Or run the check alone, read its result, then run the git step\./, command);
  }
  assert.match(reasonOf('tools/ci_local.sh; git merge --ff-only feat').permissionDecisionReason, /Gate it: `tools\/ci_local\.sh && git merge --ff-only feat`/);
  assert.match(reasonOf('npm test 2>&1 | tail -5 && git push').permissionDecisionReason, /Gate it: `set -o pipefail; npm test \| tail -5 && git push`/);
});

test('a commit whose "&&" gate a pipe undoes is denied: the note let false "Verified:" lines through', () => {
  for (const command of [
    // 2026-12-04: a commit after a test command whose grep exited 0 with 1 of 591 failing.
    'npm test 2>&1 | grep -E "Test Files|Tests " && git add -A && git commit -m "591/591"',
    // 2026-12-21: "Verified: 170/170" while the run said 169 passed, 1 failed.
    'lune run tests -- heroes/ | tail -1 && git commit -m "Verified: 170/170"',
    // A commit message that names the status is not a read of it.
    'npm test | tail -1 && git commit -m "fix $? handling"',
  ]) {
    const h = reasonOf(command);
    assert.equal(h.permissionDecision, 'deny', command);
    assert.match(h.permissionDecisionReason, /claim passing tests that had failed/, command);
    assert.match(h.permissionDecisionReason, /Gate it: `set -o pipefail; /, command);
  }
});

test('package-manager and uv options that take a value do not hide the runner or invent one', () => {
  // pnpm's -w stands alone (--workspace-root); npm's -w names a workspace.
  for (const command of ['pnpm -w test; git push', 'pnpm -w run ci; git push', 'npm -w app test; git push',
    'uv run -p 3.12 pytest; git push', 'uv run --env-file .env pytest; git push', 'uv run --package core pytest; git push']) {
    assert.equal(reasonOf(command).permissionDecision, 'deny', command);
  }
});

test('any other ungated commit gets a note: never a deny, never an allow (g4-13)', () => {
  for (const command of [
    // The grep of the saved log is a gate of its own, so the pipe alone is no reason to block.
    'npm test 2>&1 | tee /tmp/t.log && grep -q "fail 0" /tmp/t.log && git commit -m x',
    'node --test tests/ 2>&1 | grep -c "^ok"; git commit -am "all green"',
    '(npm test | tail -1) && git commit -m x',
    'node scripts/verify.mjs; git commit -m x',
  ]) {
    const h = reasonOf(command);
    assert.equal(h.hookEventName, 'PreToolUse', command);
    assert.equal(h.permissionDecision, undefined, command);
    assert.match(h.additionalContext, /this "git commit" ran whatever the check said/, command);
    assert.match(h.additionalContext, /Read the check's real result/, command);
  }
  // With a SLOW budget note for the same command, both lines arrive.
  const both = decide(bash('npm test | tail -3; git commit -m x; gh pr ready 12'), deps({ verdict: 'SLOW' })).hookSpecificOutput;
  assert.equal(both.permissionDecision, undefined);
  assert.match(both.additionalContext, /Running ahead of pace/);
  assert.match(both.additionalContext, /this "git commit" ran whatever the check said/);
});

test('gated checks, plain reads and git steps with no check never fire', () => {
  for (const command of [
    'npm test && git commit -m x',
    'npm test && git add -A && git commit -m x && git push',
    'npm test | tail',
    'npm test 2>&1 | tail -20',
    'cd x; git merge feat',
    'git fetch; git merge origin/main',
    'git commit -m "run npm test; git push when green"',
    "git commit -F - <<'EOF'\nnpm test | tail; git push\nEOF",
    'set -o pipefail; npm test | tail -5 && git push',
    'set -e; npm test; git push',
    'npm test || exit 1; git push',
    'npm test | grep -q " 0 failed" && git commit -m x && git push',
    'set -o pipefail; lune run tests | tail -1 && git commit -m x',
    'lune run tools/balance | tail -5 && git commit -m x',
    'npm test > /tmp/t.log 2>&1; [ $? -eq 0 ] && git push',
    'npm test; rc=$?; [ $rc -eq 0 ] && git push',
    'npm test > /tmp/t.log 2>&1; echo $? > /tmp/rc; [ "$(cat /tmp/rc)" = 0 ] && git push',
    "bash -eo pipefail -c 'npm test | tail -1 && git commit -m x'",
    "bash -ec 'npm test; git push'",
    'pnpm -w add -D vitest | tail -3 && git commit -m x',
    'npm -w test run build; git push',
    'uv run --with pytest python gen.py; git push',
    'if npm test; then git push; fi',
    'npm ci; git push',
    'npm run lint; git push',
    'npm test; git merge --abort',
    'npm test; git push --dry-run',
    'tools/ci_local.sh & pid=$!; wait $pid && git merge --ff-only feat',
    'grep -q "ALL PASS" /tmp/ci_local.log && git merge --ff-only feat',
    'cat tools/ci_local.sh; git push',
    'git add tools/ci_local.sh; git commit -m "ci_local: faster"; git push',
    '(cd web && npm test) && git push',
    'git push; npm test',
  ]) assert.equal(decide(bash(command), deps({ verdict: 'OK' })), null, command);
});

test('as a hook process: a failing gh falls back to the expired answer, and a pace record without numbers is ignored (g1-5, scripts-1)', { skip: process.platform === 'win32' ? 'needs a shell script named gh' : false }, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-actions-guard-')));
  try {
    const state = path.join(dir, 'state');
    const repo = path.join(dir, 'repo');
    const bin = path.join(dir, 'bin');
    for (const d of [state, repo, bin]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    spawnSync('git', ['-C', repo, 'init', '-q']);
    spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/nebi/shop.git']);
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const stop = pace('STOP', { month, at: now.getTime() });
    const writeState = (name, value) => fs.writeFileSync(path.join(state, name), JSON.stringify(value));
    const push = () => {
      const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({ tool_name: 'Bash', cwd: repo, tool_input: { command: 'git push' } }), encoding: 'utf8',
        env: { ...process.env, NEBI_STATE_DIR: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
    };
    writeState('actions-pace.json', stop);

    writeState('actions-repo-visibility.json', { 'nebi/shop': { private: true, at: 0 } });
    assert.match(push(), /on private repo nebi\/shop starts CI/, 'an expired "private" still denies');
    writeState('actions-repo-visibility.json', { 'nebi/shop': { private: false, at: 0 } });
    assert.equal(push(), '', 'an expired "public" still passes');
    writeState('actions-repo-visibility.json', {});
    assert.match(push(), /GitHub did not answer whether it is/, 'never seen: wait, do not guess');

    // A record a scoped or broken run could have left behind carries no usable numbers.
    writeState('actions-repo-visibility.json', { 'nebi/shop': { private: true, at: now.getTime() } });
    writeState('actions-pace.json', { month, at: now.getTime(), verdict: 'STOP', used: null, quota: 'abc' });
    assert.equal(push(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pace and visibility fixtures in a folder only known at run time pass; the break-glass file does not (guard item 4)', () => {
  const saved = process.env.NEBI_STATE_DIR;
  delete process.env.NEBI_STATE_DIR;
  try {
    for (const command of [
      `d=$(mktemp -d); echo '{}' > "$d/actions-pace.json"; NEBI_STATE_DIR=$d node claude-home/nebi/actions-budget.mjs --json`,
      'echo "{}" > "$d/actions-repo-visibility.json"',
      'cp fixture.json "$TMP/actions-pace.json"',
    ]) assert.equal(decide(bash(command), deps({ verdict: 'OK' })), null, command);
    for (const command of ['echo "{}" > "$d/actions-break-glass.json"', 'tee $X/actions-break-glass.json']) {
      assert.match(decide(bash(command), deps({ verdict: 'OK' }))?.hookSpecificOutput?.permissionDecisionReason ?? '', /only Nebi opens the CI break-glass/, command);
    }
  } finally {
    if (saved !== undefined) process.env.NEBI_STATE_DIR = saved;
  }
});

test('bash -c, sh -c and eval strings are read for the break-glass too (guard item 7)', () => {
  const saved = process.env.NEBI_STATE_DIR;
  delete process.env.NEBI_STATE_DIR;
  try {
    for (const command of [
      "bash -c 'echo {} > ~/.agents/nebi/state/actions-break-glass.json'",
      'bash -c "node ~/.claude/nebi/actions-budget.mjs --break-glass o/r"',
      'sh -c "node actions-budget.mjs --break-glass o/r"',
      "eval 'node actions-budget.mjs --break-glass o/r'",
    ]) {
      const out = decide(bash(command), deps({ verdict: 'OK' }));
      assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', command);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /only Nebi opens the CI break-glass/, command);
    }
    assert.match(decide(bash("sh -c 'echo {} > ~/.agents/nebi/state/actions-pace.json'"), deps({ verdict: 'OK' })).hookSpecificOutput.permissionDecisionReason, /written only by actions-budget\.mjs/);
    assert.equal(decide(bash('bash -c "echo --break-glass"'), deps({ verdict: 'OK' })), null);
  } finally {
    if (saved !== undefined) process.env.NEBI_STATE_DIR = saved;
  }
});

test('printing or searching for the flag passes; running it does not (guard item 9)', () => {
  for (const command of [
    'echo --break-glass',
    "printf '%s' --break-glass",
    'git log -S --break-glass',
    'git show HEAD -- x | grep -- --break-glass',
    "find . -name '*.mjs' -exec grep -l -- --break-glass {} +",
    "find . -name '*.mjs' -exec grep -l -- --break-glass {} \\;",
  ]) assert.equal(decide(bash(command), deps({ verdict: 'OK' })), null, command);
  for (const command of [
    'node ~/.claude/nebi/actions-budget.mjs --break-glass x/y',
    'node claude-home/nebi/actions-budget.mjs --break-glass=x/y',
    "find . -name actions-budget.mjs -exec node {} --break-glass x/y \\;",
    'echo ok && node actions-budget.mjs --break-glass x/y',
  ]) assert.match(decide(bash(command), deps({ verdict: 'OK' }))?.hookSpecificOutput?.permissionDecisionReason ?? '', /only Nebi opens the CI break-glass/, command);
});

test('a check gates a git step through && groups and through pipes in other pipelines (guard item 1)', () => {
  for (const command of [
    'npm test && { git add -A; git commit -m x; git push; }',
    'npm test && ( git add -A; git commit -m x; git push )',
    '{ npm test; } && git push',
    'npm test && git diff --stat | tail -1 && git push',
    '(cd web && npm test) && { git commit -m x; git push; }',
  ]) assert.equal(decide(bash(command), deps({ verdict: 'OK' })), null, command);
  // A group makes the reading less sure: an ungated step there gets a note, never a deny.
  for (const command of ['(npm test; git push)', '{ npm test; echo done; } && git push', '{ npm test | tail -3; } && git push', 'npm test; { git push; }']) {
    const h = reasonOf(command);
    assert.equal(h.permissionDecision, undefined, command);
    assert.match(h.additionalContext, /"git push" may run here whatever the check says/, command);
  }
  // With no group the plain shapes still deny.
  for (const command of ['npm test | tail -1 && git diff | cat && git push', 'npm test && git diff; git push', 'npm test || echo failed && git push']) {
    assert.equal(reasonOf(command).permissionDecision, 'deny', command);
  }
});
