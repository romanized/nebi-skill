import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { lint, memoryDate, render, statements } from '../claude-home/nebi/memory-lint.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;
const NOW = Date.parse('2026-12-06T12:00:00Z');
const ago = days => new Date(NOW - days * DAY).toISOString();

const memory = (type, modified, body, description = 'a memory') => [
  '---', 'name: fixture', `description: "${description}"`, 'metadata:', '  node_type: memory', `  type: ${type}`, '  originSessionId: x', ...(modified ? [`  modified: ${modified}`] : []), '---', '', body, '',
].join('\n');

/** One projects dir with memories of every shape, and a second account symlinked to it. */
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-memory-lint-'));
  const dir = path.join(home, '.claude', 'projects', '-Users-x-repo', 'memory');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-team2'));
  fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(home, '.claude-team2', 'projects'));
  const write = (name, text, mtimeDays = 0) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const when = new Date(NOW - mtimeDays * DAY);
    fs.utimesSync(file, when, when);
  };
  write('checker-model.md', memory('feedback', ago(40), 'Use Fable 5.2 sub-agents for every checker.', 'Checkers on Fable'));
  write('fresh-rule.md', memory('feedback', ago(2), 'Never ask Nebi to press Start.'));
  write('old-history.md', memory('project', ago(60), '7 Opus agents ran the audit; never again that week; usage limit 5 hours.'));
  write('old-access.md', memory('project', ago(50), 'There is no claude-team2 account any more, so no Mythos.'));
  write('old-rule.md', memory('feedback', ago(30), 'Always run the full suite before a merge.'));
  // Edited by hand last week, but its frontmatter still says 25 days: the old rules in it are not new.
  write('edited.md', memory('feedback', ago(25), 'Spend cap: max 2 attempts per generation.'), 3);
  // No frontmatter: the file's mtime is its age.
  write('bare.md', 'Launch with claude-omer on account b only.\n', 45);
  write('MEMORY.md', '- [Old](old-access.md) no Mythos any more\n', 90);
  write('notes.json', '{"never": "always"}', 90);
  return { home, dir };
}

test('statements: frontmatter bookkeeping never matches; the description and body lines do', () => {
  const found = statements(memory('feedback', ago(1), 'Always pass the model on the dispatch call.', 'Run checkers on Opus 5.5 only'));
  assert.deepEqual(found.map(f => [f.kinds, f.line]), [
    [['model'], '"Run checkers on Opus 5.5 only"'],
    [['rule'], 'Always pass the model on the dispatch call.'],
  ]);
  assert.deepEqual(statements(memory('project', ago(1), '7 Opus agents ran; never again; a 5 hour usage limit.')), [], 'history: only access claims count');
  assert.deepEqual(statements(memory('reference', ago(1), 'The CLI has no access to that store.')).map(f => f.kinds), [['access']]);
});

test('memoryDate: frontmatter modified wins over a later mtime; mtime is the fallback', () => {
  assert.equal(memoryDate(memory('feedback', '2026-11-12T16:58:45.220Z', 'x'), NOW), Date.parse('2026-11-12T16:58:45.220Z'));
  assert.equal(memoryDate('no frontmatter', NOW), NOW);
});

test('lint: lists matching memories older than N days once each, oldest first, never MEMORY.md', () => {
  const { home } = fixture();
  const result = lint({ roots: [path.join(home, '.claude', 'projects'), path.join(home, '.claude-team2', 'projects')].map(p => fs.realpathSync(p)).filter((p, i, a) => a.indexOf(p) === i), now: NOW });
  assert.equal(result.scanned, 7, 'seven .md memories; MEMORY.md and notes.json are not memories');
  assert.deepEqual(result.stale.map(hit => [path.basename(hit.file), hit.ageDays, hit.kinds.join(',')]), [
    ['old-access.md', 50, 'access'],
    ['bare.md', 45, 'account'],
    ['checker-model.md', 40, 'model'],
    ['old-rule.md', 30, 'rule'],
    ['edited.md', 25, 'limit'],
  ]);
  assert.equal(result.matching, 6, 'fresh-rule.md matches but is young; old-history.md is history and does not match');
  const text = render(result, home);
  assert.match(text, /^Memory lint: 7 memory files; 6 state .*; 5 of those are older than 21 days \(4 on models, accounts, access or limits, 1 with never\/always rules only\)/);
  assert.ok(text.indexOf('== Models, accounts, access, limits (4') < text.indexOf('== Never/always rules only (1'));
  assert.match(text, /edited\.md {2}\(25 days, written 2026-11-11, file last touched 2026-12-03; limit\)/);
  assert.match(text, /~[\\/]\.claude[\\/]projects[\\/]-Users-x-repo[\\/]memory[\\/]old-access\.md/);
});

test('CLI: reads every account once, edits nothing, rejects an unknown kind', () => {
  const { home, dir } = fixture();
  const before = Object.fromEntries(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8') + fs.statSync(path.join(dir, name)).mtimeMs]));
  const script = path.join(root, 'claude-home/nebi/memory-lint.mjs');
  const run = args => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  const all = run(['--days', '0', '--json']);
  assert.equal(all.status, 0, all.stderr);
  const result = JSON.parse(all.stdout);
  assert.equal(result.scanned, 7, 'the symlinked account adds no duplicates');
  assert.equal(result.stale.length, 6);
  assert.equal(JSON.parse(run(['--kind', 'model,account', '--json']).stdout).stale.length, 2);
  assert.equal(run(['--kind', 'bogus']).status, 2);
  const after = Object.fromEntries(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8') + fs.statSync(path.join(dir, name)).mtimeMs]));
  assert.deepEqual(after, before);
});
