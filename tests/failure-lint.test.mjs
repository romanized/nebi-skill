import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { backfill, classify, entries, recent, recurrenceLine, recurring, TAGS } from '../claude-home/nebi/failure-lint.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'claude-home/nebi/failure-lint.mjs');
const NOW = new Date('2026-12-06T18:00:00Z');

// Real entry shapes from the log, one per class (trimmed).
const SAMPLES = {
  'model-mismatch': '- 2026-12-06 opengame-jam: nebi-builder dispatched with model opus ran as Fable 5.2 again (V1 voice pack).',
  'unproven-claim': '- 2026-12-04 nebi-skill: a commit ran after a test command whose grep exited 0 while 1 of 591 tests failed; message claimed 591/591.',
  collision: '- 2026-11-21 MeiMei-Roblox mm-round: plain git commit in a checkout shared by four sessions swept mm-heroes\' staged renames.',
  'handed-to-nebi': '- 2026-10-13 Karpet24 bol: asked Nebi to close a second session without looking at what it was.',
  'stale-source': '- 2026-11-23 railway cleanup: removed withdrawal-desk app/mailpit on a stale \'retired\' memory although it still got store webhooks.',
  'over-build': '- 2026-10-10 rs-bol-ads-sat: imposed a weekend packing cap (EUR 23/day) on the bol ads budget.',
  other: '- 2026-12-06 Karpet24: osascript Cmd+T went to Nebi\'s own Chrome instead of the agent Chrome.',
};

test('classify: each class has a real-shaped example and the tag list matches the documented seven', () => {
  assert.deepEqual(Object.keys(TAGS), ['model-mismatch', 'unproven-claim', 'collision', 'handed-to-nebi', 'stale-source', 'over-build', 'other']);
  for (const [tag, line] of Object.entries(SAMPLES)) assert.equal(classify(line), tag, line);
  // The more specific class wins: a model-lock misread that also "claimed" something is a model mismatch.
  assert.equal(classify('- 2026-12-04 MeiMei: claimed Mythos for workflow agents; transcripts show all ran Opus 5.5.'), 'model-mismatch');
  // A closing "Asked Nebi to confirm." is the agent doing the right thing, not the failure.
  assert.equal(classify('- 2026-11-13 S17: the Fable sweep was left out of the opening plan. Asked Nebi before substituting Opus.'), 'other');
  assert.equal(classify('- 2026-11-13 S17: the end-of-session Fable 5.2 sweep was left out of the plan.'), 'other', 'a review "sweep" is not a commit sweep');
  // A model env var named as the fix is not a model that ran wrong; a model field in a transcript still is.
  assert.notEqual(classify('- 2026-11-10 repo: updated two plugins without reading the diff first; resolved by pinning CLAUDE_CODE_SUBAGENT_MODEL=opus in settings.'), 'model-mismatch');
  assert.equal(classify('- 2026-11-12 app: the dispatch failed on a limit (meta.json model=fable); Nebi asked for Opus.'), 'model-mismatch');
});

test('entries: top-level dated lines only; an explicit tag beats the keyword guess; unknown tags are ignored', () => {
  const text = [
    '# Failure log',
    'Format: `date | env | ...`',
    SAMPLES.other + ' [tag:stale-source]',
    '  - 2026-11-20 follow-up: an indented note belongs to the entry above',
    '## 2026-08-03 — reported a live finding measured mid-deploy',
    SAMPLES.collision + ' [tag:nonsense]',
  ].join('\n');
  const list = entries(text);
  assert.deepEqual(list.map(e => [e.line, e.date, e.tag, e.explicit]), [
    [3, '2026-12-06', 'stale-source', true],
    [5, '2026-08-03', 'unproven-claim', false],
    [6, '2026-11-21', 'collision', false],
  ]);
});

test('recurring and recurrenceLine: a class with 3+ entries in the window is named; other never is', () => {
  const dated = (date, line) => line.replace(/\d{4}-\d{2}-\d{2}/, date);
  const text = [
    dated('2026-12-05', SAMPLES['model-mismatch']),
    dated('2026-11-20', SAMPLES['model-mismatch']),
    dated('2026-11-10', SAMPLES['model-mismatch']),
    dated('2026-10-01', SAMPLES['model-mismatch']), // outside 30 days
    dated('2026-12-01', SAMPLES.collision),
    dated('2026-12-02', SAMPLES.collision),
    dated('2026-12-01', SAMPLES.other),
    dated('2026-12-02', SAMPLES.other),
    dated('2026-12-03', SAMPLES.other),
  ].join('\n');
  const window = recent(entries(text), 30, NOW);
  assert.equal(window.length, 8);
  assert.deepEqual(recurring(window), [['model-mismatch', 3]]);
  assert.equal(recurrenceLine(text, { now: NOW, command: 'lint' }), 'Failure log, last 30 days: model-mismatch 3 (3+ each). A class that keeps coming back needs a guard, not another sentence; lint --list shows the entries.');
  assert.equal(recurrenceLine(text, { now: NOW, days: 7, command: 'lint' }), null, 'one model mismatch in the last 7 days');
});

test('backfill: tags only untagged entries, keeps every other byte, and is idempotent', () => {
  const text = ['# Header 2026-01-01 stays', '', SAMPLES.collision + '   ', SAMPLES.other + ' [tag:over-build]', '  - 2026-11-20 follow-up', 'trailing'].join('\n') + '\n';
  const once = backfill(text);
  assert.equal(once.added, 1);
  assert.equal(once.text, text.replace(SAMPLES.collision + '   ', SAMPLES.collision + ' [tag:collision]'));
  assert.deepEqual(backfill(once.text), { text: once.text, added: 0 });
});

test('CLI: --backfill rewrites the file in place; the report names recurring classes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-failure-lint-'));
  const file = path.join(dir, 'failure-log.md');
  const today = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(file, ['# log', ...[1, 2, 3].map(() => SAMPLES['stale-source'].replace('2026-11-23', today))].join('\n') + '\n');
  const report = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /^ +3 {2}stale-source +RECURS /m);
  const filled = spawnSync(process.execPath, [SCRIPT, '--backfill', '--file', file], { encoding: 'utf8' });
  assert.equal(filled.status, 0, filled.stderr);
  assert.match(filled.stdout, /^Tagged 3 untagged entries/);
  assert.equal(fs.readFileSync(file, 'utf8').match(/\[tag:stale-source\]$/gm).length, 3);
  assert.deepEqual(fs.readdirSync(dir), ['failure-log.md'], 'no temp file left behind');
  assert.equal(spawnSync(process.execPath, [SCRIPT, '--days', '0', '--file', file]).status, 2);
});
