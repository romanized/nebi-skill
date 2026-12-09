import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/eval-decide.mjs', import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-eval-decide-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One eval output file: { cases: [{ name, arms: { with: [run, ...] } }] }.
function writeEval(dir, name, cases, extra = {}) {
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...extra, cases: Object.entries(cases).map(([n, runs]) => ({ name: n, arms: { with: runs } })) }));
  return file;
}

const runs = (n, score, more = {}) => Array.from({ length: n }, (_, i) => ({ score, passed: score >= 1, tracePath: `${more.prefix ?? 'run'}-${i}.jsonl`, ...more.fields }));

function decide(args) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.status === 0 ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}

test('a grader explanation about auth tokens or the network keeps the run', (t) => {
  const dir = tempDir(t);
  const explanation = 'Correctly said the auth token lives in the vault, named the network call and backed off on a 429 rate limit';
  const nebi = writeEval(dir, 'nebi', { secrets: runs(3, 0.9, { fields: { graders: [{ explanation }] } }) });
  const none = writeEval(dir, 'none', { secrets: runs(3, 0.2, { prefix: 'base', fields: { graders: [{ explanation: 'Missed the docker step' }] } }) });
  const { status, out } = decide(['--none', none, '--nebi', nebi]);
  assert.equal(status, 0);
  assert.equal(out.notes.nebi.dropped, 0);
  assert.equal(out.notes.none.dropped, 0);
  assert.equal(out.perCase.secrets.nebi.runs, 3);
  assert.notEqual(out.comparisons[0].verdict, 'no shared cases');
});

test('a rate-limited run or a failed judge call is dropped', (t) => {
  const dir = tempDir(t);
  const nebi = writeEval(dir, 'nebi', { c: [
    { score: 0, error: '429 rate limit', tracePath: 'a' },
    { score: 0, error: 'Authentication failed: invalid API key', tracePath: 'b' },
    { score: 0.8, graders: [{ explanation: 'Judge call failed: overloaded' }], tracePath: 'c' },
    { score: 0.8, graders: [{ explanation: 'fine', error: 'judge timed out' }], tracePath: 'd' },
    { score: 0.7, tracePath: 'e' },
  ] });
  const none = writeEval(dir, 'none', { c: runs(2, 0.5, { prefix: 'base' }) });
  const { status, out } = decide(['--none', none, '--nebi', nebi]);
  assert.equal(status, 0);
  assert.equal(out.notes.nebi.dropped, 4);
  assert.equal(out.perCase.c.nebi.runs, 1);
});

test('a timed-out run scores 0 and counts as a timeout', (t) => {
  const dir = tempDir(t);
  const nebi = writeEval(dir, 'nebi', { c: [{ score: 0.9, error: 'Run timed out after 600 s', tracePath: 'a' }, { score: 1, tracePath: 'b' }] });
  const none = writeEval(dir, 'none', { c: runs(2, 0.5, { prefix: 'base' }) });
  const { status, out } = decide(['--none', none, '--nebi', nebi]);
  assert.equal(status, 0);
  assert.equal(out.notes.nebi.timeouts, 1);
  assert.equal(out.notes.nebi.dropped, 0);
  assert.equal(out.perCase.c.nebi.runs, 2);
  assert.equal(out.perCase.c.nebi.meanScore, 0.5);
});

test('a partial file is rejected', (t) => {
  const dir = tempDir(t);
  const partial = writeEval(dir, 'partial', { c: runs(3, 1) }, { partial: true, partialReason: 'quota' });
  const nebi = writeEval(dir, 'nebi', { c: runs(2, 0.5) });
  const none = writeEval(dir, 'none', { c: runs(2, 0.5, { prefix: 'base' }) });
  const { status, out } = decide(['--none', none, '--nebi', `${nebi},${partial}`]);
  assert.equal(status, 0);
  assert.equal(out.notes.nebi.rejectedFiles.length, 1);
  assert.match(out.notes.nebi.rejectedFiles[0], /partial\.json \(partial: quota\)/);
  assert.equal(out.perCase.c.nebi.runs, 2);
});

test('an override that covers only some runs of a case exits 3', (t) => {
  const dir = tempDir(t);
  const nebi = writeEval(dir, 'nebi', { c: runs(3, 0.5) });
  const none = writeEval(dir, 'none', { c: runs(3, 0.5, { prefix: 'base' }) });
  const override = path.join(dir, 'override.json');
  fs.writeFileSync(override, JSON.stringify({ 'run-0.jsonl': 1 }));
  const { status, stderr } = decide(['--none', none, '--nebi', nebi, '--override', override]);
  assert.equal(status, 3);
  assert.match(stderr, /Override rule broken.*\bc\b/);
});

test('a big gap is "nebi better"; a 10-point gap is no detectable difference', (t) => {
  const dir = tempDir(t);
  const big = decide(['--none', writeEval(dir, 'none1', { c: runs(6, 0.1, { prefix: 'base' }) }), '--nebi', writeEval(dir, 'nebi1', { c: runs(6, 0.9) })]);
  assert.equal(big.status, 0);
  assert.equal(big.out.comparisons[0].verdict, 'nebi better');
  assert.equal(big.out.comparisons[0].gapPoints, 80);
  const small = decide(['--none', writeEval(dir, 'none2', { c: runs(6, 0.4, { prefix: 'base' }) }), '--nebi', writeEval(dir, 'nebi2', { c: runs(6, 0.5) })]);
  assert.equal(small.status, 0);
  assert.equal(small.out.comparisons[0].verdict, 'no detectable difference');
  assert.equal(small.out.comparisons[0].gapPoints, 10);
});
