import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// hookc skips a hook when none of its triggers match, so a broken entry silently turns a guard off.
const toml = fs.readFileSync(new URL('../claude-home/hookc.toml', import.meta.url), 'utf8');

function sections(text) {
  const out = {};
  let current = null;
  for (const line of text.split('\n')) {
    const header = line.match(/^\[([^\]]+)\]\s*$/);
    if (header) out[(current = header[1])] = [];
    else if (current && line.trim() && !line.trim().startsWith('#')) out[current].push(line.trim());
  }
  return out;
}

test('hookc.toml gates exactly the PreToolUse hooks deploy.mjs wraps (actions-guard twice: Bash and the file tools)', () => {
  assert.deepEqual(Object.keys(sections(toml)).sort(), ['actions-guard', 'actions-guard-files', 'kill-guard', 'steer-channel']);
});

test('no hookc entry has an empty tool list or no trigger', () => {
  for (const [name, lines] of Object.entries(sections(toml))) {
    const tools = lines.find((l) => l.startsWith('tools'));
    assert.ok(tools && !/tools\s*=\s*\[\s*\]/.test(tools), `${name}: tools = [] passes hookc validation but skips every call`);
    assert.ok(lines.some((l) => /^(regex|contains)\s*=\s*\[\s*\S/.test(l)), `${name}: no trigger`);
    assert.ok(lines.some((l) => l === 'event = "PreToolUse"'), `${name}: wrong event`);
  }
});

test('the Bash guards gate on the command field', () => {
  const s = sections(toml);
  for (const name of ['kill-guard', 'actions-guard']) {
    assert.ok(s[name].includes('field = "command"'), name);
    assert.ok(s[name].includes('tools = ["Bash"]'), name);
  }
});

// Superset: whenever a hook would act, its hookc gate must let it run.
// Each hook's own first check is pinned below; change one and this file fails until hookc.toml follows.
import { skillFrom } from '../claude-home/nebi/skill-usage.mjs';
import { mayKill } from '../claude-home/hooks/kill-guard.mjs';
import { decide } from '../claude-home/hooks/actions-guard.mjs';

function entries(text) {
  const out = {};
  for (const [name, lines] of Object.entries(sections(text))) {
    const entry = { tools: [], field: null, regex: [], contains: [] };
    for (const line of lines) {
      const [key, ...rest] = line.split('=');
      const value = JSON.parse(rest.join('=').trim());
      entry[key.trim()] = value;
    }
    out[name] = { ...entry, regex: entry.regex.map((r) => new RegExp(r)) };
  }
  return out;
}

const GATES = entries(toml);

/** hookc's decision as documented: unknown tool skips; a missing field is "unsure" and runs. */
function gateRuns(name, payload) {
  const gate = GATES[name];
  if (!gate.tools.includes(payload.tool_name)) return false;
  const value = payload.tool_input?.[gate.field];
  if (typeof value !== 'string') return true;
  return gate.regex.some((r) => r.test(value)) || gate.contains.some((c) => value.includes(c));
}

const ACTIONS_FIRST = /\b(git|gh)\b|break-glass|actions-(pace|repo-visibility)/;
const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('guard first checks are the ones hookc.toml was derived from', () => {
  assert.ok(read('claude-home/hooks/kill-guard.mjs').includes("return /\\b(pkill|pgrep|killall|osascript)\\b/.test(bare) || (/\\bkill\\b/.test(bare) && /\\bps\\b|\\s-1(?![\\w.])/.test(bare));"),
    'kill-guard first check (mayKill) changed: update claude-home/hookc.toml [kill-guard], then this pin');
  assert.ok(read('claude-home/hooks/actions-guard.mjs').includes('!/\\b(git|gh)\\b|break-glass|actions-(pace|repo-visibility)/.test(command)'),
    'actions-guard first check changed: update claude-home/hookc.toml [actions-guard], then this pin');
  assert.ok(read('claude-home/hooks/steer-channel.mjs').includes("const CHROME = 'mcp__claude-in-chrome__';"),
    'steer-channel browser guard changed: update claude-home/hookc.toml [steer-channel], then this pin');
});

const COMMANDS = [
  'pkill -f foo', 'pkill foo -f', '\\pkill -9 x', '/usr/bin/pkill x', 'p"kill" -f x', "p'k'ill x", 'sudo killall Chrome',
  'pgrep -f node | xargs kill', 'osascript -e \'do shell script "pkill x"\'', 'timeout 5 pkill x', 'echo pkill',
  'git push origin main', 'cd repo && git status', 'gh pr create --draft', 'GIT_DIR=x git log', 'ls -la', 'npm test',
  'node --test tests/', 'cat README.md', 'digit gitter', 'kill 123',
  'node actions-budget.mjs --break-glass a/b', 'echo x > ~/.agents/nebi/state/actions-break-glass.json',
  'kill -9 -1', 'k"il"l -9 -1', "ps aux | grep -i claude | awk '{print $2}' | xargs kill -9", "kill $(ps -axo pid,comm | awk '/node/{print $1}')",
  'echo {} > ~/.agents/nebi/state/actions-pace.json', 'cp x ~/.agents/nebi/state/actions-repo-visibility.json',
  'tools/ci_local.sh; git merge --ff-only feat', 'npm test | tail -3 && gh pr merge 4',
];

test('the Bash guard gates run on every command their hooks act on', () => {
  for (const command of COMMANDS) {
    const payload = { tool_name: 'Bash', tool_input: { command } };
    if (mayKill(command)) assert.ok(gateRuns('kill-guard', payload), `kill-guard skipped: ${command}`);
    if (ACTIONS_FIRST.test(command)) assert.ok(gateRuns('actions-guard', payload), `actions-guard skipped: ${command}`);
  }
});

test('the steer-channel gate runs on every skill load and browser call the hook handles', () => {
  const payloads = [
    { tool_name: 'Skill', tool_input: { skill: 'nebi-tools' } },
    { tool_name: 'Bash', tool_input: { command: 'cat ~/.claude/skills/tikhub/SKILL.md' } },
    { tool_name: 'Bash', tool_input: { command: 'sed -n 1,40p /Users/x/.claude/skills/a/SKILL.md' } },
    { tool_name: 'Read', tool_input: { file_path: '/Users/x/.claude/skills/a/SKILL.md' } },
    { tool_name: 'Read', tool_input: { file_path: '/Users/x/.agents/skills-project-packs/eval-hooks/SKILL.md' } },
    { tool_name: 'Read', tool_input: { file_path: '~/.claude/plugins/cache/m/p/1.0.0/skills/b/SKILL.md' } },
    { tool_name: 'Read', tool_input: { file_path: 'C:\\Users\\x\\.claude\\skills\\c\\SKILL.md' } },
    { tool_name: 'Bash', tool_input: { command: 'cat ~/.agents/skills-project-packs/eval-hooks/SKILL.md' } },
    { tool_name: 'mcp__claude-in-chrome__select_browser', tool_input: { deviceId: 'x' } },
    { tool_name: 'mcp__claude-in-chrome__switch_browser', tool_input: {} },
  ];
  // Read loads are counted offline from transcripts (skill-usage.mjs scanReads), so the live path ignores them.
  assert.deepEqual(payloads.filter((payload) => payload.tool_name === 'Read' && skillFrom(payload)), [], 'the hook must not act on Read');
  assert.ok(!GATES['steer-channel'].tools.includes('Read'), 'Read must not reach steer-channel: it would start Node on every Read');
  for (const payload of payloads) {
    const browser = /^mcp__claude-in-chrome__(select|switch)_browser$/.test(payload.tool_name);
    if (skillFrom(payload) || browser) assert.ok(gateRuns('steer-channel', payload), `steer-channel skipped: ${JSON.stringify(payload)}`);
  }
});

test('the file-tool gate runs on every write the actions guard denies, and skips ordinary files', () => {
  const gate = GATES['actions-guard-files'];
  assert.equal(gate.field, 'file_path');
  assert.deepEqual(gate.tools, ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
  const state = '~/.agents/nebi/state';
  const payloads = [
    ...['actions-break-glass.json', 'actions-pace.json', 'actions-repo-visibility.json'].flatMap((name) => [
      { tool_name: 'Write', tool_input: { file_path: `${state}/${name}`, content: '{}' } },
      { tool_name: 'Edit', tool_input: { file_path: `${state}/${name}`, old_string: 'a', new_string: 'b' } },
      { tool_name: 'MultiEdit', tool_input: { file_path: `${state}/${name}`, edits: [] } },
      { tool_name: 'NotebookEdit', tool_input: { notebook_path: `${state}/${name}` } },
    ]),
  ];
  // The guard compares against the real state folder; a NEBI_STATE_DIR from the caller would move it.
  const saved = process.env.NEBI_STATE_DIR;
  delete process.env.NEBI_STATE_DIR;
  try {
    for (const payload of payloads) {
      assert.equal(decide(payload)?.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(payload));
      assert.ok(gateRuns('actions-guard-files', payload), `actions-guard-files skipped: ${JSON.stringify(payload)}`);
    }
  } finally {
    if (saved !== undefined) process.env.NEBI_STATE_DIR = saved;
  }
  assert.equal(gateRuns('actions-guard-files', { tool_name: 'Write', tool_input: { file_path: '/work/shop/src/app.ts' } }), false);
  assert.equal(gateRuns('actions-guard-files', { tool_name: 'Read', tool_input: { file_path: `${state}/actions-pace.json` } }), false);
});
