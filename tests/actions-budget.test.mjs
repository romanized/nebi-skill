import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  analyzeWorkflow, briefLine, computePace, cronRunsPerWeek, formatBlock, openBreakGlass, readPaceCache, writePaceCache, buildRecord,
} from '../claude-home/nebi/actions-budget.mjs';

const SCRIPT = fileURLToPath(new URL('../claude-home/nebi/actions-budget.mjs', import.meta.url));
const at = (iso) => new Date(iso);

test('pace line on day 1, mid-month and the last day (31-day month, 3000 quota, 300 reserve)', () => {
  const first = computePace({ used: 0, now: at('2026-12-01T00:00:00Z') });
  assert.equal(first.reserve, 300);
  assert.equal(first.paceLine, 87); // 2700 x 1/31
  assert.equal(first.daysLeft, 31);
  assert.equal(first.dailyBudget, 87); // 2700 / 31

  const mid = computePace({ used: 900, now: at('2026-12-15T12:00:00Z') });
  assert.equal(mid.paceLine, 1306); // 2700 x 15/31
  assert.equal(mid.daysLeft, 17);
  assert.equal(mid.dailyBudget, 106); // 1800 / 17

  const last = computePace({ used: 2500, now: at('2026-12-31T23:59:00Z') });
  assert.equal(last.paceLine, 2700);
  assert.equal(last.daysLeft, 1);
  assert.equal(last.dailyBudget, 200);
});

test('month length comes from the calendar (February 2027 has 28 days)', () => {
  const p = computePace({ used: 0, now: at('2027-02-14T00:00:00Z') });
  assert.equal(p.days, 28);
  assert.equal(p.paceLine, 1350); // 2700 x 14/28
});

test('verdicts: OK at the line, SLOW above it, STOP past 1.5x the line or into the reserve', () => {
  const now = at('2026-12-15T00:00:00Z'); // line 1306, 1.5x = 1959
  assert.equal(computePace({ used: 1306, now }).verdict, 'OK');
  assert.equal(computePace({ used: 1307, now }).verdict, 'SLOW');
  assert.equal(computePace({ used: 1959, now }).verdict, 'SLOW');
  assert.equal(computePace({ used: 1960, now }).verdict, 'STOP');
  // On the last day 1.5x the line is above the reserve edge, so the reserve edge decides.
  const last = at('2026-12-31T00:00:00Z');
  assert.equal(computePace({ used: 2699, now: last }).verdict, 'OK');
  assert.equal(computePace({ used: 2700, now: last }).verdict, 'STOP');
});

test('the daily budget never goes negative', () => {
  assert.equal(computePace({ used: 2990, now: at('2026-12-10T00:00:00Z') }).dailyBudget, 0);
});

test('brief and block lines carry the numbers', () => {
  const p = computePace({ used: 100, now: at('2026-12-01T00:00:00Z') });
  assert.equal(briefLine(p), 'Actions SLOW: 100/3000 min used, pace line 87, 84 min/day left (31 days incl. today)');
  const block = formatBlock(p, 'estimate', [['shop', 80], ['api', 20]]);
  assert.match(block, /100 \/ 3000 min \(3%\) \[estimate\]/);
  assert.match(block, /Pace line, day 1\/31: 87 min/);
  assert.match(block, /Daily budget: 84 min\/day/);
  assert.match(block, /Verdict: SLOW/);
  assert.match(block, / 80 min {2}shop/);
});

test('--brief and --check give the verdict and exit 0, 1 or 2', () => {
  const run = (used, ...flags) => spawnSync(process.execPath, [SCRIPT, '--used', String(used), '--now', '2026-12-01T10:00:00Z', ...flags], { encoding: 'utf8' });
  for (const [used, verdict, code] of [[0, 'OK', 0], [100, 'SLOW', 1], [200, 'STOP', 2]]) {
    const brief = run(used, '--brief');
    assert.equal(brief.status, 0);
    assert.match(brief.stdout, new RegExp(`^Actions ${verdict}: ${used}/3000 min`));
    assert.equal(brief.stdout.trim().split('\n').length, 1);
    const check = run(used, '--check');
    assert.equal(check.status, code, `${verdict} exits ${code}`);
    assert.match(check.stdout, new RegExp(`Actions ${verdict}`));
  }
  const json = JSON.parse(run(100, '--json').stdout);
  assert.equal(json.verdict, 'SLOW');
  assert.equal(json.paceLine, 87);
});

test('the pace cache holds for 20 minutes, only for its month and quota', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-pace-'));
  const saved = process.env.NEBI_STATE_DIR;
  process.env.NEBI_STATE_DIR = dir;
  try {
    const now = at('2026-12-10T12:00:00Z');
    writePaceCache(buildRecord({ used: 50, perRepo: { a: 30, b: 20, c: 0 }, source: 'estimate' }, { quota: 3000, now }));
    const later = (min) => new Date(now.getTime() + min * 60000);
    assert.equal(readPaceCache(later(19), 3000).used, 50);
    assert.deepEqual(readPaceCache(later(1), 3000).topRepos, [['a', 30], ['b', 20]]);
    assert.equal(readPaceCache(later(21), 3000), null);
    assert.equal(readPaceCache(later(1), 5000), null);
    assert.equal(readPaceCache(at('2027-01-01T00:00:00Z'), 3000), null);
  } finally {
    if (saved === undefined) delete process.env.NEBI_STATE_DIR; else process.env.NEBI_STATE_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cron frequency in runs per week', () => {
  assert.equal(cronRunsPerWeek('0 3 * * 1'), 1);
  assert.equal(cronRunsPerWeek('0 3 * * *'), 7);
  assert.equal(cronRunsPerWeek('*/15 * * * *'), 96 * 7);
  assert.equal(cronRunsPerWeek('0 3 * * MON,THU'), 2);
  assert.equal(cronRunsPerWeek('0 3 1 * *'), (1 * 7) / 30.4);
  assert.equal(cronRunsPerWeek('nonsense'), 0);
});

const WASTEFUL = `name: CI
on:
  push:
  pull_request:
  schedule:
    - cron: '*/30 * * * *'
jobs:
  build:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
  test:
    runs-on: windows-latest
    steps:
      - run: npm test
  lint:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: npm run lint
`;

const FRUGAL = `name: CI
on:
  push:
    branches: [main]
    paths-ignore: ['**.md', 'docs/**']
  pull_request:
    paths-ignore: ['**.md']
  schedule:
    - cron: '0 3 * * 1'
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: npm test
  call:
    uses: ./.github/workflows/other.yml
`;

test('audit flags every minute-waster in a sample workflow', () => {
  const flags = analyzeWorkflow(WASTEFUL);
  const ids = flags.map((f) => f.id).sort();
  assert.deepEqual(ids, ['cron', 'macos', 'no-concurrency', 'no-paths', 'no-timeout', 'push-any-branch', 'windows']);
  const text = (id) => flags.find((f) => f.id === id).text;
  assert.match(text('no-timeout'), /build, test/);
  assert.doesNotMatch(text('no-timeout'), /lint/);
  assert.match(text('macos'), /macos-latest/);
  assert.match(text('windows'), /windows-latest/);
  assert.match(text('cron'), /\*\/30 \* \* \* \*/);
});

test('audit does not mistake an artifact name for a runner', () => {
  const flags = analyzeWorkflow('on:\n  workflow_dispatch:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 3\n    steps:\n      - run: cp app-windows-msvc.exe dist; cp macos-universal.zip dist\n');
  assert.ok(!flags.some((f) => f.id === 'windows' || f.id === 'macos'));
});

test('audit leaves a frugal workflow clean, including a reusable-workflow job', () => {
  assert.deepEqual(analyzeWorkflow(FRUGAL), []);
});

test('audit reads inline triggers and cancel-in-progress: false', () => {
  const flags = analyzeWorkflow(`on: [push, pull_request]
concurrency:
  group: x
  cancel-in-progress: false
jobs:
  a:
    runs-on: ubuntu-latest
    timeout-minutes: 3
`).map((f) => f.id).sort();
  assert.deepEqual(flags, ['no-concurrency', 'no-paths', 'push-any-branch']);
  // A tags-only push trigger never runs on branch pushes.
  assert.ok(!analyzeWorkflow('on:\n  push:\n    tags: ["v*"]\njobs: {}\n').some((f) => f.id === 'push-any-branch'));
});

test('--break-glass opens one repo for the UTC day, only from a terminal, and drops older days', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-break-glass-'));
  const before = process.env.NEBI_STATE_DIR;
  process.env.NEBI_STATE_DIR = dir;
  t.after(() => { if (before === undefined) delete process.env.NEBI_STATE_DIR; else process.env.NEBI_STATE_DIR = before; fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'actions-break-glass.json');
  const now = new Date('2026-12-10T12:00:00Z');
  assert.throws(() => openBreakGlass('nebi/shop', now, { tty: false }), /only in a terminal/);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => openBreakGlass('shop', now, { tty: true }), /<owner>\/<repo>/);
  fs.writeFileSync(file, JSON.stringify({ 'nebi/old': '2026-12-09' }));
  assert.match(openBreakGlass('nebi/shop', now, { tty: true }), /nebi\/shop .*2026-12-10/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'nebi/shop': '2026-12-10' });
  // As a process: the test runner's pipes are no terminal, so the script refuses.
  const run = spawnSync(process.execPath, [SCRIPT, '--break-glass', 'nebi/other'], { encoding: 'utf8', env: { ...process.env, NEBI_STATE_DIR: dir } });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /only in a terminal/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['nebi/shop']);
});

// A gh that knows no repos and has no billing scope: the script falls back to its estimate, which is 0.
const fakeGh = (dir) => {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\ncase "$1 $2" in\n  "api /user") echo \'{"login":"someone"}\' ;;\n  repo*) echo "[]" ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
};

test('--help and -h print the usage and measure nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-budget-'));
  try {
    for (const flag of ['--help', '-h']) {
      const r = spawnSync(process.execPath, [SCRIPT, flag], { encoding: 'utf8', env: { ...process.env, NEBI_STATE_DIR: dir } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^GitHub Actions minutes used this month/);
      assert.match(r.stdout, /Usage: node actions-budget\.mjs/);
      assert.doesNotMatch(r.stdout, /Verdict:/);
    }
    assert.deepEqual(fs.readdirSync(dir), [], 'no cache was written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a number or date that does not parse exits 2 and writes no verdict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-budget-'));
  try {
    for (const [flag, value] of [['--quota', 'abc'], ['--quota', '0'], ['--quota', '-5'], ['--used', 'lots'], ['--now', 'next tuesday']]) {
      const given = flag === '--used' ? [] : ['--used', '10']; // the script reads the first --used it finds
      const r = spawnSync(process.execPath, [SCRIPT, ...given, flag, value, '--brief'], { encoding: 'utf8', env: { ...process.env, NEBI_STATE_DIR: dir } });
      assert.equal(r.status, 2, `${flag} ${value}`);
      assert.equal(r.stdout, '', `${flag} ${value}`);
      assert.match(r.stderr, new RegExp(`actions-budget: ${flag} needs`), `${flag} ${value}`);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only a default run writes the pace cache; --repo, --used, --quota, --now and --owner leave it alone (guard item 6)', { skip: process.platform === 'win32' ? 'needs a shell script named gh' : false }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-budget-'));
  try {
    const state = path.join(dir, 'state');
    fs.mkdirSync(state);
    const env = { ...process.env, NEBI_STATE_DIR: state, PATH: fakeGh(dir) };
    const run = (...flags) => spawnSync(process.execPath, [SCRIPT, ...flags], { encoding: 'utf8', env });
    const cache = path.join(state, 'actions-pace.json');
    const real = JSON.stringify(buildRecord({ used: 714, perRepo: {}, source: 'estimate' }, { quota: 3000, now: new Date() }));
    fs.writeFileSync(cache, real);

    const scoped = run('--repo', 'zz-no-such-repo', '--brief');
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.match(scoped.stdout, /^Actions OK: 0\/3000 min used/, 'the one repo is measured, not read from the account cache');
    assert.match(scoped.stderr, /no private repo named "zz-no-such-repo"/);
    assert.equal(fs.readFileSync(cache, 'utf8'), real, 'a --repo run must not replace the account verdict');

    for (const flags of [['--used', '5'], ['--quota', '6000'], ['--now', new Date().toISOString()], ['--owner', 'someone']]) {
      const r = run(...flags, '--refresh', '--json');
      assert.equal(r.status, 0, `${flags[0]}: ${r.stderr}`);
      assert.equal(fs.readFileSync(cache, 'utf8'), real, `a ${flags[0]} run must not replace it either`);
    }

    const whole = run('--refresh', '--json');
    assert.equal(whole.status, 0, whole.stderr);
    assert.equal(JSON.parse(fs.readFileSync(cache, 'utf8')).used, 0, 'the whole-account run is the one that writes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
