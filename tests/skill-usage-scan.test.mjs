import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installedSkills, projectsDirs, scanReads, skillFrom, skillFromReadPath } from '../claude-home/nebi/skill-usage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-04T12:00:00Z');
const DAY = 86400000;

const read = (id, file, ts, sessionId = 's1') => JSON.stringify({
  type: 'assistant', sessionId, timestamp: ts,
  message: { role: 'assistant', content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id, name: 'Read', input: { file_path: file } }] },
});

/** A home with ~/.claude/projects plus two profiles: one symlinks its projects there, one has its own. */
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-scan-'));
  const main = path.join(home, '.claude', 'projects', '-repo');
  fs.mkdirSync(path.join(main, 'sess-a', 'subagents'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-max2'), { recursive: true });
  fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(home, '.claude-max2', 'projects'));
  const team = path.join(home, '.claude-team', 'projects', '-other');
  fs.mkdirSync(team, { recursive: true });
  const recent = new Date(NOW - 2 * DAY).toISOString();
  fs.writeFileSync(path.join(main, 'a.jsonl'), [
    JSON.stringify({ type: 'user', sessionId: 's1', timestamp: recent, message: { content: 'read SKILL.md please' } }),
    read('t1', '/Users/x/.claude/skills/tikhub/SKILL.md', recent),
    read('t2', '/Users/x/.agents/skills-project-packs/eval-hooks/SKILL.md', recent),
    read('t3', '/repo/claude-home/skills/nebi-tools/SKILL.md', recent),
    read('t4', '/Users/x/.claude/skills/nebi-tools/references/catalog.md', recent),
    read('t5', '/Users/x/.claude/skills/old-one/SKILL.md', new Date(NOW - 90 * DAY).toISOString()),
    JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: recent, message: { content: [{ type: 'tool_use', id: 't6', name: 'Bash', input: { command: 'cat ~/.claude/skills/x/SKILL.md' } }] } }),
    '{not json SKILL.md "Read"',
  ].join('\n'));
  // A forked session copies t1 under the same tool-use id: one load, not two.
  fs.writeFileSync(path.join(main, 'sess-a', 'subagents', 'agent-1.jsonl'), [
    read('t1', '/Users/x/.claude/skills/tikhub/SKILL.md', recent, 's2'),
    read('t7', '/Users/x/.claude/skills/tikhub/SKILL.md', recent, 's2'),
  ].join('\n'));
  fs.writeFileSync(path.join(team, 'b.jsonl'), read('t8', 'C:\\Users\\x\\.claude\\skills\\earshot\\SKILL.md', recent, 's3'));
  // Untouched in the window: never read.
  const stale = path.join(main, 'stale.jsonl');
  fs.writeFileSync(stale, read('t9', '/Users/x/.claude/skills/stale-skill/SKILL.md', recent, 's4'));
  fs.utimesSync(stale, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
  return home;
}

test('the live path ignores Read; the scan path recognizes installed and parked SKILL.md reads only', () => {
  assert.equal(skillFrom({ tool_name: 'Read', tool_input: { file_path: '/Users/x/.claude/skills/a/SKILL.md' } }), null);
  assert.equal(skillFromReadPath('/Users/x/.claude/skills/a/SKILL.md'), 'a');
  assert.equal(skillFromReadPath('/Users/x/.agents/skills-project-packs/eval-hooks/SKILL.md'), 'eval-hooks');
  assert.equal(skillFromReadPath('~/.claude/plugins/cache/m/p/1.0.0/skills/b/SKILL.md'), 'p:b', 'a plugin skill keeps its plugin prefix');
  assert.equal(skillFromReadPath('/repo/claude-home/skills/nebi-tools/SKILL.md'), null);
  assert.equal(skillFromReadPath('/Users/x/.claude/skills/a/references/x.md'), null);
});

test('projectsDirs dedupes config folders that symlink to one projects dir', () => {
  const home = fixture();
  try {
    const dirs = projectsDirs(home);
    assert.equal(dirs.length, 2, dirs.join(', '));
    assert.ok(dirs.includes(fs.realpathSync(path.join(home, '.claude', 'projects'))));
    assert.ok(dirs.includes(fs.realpathSync(path.join(home, '.claude-team', 'projects'))));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('scanReads counts Read loads in the window once per tool-use id, across folders and subagent files', () => {
  const home = fixture();
  try {
    const { loads, files } = scanReads(NOW - 30 * DAY, projectsDirs(home));
    const sessions = Object.fromEntries([...loads].map(([name, row]) => [name, [...row.sessions].sort()]));
    assert.deepEqual(sessions, { tikhub: ['s1', 's2'], 'eval-hooks': ['s1'], earshot: ['s3'] });
    assert.equal(files, 3, 'the stale file is skipped by mtime');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the report adds scanned Read loads to logged loads and says which part came from the scan', () => {
  const home = fixture();
  try {
    const log = path.join(home, '.agents', 'nebi', 'skill-usage.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const ts = new Date().toISOString();
    fs.writeFileSync(log, `${JSON.stringify({ ts, harness: 'claude', skill: 'tikhub', session: 's1' })}\n${JSON.stringify({ ts, harness: 'claude', skill: 'nebi-tools', session: 's9' })}\n`);
    // The fixture's timestamps are relative to NOW; the CLI uses the real clock, so widen the window.
    const out = spawnSync(process.execPath, [path.join(root, 'claude-home', 'nebi', 'skill-usage.mjs'), '--days', '400'], {
      encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    assert.equal(out.status, 0, out.stderr);
    // s1 logged tikhub and also read it: counted once, as logged; s2 only read it.
    assert.match(out.stdout, /2 {2}tikhub {2}\(claude 1, codex 0, read 1 from scan/);
    assert.match(out.stdout, /1 {2}eval-hooks {2}\(claude 0, codex 0, read 1 from scan/);
    assert.match(out.stdout, /1 {2}nebi-tools {2}\(claude 1, codex 0, read 0 from scan/);
    assert.match(out.stdout, /Scan: \d+ transcripts .* in \d+\.\d s/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shell loops and globs are not skill names: $n, ${n}, $s and * return null', () => {
  const bash = (command) => skillFrom({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(bash('for s in a b; do head -5 ~/.claude/skills/$s/SKILL.md; done'), null);
  assert.equal(bash('cat ~/.claude/skills/${n}/SKILL.md'), null);
  assert.equal(bash('sed -n 1,20p ~/.claude/skills/*/SKILL.md'), null);
  assert.equal(bash('cat ~/.claude/skills/tikhub/SKILL.md'), 'tikhub');
  assert.equal(bash('cat ~/.claude/plugins/cache/mkt/remotion/4.0.545/skills/remotion-render/SKILL.md'), 'remotion:remotion-render');
  assert.equal(skillFromReadPath('/x/.claude/skills/$n/SKILL.md'), null);
  assert.equal(skillFromReadPath('/x/.claude/skills/*/SKILL.md'), null);
  assert.equal(skillFrom({ tool_name: 'Skill', tool_input: { skill: 'exa:search' } }), 'exa:search');
});

/** A home with ~/.claude/skills, one enabled and one disabled plugin, and a Codex-only skill. */
function pluginHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-usage-'));
  const skill = (dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: x\n---\n'); };
  const claude = path.join(home, '.claude');
  skill(path.join(claude, 'skills', 'tikhub'));
  skill(path.join(claude, 'skills', 'search'));
  const cache = path.join(claude, 'plugins', 'cache');
  skill(path.join(cache, 'mkt', 'exa', '3.4.1', 'skills', 'search'));
  skill(path.join(cache, 'mkt', 'mobbin', '1.5.0', 'skills', 'search'));
  skill(path.join(cache, 'mkt', 'off', '1.0.0', 'skills', 'quiet'));
  const user = (p) => [{ scope: 'user', installPath: p, version: path.basename(p) }];
  fs.writeFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'exa@mkt': user(path.join(cache, 'mkt', 'exa', '3.4.1')),
    'mobbin@mkt': [{ scope: 'project', projectPath: home, installPath: path.join(cache, 'mkt', 'mobbin', '1.5.0') }],
    'off@mkt': user(path.join(cache, 'mkt', 'off', '1.0.0')),
  } }));
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'exa@mkt': true, 'mobbin@mkt': true, 'off@mkt': false } }));
  skill(path.join(home, '.agents', 'skills', 'tikhub'));
  skill(path.join(home, '.agents', 'skills', 'codex-only'));
  return home;
}

test('installed = ~/.claude/skills plus enabled plugin skills as plugin:skill; ~/.agents/skills is Codex-only', () => {
  const home = pluginHome();
  try {
    const { claude, codexOnly } = installedSkills(home, path.join(home, '.claude'));
    assert.deepEqual([...claude].sort(), ['exa:search', 'mobbin:search', 'search', 'tikhub']);
    assert.deepEqual([...codexOnly], ['codex-only']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the report keeps plugin prefixes, drops junk rows and lists Codex-only skills on their own line', () => {
  const home = pluginHome();
  try {
    const log = path.join(home, '.agents', 'nebi', 'skill-usage.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const ts = new Date().toISOString();
    const row = (skill, session) => JSON.stringify({ ts, harness: 'claude', skill, session });
    fs.writeFileSync(log, [row('exa:search', 's1'), row('$n', 's2'), row('*', 's3'), row('${s}', 's4'), row('tikhub', 's5')].join('\n'));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.NEBI_CLAUDE_DIR;
    const out = spawnSync(process.execPath, [path.join(root, 'claude-home', 'nebi', 'skill-usage.mjs')], { encoding: 'utf8', env });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /1 {2}exa:search {2}\(claude 1/);
    assert.doesNotMatch(out.stdout, /\$n|\$\{s\}| \* /);
    assert.match(out.stdout, /never loaded in this window \(2\):\n {2}mobbin:search, search\n/);
    assert.match(out.stdout, /Only in ~\/\.agents\/skills \(Codex, parked; not on Claude's listing\), never loaded \(1\):\n {2}codex-only/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
