// Structural checks that the doctrine and the live skill surfaces agree with
// the deployed routing: Codex and codex-browser are parked, the chrome-devtools
// MCP runs in the project's agent Chrome, and the core's claims match what
// deploy.mjs actually writes. These are structural checks, not model behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** The part of a Markdown file between two `## ` headings (to = null: EOF). */
function section(md, from, to = null) {
  const start = md.indexOf(`## ${from}`);
  assert.notEqual(start, -1, `missing section "${from}"`);
  const rest = md.slice(start);
  const end = to === null ? rest.length : rest.indexOf(`## ${to}`);
  assert.notEqual(end, -1, `missing section "${to}" after "${from}"`);
  return rest.slice(0, end);
}

const catalog = read('claude-home/skills/nebi-tools/references/catalog.md');
const installed = section(catalog, 'Installed', 'Raycast');
const saved = section(catalog, 'Saved, not installed', 'Declined');
const declined = section(catalog, 'Declined');

test('catalog does not list the parked codex-browser as installed, but keeps the record as declined', () => {
  assert.doesNotMatch(installed, /codex-browser/);
  assert.match(declined, /codex-browser/);
  assert.match(declined, /parked/);
});

test('catalog describes the chrome-devtools MCP as the agent-Chrome registration, not a temporary Chrome', () => {
  assert.match(installed, /chrome-devtools MCP \|[^|]*agent Chrome/);
  assert.doesNotMatch(installed, /temporary Chrome/);
  // The --autoConnect offer contradicts the agent-Chrome route: declined, not saved.
  assert.doesNotMatch(saved, /autoConnect/);
  assert.match(declined, /autoConnect/);
});

test('catalog reverse-engineering row matches the reverse-engineering kit', () => {
  const row = installed.split('\n').find((line) => line.includes('REA plugin'));
  assert.ok(row, 'REA row missing from the installed table');
  assert.match(row, /REA plugin 7\.1\.0/);
  assert.match(row, /rea-games 1\.2\.1/);
  assert.match(row, /--scope local/);
  assert.match(row, /JDK 25/);
  assert.doesNotMatch(row, /7\.0\.0|rea-games 1\.2\.0|needs Ghidra \+ JDK 21/);
});

test('the parked codex-browser master carries a parked banner and no stale session-start claim', () => {
  const raw = read('claude-home/skills/codex-browser/SKILL.md');
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(fm, 'missing frontmatter');
  assert.match(fm[1], /^description: "PARKED while Codex is parked/m);
  const body = raw.slice(fm[0].length);
  assert.match(body, /\*\*Parked while Codex is parked\*\*/);
  assert.doesNotMatch(body, /even while Codex is parked/);
  assert.doesNotMatch(body, /session-start Browser line/);
  const triggers = read('claude-home/skills/codex-browser/evals/triggers.md');
  assert.match(triggers, /Revival-only while Codex is parked/);
  const corpus = JSON.parse(read('claude-home/skills/codex-browser/evals/evals.json'));
  assert.match(corpus.note ?? '', /Revival-only/);
});

test('live routing files point logged-in account work at the agent Chrome, not codex-browser', () => {
  const tikhub = read('claude-home/skills/tikhub/SKILL.md');
  assert.match(tikhub, /agent Chrome/);
  assert.doesNotMatch(tikhub, /account work \(codex-browser\)/);
  const contract = read('mods/CONTRACT.md');
  assert.doesNotMatch(contract, /falls back to codex-browser/);
  for (const rel of ['claude-home/skills/nebi-tools/evals/triggers.md', 'claude-home/skills/tikhub/evals/triggers.md']) {
    const md = read(rel);
    assert.doesNotMatch(md, /\(codex-browser, account work\)/, rel);
    assert.match(md, /agent Chrome via chrome-devtools/, rel);
  }
});

test('nebi-sessions gives the runnable Claude Code context command', () => {
  const md = read('claude-home/skills/nebi-sessions/SKILL.md');
  assert.match(md, /`node ~\/\.claude\/nebi\/context\.mjs show --cwd <directory> --session <id>` in Claude Code/);
});

test('nebi-maintenance resolves the parked-Codex conflict between its sync rules', () => {
  const md = read('claude-home/skills/nebi-maintenance/SKILL.md');
  const bullet = md.split('\n').find((line) => line.includes('models-and-effort.md') && line.includes('in the same change'));
  assert.ok(bullet, 'bindings bullet missing');
  assert.match(bullet, /parked/, 'the both-cores bullet must yield to the parked rule');
});

const BINDINGS = 'claude-home/skills/nebi-orchestration/references/models-and-effort.md';

test('the bindings table names a mechanism deploy.mjs actually writes', () => {
  const core = read('claude-home/CLAUDE.md');
  assert.doesNotMatch(core + read(BINDINGS), /`model: opus`/, 'deploy never writes a settings model key');
  assert.match(read(BINDINGS), /CLAUDE_CODE_SUBAGENT_MODEL/);
  const deploy = read('deploy.mjs');
  assert.match(deploy, /CLAUDE_CODE_SUBAGENT_MODEL: 'opus'/);
  assert.doesNotMatch(deploy, /^\s*model: /m, 'DOCTRINE_SETTINGS must not pin the session model');
});

test('CLAUDE.md states one Fable/Mythos permission rule, yields to the credit ask-first, and points at the dispatch detail', () => {
  const core = read('claude-home/CLAUDE.md');
  assert.doesNotMatch(core, /§5's order/);
  assert.match(core, /on an account where it bills usage credits, ask me first/);
  const mythos = core.split('\n').find((line) => line.startsWith('Mythos over Fable:'));
  assert.ok(mythos);
  assert.match(mythos, /ask-first rule above still wins on an account that bills usage credits/, 'standing permission must yield to the ask-first credit rule');
  assert.match(mythos, /never a swarm of Mythos agents/);
  assert.match(mythos, /`claude -p --model <id> --effort <level>`/, 'the core shows the call: without it five of six answers left the model out (2026-12-21)');
  assert.match(mythos, /nebi-orchestration has the id/);
  assert.match(read(BINDINGS), /claude-mythos-\d/);
  assert.match(read(BINDINGS), /--strict-mcp-config/, 'the access probe must not load every connector');
});

test('.gitignore keeps the parked Codex skill copy out of commits but not the tracked hooks dir', () => {
  const ignore = (rel) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: root, encoding: 'utf8' });
  assert.equal(ignore('.agents/skills/local-cruft/SKILL.md').status, 0, '.agents/ must be ignored');
  assert.equal(ignore('.githooks/local-cruft').status, 1, '.githooks/ is the tracked leak-guard hooks dir');
});

/** Plain `key: value` frontmatter of an agent file. */
function agentFrontmatter(name) {
  const raw = read(`claude-home/agents/${name}.md`);
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(fm, `${name}: missing frontmatter`);
  return Object.fromEntries(fm[1].split(/\r?\n/).map((line) => line.match(/^([A-Za-z]+):\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
}

test('the lean agents carry the guarantees the bindings reference relies on: read-only scout and checker skip CLAUDE.md, all three stop at a turn cap', () => {
  const bindings = read(BINDINGS);
  assert.match(bindings, /Scout and checker skip CLAUDE\.md/);
  assert.match(bindings, /The lean agents stop at a turn cap/);
  for (const name of ['nebi-scout', 'nebi-checker']) {
    const fm = agentFrontmatter(name);
    assert.equal(fm.omitClaudeMd, 'true', `${name} must skip CLAUDE.md`);
    const tools = fm.tools.split(/,\s*/);
    for (const writer of ['Bash', 'Edit', 'Write', 'Agent', 'Skill']) assert.ok(!tools.includes(writer), `${name} is read-only but lists ${writer}`);
    assert.ok(fm.effort, `${name} sets its own default effort`);
  }
  assert.equal(agentFrontmatter('nebi-builder').omitClaudeMd, undefined, 'the builder loads CLAUDE.md');
  for (const name of ['nebi-scout', 'nebi-checker', 'nebi-builder']) {
    const fm = agentFrontmatter(name);
    assert.ok(Number(fm.maxTurns) > 0, `${name} needs a turn cap`);
    const tools = fm.tools.split(/,\s*/);
    assert.ok(!tools.includes('Agent'), `${name} is a terminal worker and must not spawn agents`);
    assert.ok(!tools.some((tool) => tool.startsWith('mcp__')), `${name} stays lean: no connector tools`);
  }
});

test('the CI line in CLAUDE.md §6 names the hook and break-glass the actions guard actually uses', () => {
  const core = read('claude-home/CLAUDE.md');
  assert.match(core, /`actions-guard` hook enforces its pace; only I lift a block, from my own terminal \(`actions-budget\.mjs --break-glass <owner\/repo>`\)/);
  const guard = read('claude-home/hooks/actions-guard.mjs');
  assert.match(guard, /actions-break-glass\.json/);
  assert.match(read('claude-home/nebi/actions-budget.mjs'), /has\('--break-glass'\)/);
  assert.match(read('claude-home/nebi/actions-budget.mjs'), /export const RESERVE_FRACTION = 0\.1;/);
});

test('CLAUDE.md §3 delegates the reply format to the Nebi output style, and deploy keeps that style on', () => {
  const core = read('claude-home/CLAUDE.md');
  assert.match(section(core, '3. Talk to me clearly', '3b.'), /the Nebi output style holds the rest of the reply format/);
  const style = read('claude-home/output-styles/nebi.md');
  assert.match(style, /^name: Nebi$/m);
  for (const line of ['`✅ Done — ', '`⏳ Working — ', '`❓ Need you — ']) assert.ok(style.includes(line), `style lost ${line}`);
  for (const rule of ['**Every ask explains itself.**', '**Answer first.**', 'Anything longer goes in a page']) assert.ok(style.includes(rule), `style lost ${rule}`);
  assert.match(read('deploy.mjs'), /settings\.outputStyle = 'Nebi';/);
});
