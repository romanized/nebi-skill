import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CACHE_MS, PARSERS, buildRows, gather, loadEntries, main, nextReset, readCache, readKeys, readRecorded, record, renderTable, runCheck, shouldMark, toJson, withRecorded, writeCache, zonedTime,
} from '../claude-home/nebi/credits.mjs';

const DAY = 86_400_000;
const at = (iso) => Date.parse(iso);
const seed = JSON.parse(fs.readFileSync(new URL('../claude-home/nebi/credits.json', import.meta.url), 'utf8'));

// Real response shapes from 2026-12-18, trimmed, with no account data.
const ELEVEN = { tier: 'creator', character_count: 28301, character_limit: 396000, next_character_count_reset_unix: 1799219266 };
const restEntry = { id: 'el', name: 'ElevenLabs', allowance: 'credits', reset: { type: 'billing-cycle' },
  check: { kind: 'rest', url: 'https://api.elevenlabs.io/v1/user/subscription', keyEnv: 'EL_KEY', auth: 'xi-api-key', parser: 'elevenlabs' } };
const okFetch = (body) => async () => ({ ok: true, status: 200, json: async () => body });

test('monthly resets land on the right instant across month ends, short months and time zones', () => {
  const rule = { type: 'monthly', day: 1, time: '00:00', tz: 'UTC' };
  assert.equal(nextReset(rule, at('2026-12-18T12:00:00Z')), at('2027-01-01T00:00:00Z'));
  assert.equal(nextReset(rule, at('2026-12-31T23:59:59Z')), at('2027-01-01T00:00:00Z'));
  assert.equal(nextReset(rule, at('2027-01-01T00:00:00Z')), at('2027-02-01T00:00:00Z'), 'the reset moment itself counts as past');
  // Day 31 clamps to the last day of a short month, leap year included.
  const day31 = { type: 'monthly', day: 31, time: '00:00', tz: 'UTC' };
  assert.equal(nextReset(day31, at('2027-02-10T00:00:00Z')), at('2027-02-28T00:00:00Z'));
  assert.equal(nextReset(day31, at('2028-02-10T00:00:00Z')), at('2028-02-29T00:00:00Z'));
  // 01:00 Paris is 00:00 UTC in winter and 23:00 UTC the day before in summer.
  const paris = { type: 'monthly', day: 1, time: '01:00', tz: 'Europe/Paris' };
  assert.equal(nextReset(paris, at('2026-12-18T00:00:00Z')), at('2027-01-01T00:00:00Z'));
  assert.equal(nextReset(paris, at('2027-06-15T00:00:00Z')), at('2027-06-30T23:00:00Z'));
  // A zone ahead of UTC: already 1 Jan in Tokyo while UTC is still on 31 Dec.
  const tokyo = { type: 'monthly', day: 1, time: '09:00', tz: 'Asia/Tokyo' };
  assert.equal(nextReset(tokyo, at('2026-12-31T20:00:00Z')), at('2027-01-01T00:00:00Z'), 'already 1 Jan in Tokyo, reset that morning');
  assert.equal(nextReset(tokyo, at('2027-01-01T01:00:00Z')), at('2027-02-01T00:00:00Z'));
  assert.equal(zonedTime(2026, 11, 1, 0, 0, 'America/Los_Angeles'), at('2026-12-01T08:00:00Z'));
  // Rules without a fixed date have no next reset.
  for (const r of [{ type: 'none' }, { type: 'unknown' }, { type: 'rolling', hours: 5 }, { type: 'billing-cycle' }]) assert.equal(nextReset(r, Date.now()), null);
  assert.equal(nextReset({ type: 'billing-cycle', day: 6 }, at('2026-12-18T00:00:00Z')), at('2027-01-06T00:00:00Z'));
});

test('the mark needs half or more unused and a reset within 3 days', () => {
  const now = at('2026-12-18T00:00:00Z');
  assert.equal(shouldMark(0.95, now + 2 * DAY, now), true);
  assert.equal(shouldMark(0.5, now + 3 * DAY, now), true);
  assert.equal(shouldMark(0.49, now + DAY, now), false);
  assert.equal(shouldMark(0.95, now + 3 * DAY + 1, now), false);
  assert.equal(shouldMark(0.95, now - 1, now), false);
  assert.equal(shouldMark(null, now + DAY, now), false);
  const firecrawl = { id: 'fc', name: 'Firecrawl', allowance: 'credits', reset: { type: 'billing-cycle' }, check: { kind: 'cli', command: ['x'], parser: 'firecrawl' } };
  const data = PARSERS.firecrawl({ success: true, data: { remainingCredits: 951, planCredits: 1000, billingPeriodEnd: '2026-12-20T10:04:31.456Z' } });
  const rows = buildRows([firecrawl], { fc: { ok: true, data, at: now } }, now);
  assert.equal(rows[0].mark, true);
  assert.match(renderTable(rows, now), /^\* \| Firecrawl/m);
});

test('a missing key and a failing endpoint each give a row that says so, and the table still prints', async () => {
  const keys = readKeys('/nonexistent/tools.env', {});
  assert.deepEqual(await runCheck(restEntry, { keys, fetch: okFetch(ELEVEN) }), { ok: false, status: 'no-key', error: 'EL_KEY is not in tools.env' });
  const failing = await runCheck(restEntry, { keys: { EL_KEY: 'k' }, fetch: async () => ({ ok: false, status: 401 }) });
  assert.deepEqual(failing, { ok: false, status: 'failed', error: 'HTTP 401' });
  const thrown = await runCheck(restEntry, { keys: { EL_KEY: 'k' }, fetch: async () => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }); }, timeoutMs: 5000 });
  assert.equal(thrown.error, 'timed out after 5s');
  const cliBroken = await runCheck({ check: { kind: 'cli', command: ['x'], parser: 'firecrawl' } }, { exec: async () => { throw new Error('not found'); } });
  assert.equal(cliBroken.status, 'failed');
  const now = at('2026-12-18T00:00:00Z');
  const other = { id: 'm', name: 'Manual', allowance: 'x', reset: { type: 'none' }, check: { kind: 'manual', url: 'https://example.com' } };
  const rows = buildRows([restEntry, { ...restEntry, id: 'el2', name: 'Eleven 2' }, other],
    { el: { ...failing, at: now }, el2: { ok: false, status: 'no-key', error: 'EL_KEY is not in tools.env', at: now } }, now);
  const table = renderTable(rows, now);
  assert.match(table, /ElevenLabs .*check failed: HTTP 401/);
  assert.match(table, /Eleven 2 .*no key: EL_KEY is not in tools.env/);
  assert.match(table, /Manual .*check the page .*never \(prepaid\) .*https:\/\/example.com/);
});

test('keys come from the env file, the environment wins, and a key never reaches the output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  fs.writeFileSync(path.join(dir, 'tools.env'), 'EL_KEY="sk_secret_value"\nexport OTHER=1\n# comment\n');
  assert.equal(readKeys(path.join(dir, 'tools.env'), {}).EL_KEY, 'sk_secret_value');
  assert.equal(readKeys(path.join(dir, 'tools.env'), { EL_KEY: 'from-env' }).EL_KEY, 'from-env');
  let sent;
  const result = await runCheck(restEntry, { keys: { EL_KEY: 'sk_secret_value' }, fetch: async (_url, init) => { sent = init.headers; return okFetch(ELEVEN)(); } });
  assert.equal(sent['xi-api-key'], 'sk_secret_value');
  const now = at('2026-12-18T00:00:00Z');
  const rows = buildRows([restEntry], { el: { ...result, at: now } }, now);
  const out = renderTable(rows, now) + JSON.stringify(rows);
  assert.doesNotMatch(out, /sk_secret_value/);
  assert.match(out, /367,699 of 396,000 credits \(93%\)/);
  assert.equal(rows[0].resetsAt, 1799219266000);
});

test('the cache serves a second run instantly, expires after an hour, skips failures and yields to --refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  const file = path.join(dir, 'cache.json');
  let calls = 0;
  const ctx = { keys: { EL_KEY: 'k' }, fetch: async () => { calls += 1; return okFetch(ELEVEN)(); } };
  const now = at('2026-12-18T10:00:00Z');
  const first = await gather([restEntry], { now, cache: readCache(file), ctx });
  writeCache(first.cache, file);
  assert.equal(calls, 1);
  const second = await gather([restEntry], { now: now + CACHE_MS - 1, cache: readCache(file), ctx });
  assert.equal(calls, 1);
  assert.equal(second.results.el.cached, true);
  assert.equal(second.results.el.at, now);
  await gather([restEntry], { now: now + CACHE_MS, cache: readCache(file), ctx });
  assert.equal(calls, 2, 'an hour-old result is checked again');
  await gather([restEntry], { now: now + 1, refresh: true, cache: readCache(file), ctx });
  assert.equal(calls, 3, '--refresh ignores a fresh cache');
  const failed = await gather([restEntry], { now, cache: {}, ctx: { keys: {}, fetch: ctx.fetch } });
  assert.deepEqual(failed.cache, {}, 'a failed check is never cached');
});

test('the Headroom snapshot becomes one row per account with weekly reset and 5-hour detail', () => {
  const apple = (iso) => (at(iso) - 978_307_200_000) / 1000;
  const snapshot = { generatedAt: apple('2026-12-18T16:00:00Z'), accounts: [{
    account: { id: 'c', label: 'Team', plan: 'Team premium seat' }, updatedAt: apple('2026-12-18T16:00:00Z'),
    limits: [{ id: 'session', percent: 9, resetsAt: apple('2026-12-18T20:00:00Z') }, { id: 'weekly', percent: 24, resetsAt: apple('2026-12-19T12:00:00Z') }],
  }] };
  const [row] = PARSERS.headroom(snapshot);
  assert.equal(row.name, 'Claude Team');
  assert.equal(row.share, 0.76);
  assert.equal(row.resetsAt, at('2026-12-19T12:00:00Z'));
  assert.match(row.text, /^5h 91% left \(resets \d\d:\d\d\) · week 76% left$/);
  const now = at('2026-12-18T16:30:00Z');
  const rows = buildRows([{ id: 'claude-plans', name: 'Claude plans', allowance: 'x', reset: { type: 'rolling', hours: 5 }, check: { kind: 'local', file: 'x', parser: 'headroom' } }],
    { 'claude-plans': { ok: true, data: PARSERS.headroom(snapshot), at: now } }, now);
  assert.equal(rows[0].id, 'claude-plans:c');
  assert.equal(rows[0].mark, true, '76% of the week unused with under a day to go');
  assert.match(rows[0].resetText, /\(19h\)$/);
});

test('a local file check is read fresh on every run and never cached', async () => {
  const entry = { id: 'claude-plans', check: { kind: 'local', file: '/snapshot.json', parser: 'headroom' } };
  let reads = 0;
  const ctx = { keys: {}, readFile: () => { reads += 1; return JSON.stringify({ accounts: [] }); } };
  const now = at('2026-12-18T10:00:00Z');
  const stale = { 'claude-plans': { at: now, result: { ok: true, data: [] } } };
  const run = await gather([entry], { now: now + 1, cache: stale, ctx });
  assert.equal(reads, 1, 'a fresh cache entry does not stand in for the file');
  assert.equal(run.results['claude-plans'].cached, undefined);
  assert.deepEqual(run.cache, {}, 'and an old cached copy is dropped');
});

test('--json is the schema-1 contract Headroom decodes: every field present, ISO times, real numbers', () => {
  const now = at('2026-12-18T10:00:00Z');
  const entries = [
    { ...restEntry, use: 'speech', also: 'an MCP tool' },
    { id: 'claude-plans', group: 'plans', name: 'Claude plans', allowance: 'x', reset: { type: 'rolling', hours: 5 }, check: { kind: 'local', file: 'x', parser: 'headroom' } },
    { id: 'runway', name: 'Runway', allowance: 'plan credits', reset: { type: 'unknown' }, check: { kind: 'mcp', tool: 'mcp__runway__show_plans_and_credits' } },
  ];
  const results = {
    el: { ok: true, data: PARSERS.elevenlabs(ELEVEN), at: now },
    'claude-plans': { ok: true, at: now, data: [{ key: 'c', name: 'Claude Team', allowance: 'seat', text: 'week 76% left', share: 0.76, resetsAt: now + DAY, checkedAt: now }] },
  };
  const json = JSON.parse(JSON.stringify(toJson(buildRows(entries, results, now), now)));
  assert.equal(json.schema, 1);
  assert.equal(json.generatedAt, '2026-12-18T10:00:00.000Z');
  const keys = ['allowance', 'also', 'check', 'checkedAt', 'group', 'id', 'left', 'name', 'pool', 'resetEstimated', 'resetText', 'resetsAt', 'spendSoon', 'status', 'tier', 'use'];
  for (const row of json.rows) {
    assert.deepEqual(Object.keys(row).sort(), keys, `${row.id} carries every field`);
    assert.deepEqual(Object.keys(row.left).sort(), ['limit', 'share', 'text', 'unit', 'value']);
  }
  const byId = Object.fromEntries(json.rows.map((row) => [row.id, row]));
  assert.deepEqual(byId.el.left, { text: '367,699 of 396,000 credits (93%)', value: 367699, limit: 396000, unit: 'credits', share: 367699 / 396000 });
  assert.equal(byId.el.resetsAt, new Date(1799219266 * 1000).toISOString());
  assert.equal(byId.el.group, 'tools');
  assert.equal(byId['claude-plans:c'].group, 'plans');
  assert.equal(byId['claude-plans:c'].spendSoon, true);
  assert.deepEqual(byId.runway.left, { text: 'ask the MCP tool', value: null, limit: null, unit: null, share: null });
  assert.equal(byId.runway.status, 'not-live');
  assert.equal(byId.runway.resetsAt, null);
});

test('a noted balance fills a row no script can check, with its date, and never overrides a live check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  const file = path.join(dir, 'recorded.json');
  const now = at('2026-12-18T10:00:00Z');
  const runway = { id: 'runway', tier: 'main', name: 'Runway', allowance: 'plan credits', reset: { type: 'unknown' }, check: { kind: 'mcp', tool: 'mcp__runway__show_plans_and_credits' } };
  assert.throws(() => record([runway], 'nope', { left: '5' }, now, file), /no service "nope"/);
  assert.throws(() => record([runway], 'runway', { left: 'lots' }, now, file), /--left needs a number/);
  record([runway], 'runway', { left: '1,900', limit: '2250', note: '+78 purchased' }, now - 2 * DAY, file);
  const results = withRecorded([runway, restEntry], { el: { ok: true, data: PARSERS.elevenlabs(ELEVEN), at: now } }, { ...readRecorded(file), el: { at: now, left: 1 } });
  const rows = buildRows([runway, restEntry], results, now);
  const noted = rows.find((r) => r.id === 'runway');
  assert.equal(noted.status, 'recorded');
  assert.equal(noted.value, 1900);
  assert.equal(noted.checkedAt, now - 2 * DAY);
  assert.match(noted.left, /^1,900 of 2,250 credits \(84%\) \+78 purchased @12\/16 /);
  assert.equal(rows.find((r) => r.id === 'el').value, 367699, 'the live ElevenLabs number stands');
  assert.equal(toJson(rows, now).rows.find((r) => r.id === 'runway').tier, 'main');
  record([runway], 'runway', { left: '2240', limit: '2250' }, now, file);
  const [nearlyFull] = buildRows([runway], withRecorded([runway], {}, readRecorded(file)), now);
  assert.match(nearlyFull.left, /^2,240 of 2,250 credits \(99%\)/, 'only a full pool reads 100%');
});

test('--record writes the note from the command line and a filter word still works beside options', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  const before = process.env.NEBI_CREDITS_DIR;
  process.env.NEBI_CREDITS_DIR = dir;
  try {
    const lines = [];
    assert.equal(await main(['--record', 'runway', '--left', '2240', '--limit', '2250'], { out: (l) => lines.push(l) }), 0);
    assert.match(lines[0], /^Noted runway: 2,240 of 2,250 credits/);
    assert.equal(readRecorded(path.join(dir, 'recorded.json')).runway.left, 2240);
    assert.equal(await main(['--record', 'runway'], { out: (l) => lines.push(l) }), 1);
    assert.match(lines[1], /^Not noted: --left needs a number/);
  } finally {
    if (before === undefined) delete process.env.NEBI_CREDITS_DIR; else process.env.NEBI_CREDITS_DIR = before;
  }
});

test('an estimated reset rule is marked as a guess in the row and the text', () => {
  const now = at('2026-12-18T10:00:00Z');
  const credit = { id: 'credit', name: 'Credit', allowance: 'x', reset: { type: 'billing-cycle', day: 30, estimated: true }, check: { kind: 'manual', url: 'https://example.com' } };
  const [row] = buildRows([credit], {}, now);
  assert.equal(row.resetEstimated, true);
  assert.match(row.resetText, /^~2026-12-30 \(11d\)$/);
  const [sure] = buildRows([{ ...credit, reset: { type: 'billing-cycle', day: 30 } }], {}, now);
  assert.equal(sure.resetEstimated, false);
});

test('the seed is data only: every entry is complete, sourced and free of account identifiers', () => {
  const kinds = new Set(['rest', 'cli', 'local', 'mcp', 'manual']);
  const ids = new Set();
  for (const s of seed.services) {
    assert.ok(!ids.has(s.id), `duplicate id ${s.id}`);
    ids.add(s.id);
    for (const field of ['id', 'name', 'use', 'allowance']) assert.ok(s[field], `${s.id}: ${field}`);
    assert.ok(['monthly', 'billing-cycle', 'rolling', 'none', 'unknown', 'interval'].includes(s.reset?.type), `${s.id}: reset.type`);
    assert.ok(kinds.has(s.check?.kind), `${s.id}: check.kind`);
    assert.ok([undefined, 'main', 'minor'].includes(s.tier), `${s.id}: tier`);
    if (s.check.parser) assert.ok(PARSERS[s.check.parser], `${s.id}: parser ${s.check.parser}`);
    assert.ok(s.sources?.length, `${s.id}: sources`);
    for (const src of s.sources) assert.ok(src.checked || /not checked/.test(src.source), `${s.id}: each source carries a date or says not checked`);
  }
  const text = JSON.stringify(seed);
  assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, 'no email addresses');
  assert.doesNotMatch(text, /\b(sk|xi|fal|rlwy)_[A-Za-z0-9]{8,}|\b[0-9a-f]{8}-[0-9a-f]{4}-/i, 'no key values or uuids');
});

test('local.json adds an entry the seed lacks and hides one it has', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  const seedFile = path.join(dir, 'seed.json');
  fs.writeFileSync(seedFile, JSON.stringify({ services: [{ id: 'generic', name: 'Generic' }, { id: 'kept', name: 'Kept' }] }));
  fs.writeFileSync(path.join(dir, 'local.json'), JSON.stringify({
    generic: { hidden: true },
    'generic:one': { name: 'Generic · One', check: { kind: 'manual', url: 'https://example.com' } },
    'half-made': { name: 'No check, so no row' },
  }));
  assert.deepEqual(loadEntries(seedFile, path.join(dir, 'local.json')).map((e) => e.id), ['kept', 'generic:one']);
});

test('local.json overrides a seed entry by id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  fs.writeFileSync(path.join(dir, 'local.json'), JSON.stringify({ 'claude-api-credit': { reset: { type: 'billing-cycle', day: 6 } } }));
  const entries = loadEntries(new URL('../claude-home/nebi/credits.json', import.meta.url).pathname, path.join(dir, 'local.json'));
  const credit = entries.find((e) => e.id === 'claude-api-credit');
  assert.equal(credit.reset.day, 6);
  assert.equal(nextReset(credit.reset, at('2026-12-18T00:00:00Z')), at('2027-01-06T00:00:00Z'));
});

test('a plan that renews every N days counts from the last renewal seen, and a balance takes the plan size from the entry', () => {
  const rule = { type: 'interval', days: 30, anchor: '2026-11-23T16:01:00Z' };
  assert.equal(nextReset(rule, at('2026-12-18T12:00:00Z')), at('2026-12-23T16:01:00Z'));
  assert.equal(nextReset(rule, at('2026-12-23T16:01:00Z')), at('2027-01-22T16:01:00Z'), 'the renewal moment itself counts as past');
  assert.equal(nextReset(rule, at('2027-03-01T00:00:00Z')), at('2027-03-23T16:01:00Z'), 'months later it still lands on the 30-day grid, not a calendar day');
  assert.equal(nextReset(rule, at('2026-11-01T00:00:00Z')), at('2026-11-23T16:01:00Z'));
  assert.equal(nextReset({ type: 'interval', days: 30 }, Date.now()), null, 'no renewal seen yet, no date');

  // The Higgsfield check reports credits but not the plan's size.
  const now = at('2026-12-21T12:00:00Z');
  const entry = { id: 'hf', name: 'Higgsfield', allowance: 'plan credits', limit: 600, reset: rule, check: { kind: 'cli', command: ['x'], parser: 'higgsfield' } };
  const [row] = buildRows([entry], { hf: { ok: true, at: now, data: PARSERS.higgsfield({ credits: 450, subscription_plan_type: 'pro' }) } }, now);
  assert.equal(row.limit, 600);
  assert.equal(row.share, 0.75);
  assert.match(row.leftText, /450 of 600 credits \(75%\)/);
  assert.equal(row.mark, true, 'three quarters unused with the renewal two days away');
  const [bare] = buildRows([{ ...entry, limit: undefined, reset: { type: 'interval', days: 30 } }], { hf: { ok: true, at: now, data: PARSERS.higgsfield({ credits: 450 }) } }, now);
  assert.equal(bare.share, null);
  assert.equal(bare.resetText, 'every 30 days, last renewal unset');
});
