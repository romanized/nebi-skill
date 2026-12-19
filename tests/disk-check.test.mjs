import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { plan, renderPlist, report, run } from '../claude-home/nebi/disk-check.mjs';

const DAY = 86_400_000;
const NOW = 100 * DAY;

test('low space warns at most once a day and always scans; normal space scans weekly and never warns', () => {
  assert.deepEqual(plan({ freeGb: 4, lowGb: 50, now: NOW, state: {}, forceScan: false }), { low: true, scan: true, warn: true });
  assert.equal(plan({ freeGb: 4, lowGb: 50, now: NOW, state: { warnedAt: NOW - DAY / 2 }, forceScan: false }).warn, false);
  assert.equal(plan({ freeGb: 4, lowGb: 50, now: NOW, state: { warnedAt: NOW - DAY - 1 }, forceScan: false }).warn, true);
  const fine = { freeGb: 100, lowGb: 50, now: NOW, forceScan: false };
  assert.deepEqual(plan({ ...fine, state: { scannedAt: NOW - DAY } }), { low: false, scan: false, warn: false });
  assert.equal(plan({ ...fine, state: { scannedAt: NOW - 8 * DAY } }).scan, true);
  assert.equal(plan({ ...fine, state: { scannedAt: NOW - DAY }, forceScan: true }).scan, true);
});

test('the report lists groups largest first, caps at 25 lines and says nothing was deleted', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ path: `/s/${i}`, kb: (i + 1) * 1_048_576 }));
  const { text, totalKb } = report({ freeGb: 8, lowGb: 50, days: 14, at: NOW, groups: [{ title: 'Scratch', note: 'Untouched for {days} days.', items }] });
  assert.equal(totalKb, 465 * 1_048_576);
  assert.match(text, /Free: 8 GB \(below the 50 GB mark\)/);
  assert.match(text, /Nothing here was deleted/);
  assert.match(text, /## Scratch \(30, up to 465\.0 GB\)\nUntouched for 14 days\.\n- 30\.0 GB {2}\/s\/29/);
  assert.match(text, /and 5 more/);
});

test('a run never deletes: it writes only its state and report, and sends one banner when low', () => {
  const writes = [];
  const banners = [];
  const sys = {
    home: '/h', now: () => NOW, uid: () => 501, freeGb: () => 5,
    readJson: () => ({}), write: (file) => writes.push(file), notify: (...a) => banners.push(a),
    list: () => ['/private/tmp/claude-501/s/old', '/private/tmp/claude-501/s/live'],
    touchedSince: (dir) => dir.endsWith('live'), sizeKb: () => 1_048_576, find: () => [],
    worktreePlan: () => [{ path: '/w/a', action: 'remove' }, { path: '/w/b', action: 'keep' }],
    exec: () => { throw new Error('a run must not exec'); },
  };
  const result = run(sys, { scan: false, days: 14, lowGb: 50 });
  assert.equal(result.warn, true);
  assert.deepEqual(writes, ['report.md', 'state.json'].map((name) => path.join('/h/.agents/nebi/disk', name)));
  assert.equal(banners.length, 1);
  assert.match(banners[0][1], /5 GB free\. Old agent leftovers: up to \d+ GB/);
});

test('the plist template fills every placeholder and escapes XML', () => {
  const out = renderPlist('{{NODE}} {{SCRIPT}} {{HOME}} {{PATH}} {{LOG}}', { node: '/n', script: '/s&', home: '/h', path: '/p' });
  assert.equal(out, `/n /s&amp; /h /p ${path.join('/h/.agents/nebi/disk/launchd.log')}`);
  assert.throws(() => renderPlist('{{NOPE}}', { node: '', script: '', home: '', path: '' }), /unknown placeholder/);
});
