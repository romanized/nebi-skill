import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CACHE_MS, PARSERS, buildRows, gather, loadEntries, main, nextReset, readCache, readKeys, readRecorded, record, renderTable, runCheck, shouldMark, toJson, withRecorded, writeCache, zonedTime,
} from '../claude-home/nebi/credits.mjs';
import { PAGES, browserPort, readPage } from '../claude-home/nebi/credits-browser.mjs';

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

test('the cache serves a second run instantly, expires on time, skips failures and yields to --refresh', async () => {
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
  assert.equal(calls, 2, 'a result as old as the cache allows is checked again');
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
  const keys = ['allowance', 'also', 'atReset', 'check', 'checkedAt', 'group', 'id', 'label', 'left', 'name', 'pool', 'problem', 'resetEstimated', 'resetText', 'resetsAt', 'service', 'spendSoon', 'status', 'tier', 'use'];
  for (const row of json.rows) {
    assert.deepEqual(Object.keys(row).sort(), keys, `${row.id} carries every field`);
    assert.deepEqual(Object.keys(row.left).sort(), ['lapsing', 'limit', 'share', 'text', 'unit', 'value']);
  }
  const byId = Object.fromEntries(json.rows.map((row) => [row.id, row]));
  assert.deepEqual(byId.el.left, { text: '367,699 of 396,000 credits (93%)', value: 367699, limit: 396000, unit: 'credits', share: 367699 / 396000, lapsing: null });
  assert.equal(byId.el.resetsAt, new Date(1799219266 * 1000).toISOString());
  assert.equal(byId.el.group, 'tools');
  assert.equal(byId['claude-plans:c'].group, 'plans');
  assert.equal(byId['claude-plans:c'].spendSoon, true);
  assert.deepEqual(byId.runway.left, { text: 'ask the MCP tool', value: null, limit: null, unit: null, share: null, lapsing: null });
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
  const kinds = new Set(['rest', 'cli', 'local', 'browser', 'mcp', 'manual']);
  const ids = new Set();
  for (const s of seed.services) {
    assert.ok(!ids.has(s.id), `duplicate id ${s.id}`);
    ids.add(s.id);
    for (const field of ['id', 'name', 'use', 'allowance']) assert.ok(s[field], `${s.id}: ${field}`);
    assert.ok(['monthly', 'billing-cycle', 'rolling', 'none', 'unknown', 'interval'].includes(s.reset?.type), `${s.id}: reset.type`);
    assert.ok(kinds.has(s.check?.kind), `${s.id}: check.kind`);
    assert.ok([undefined, 'main', 'minor'].includes(s.tier), `${s.id}: tier`);
    if (s.check.parser) assert.ok(PARSERS[s.check.parser], `${s.id}: parser ${s.check.parser}`);
    if (s.check.kind === 'browser') assert.ok(PAGES[s.check.page], `${s.id}: page script ${s.check.page}`);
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
  const entries = loadEntries(fileURLToPath(new URL('../claude-home/nebi/credits.json', import.meta.url)), path.join(dir, 'local.json'));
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

// Shapes of the real answers on 2026-12-19, with made-up names and amounts.
const grant = (over) => ({ program: 'subscription_api_credit', currency: 'USD', status: null, left: 15000, granted: 20000, expiresAt: '2027-01-03T20:26:41Z', ...over });
const consoleEntry = { id: 'claude-api-credit', tier: 'main', name: 'Claude API', allowance: 'x', reset: { type: 'billing-cycle' },
  labels: { 'Long Org Name': 'Ann' }, programs: { subscription_api_credit: '', credit_program_v2: 'startup' }, check: { kind: 'browser', page: 'claude-console', url: 'https://example.com', parser: 'claude-console' } };

test('each Console grant is its own pool, with its own expiry, and a spent one shows 0 until that day', async () => {
  const now = at('2026-12-19T12:00:00Z');
  const answer = { orgs: [
    { org: 'Long Org Name', promo: [grant(), grant({ program: 'credit_program_v2', left: 100000, granted: 100000, expiresAt: '2027-04-09T00:00:00Z' })], bought: [], past: [grant({ status: 'expired', left: 20000, expiresAt: '2026-12-06T00:00:00Z' })] },
    { org: 'Team', promo: [], bought: [grant({ left: 500, granted: 1000, expiresAt: null })], past: [grant({ status: 'used_up', expiresAt: '2027-01-06T00:00:00Z' })] },
  ] };
  const { results } = await gather([consoleEntry], { now, ctx: { keys: {}, readPage: async () => answer } });
  const rows = buildRows([consoleEntry], results, now);
  assert.deepEqual(rows.map((r) => [r.id, r.name, r.value, r.limit, r.share, r.resetsAt]), [
    ['claude-api-credit:ann', 'Claude API · Ann', 150, 200, 0.75, at('2027-01-03T20:26:41Z')],
    ['claude-api-credit:team', 'Claude API · Team', 0, 200, 0, at('2027-01-06T00:00:00Z')],
    ['claude-api-credit:ann-startup', 'Claude API · Ann startup', 1000, 1000, 1, at('2027-04-09T00:00:00Z')],
    ['claude-api-credit:team-bought', 'Claude API · Team bought', 5, 10, 0.5, null],
  ]);
  assert.equal(rows.at(-1).resetText, 'never (prepaid)');
  assert.deepEqual(rows.slice(0, 3).map((r) => r.resetText.startsWith('expires ')), [false, false, true], 'only the programme credit is gone for good');
});

test('Mistral, Runway, Suno, Railway and Parallel answers become pools with the right amount left', () => {
  const shares = (data) => [data].flat().map((d) => [d.name, d.left ?? d.used, d.limit]);
  assert.deepEqual(shares(PARSERS.mistral({ api: { usage_percentage: 25, initial_budget: 12, currency: 'EUR', reset_at: '2027-01-01T00:00:00Z' }, vibe: { usage_percentage: 110, initial_budget: 100, currency: 'EUR', reset_at: null } }, { name: 'Mistral' })),
    [['Mistral · Vibe', 0, 100], ['Mistral · API', 9, 12]], 'a budget past its limit is empty, not negative');
  assert.deepEqual(shares(PARSERS.runway({ limit: 2250, used: 472, resetsAt: '2027-01-07T11:05:00.000Z', bought: 78 }, { name: 'Runway' })), [['Runway', 472, 2250], ['Runway · bought', 78, undefined]]);
  assert.equal(PARSERS.runway({ limit: 2250, used: 0, resetsAt: null, bought: 0 }, { name: 'Runway' }).length, 1, 'no bought credits, no second pool');
  const suno = PARSERS.suno({ suno_account: { credits_remaining: 2400, monthly_limit: 2500, download_credits_remaining: 24 } }, { name: 'Suno' });
  assert.deepEqual(shares(suno), [['Suno', 2400, 2500], ['Suno · downloads', 24, undefined]]);
  assert.equal(PARSERS.parallel('Organization: x\nCredit balance: $1,078.68 (107868¢)\n').left, 1078.68);
  assert.throws(() => PARSERS.parallel('please log in'), /no balance/);
  const now = at('2026-12-19T12:00:00Z');
  const railway = { id: 'railway', name: 'Railway', allowance: 'x', limit: 20, nudge: false, reset: { type: 'billing-cycle' }, check: { kind: 'rest', url: 'https://example.com', parser: 'railway' } };
  const usage = (currentUsage) => ({ ok: true, at: now, data: PARSERS.railway({ data: { workspace: { customer: { currentUsage, billingPeriod: { end: '2026-12-21T12:00:00Z' } } } } }) });
  const [row] = buildRows([railway], { railway: usage(5) }, now);
  assert.equal(row.share, 0.75);
  assert.equal(row.mark, false, 'nobody wants a nudge to burn hosting');
  assert.equal(buildRows([railway], { railway: usage(26) }, now)[0].value, 0, 'usage past the included amount leaves 0');
  assert.throws(() => PARSERS.railway({ errors: [{ message: 'Not Authorized' }] }), /no usage/);
});

test('a POST check fills ids into its body from the key files and sends the key only in the header', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  fs.writeFileSync(path.join(dir, 'a.env'), 'A=1\n');
  fs.writeFileSync(path.join(dir, 'b.env'), 'WS_TOKEN=secret\nWS_ID=abc\n');
  const keys = readKeys([path.join(dir, 'a.env'), path.join(dir, 'b.env'), path.join(dir, 'missing.env')], {});
  assert.deepEqual(keys, { A: '1', WS_TOKEN: 'secret', WS_ID: 'abc' });
  let sent;
  const entry = { id: 'r', check: { kind: 'rest', url: 'https://example.com', keyEnv: 'WS_TOKEN', auth: 'bearer', body: { query: 'query($w:String!){x}', variables: { w: '$WS_ID' } }, parser: 'railway' } };
  await runCheck(entry, { keys, fetch: async (_url, init) => { sent = init; return { ok: false, status: 500 }; } });
  assert.equal(sent.method, 'POST');
  assert.deepEqual(JSON.parse(sent.body).variables, { w: 'abc' });
  assert.equal(sent.headers.Authorization, 'Bearer secret');
  assert.doesNotMatch(sent.body, /secret/);
});

test('when a check breaks, its last good number stays with its date and the reason, but not past the reset', async () => {
  const read = at('2026-12-19T12:00:00Z');
  const cache = { el: { at: read, result: { ok: true, data: PARSERS.elevenlabs(ELEVEN) } } };
  const broken = { keys: { EL_KEY: 'k' }, fetch: async () => ({ ok: false, status: 401 }) };
  const day = read + DAY;
  const next = await gather([restEntry], { now: day, cache, ctx: broken });
  const [row] = buildRows([restEntry], next.results, day);
  assert.equal(row.status, 'recorded');
  assert.equal(row.value, 367699);
  assert.equal(row.checkedAt, read);
  assert.equal(toJson([row], day).rows[0].problem, 'HTTP 401');
  assert.match(row.left, /\(check failed: HTTP 401\)$/);
  assert.deepEqual(next.cache, cache, 'the good result is kept for the next failure too');

  const afterReset = 1799219266000 + DAY;
  const [gone] = buildRows([restEntry], (await gather([restEntry], { now: afterReset, cache, ctx: broken })).results, afterReset);
  assert.equal(gone.value, null, 'last month\'s balance is not this month\'s');
  assert.equal(gone.share, null);
  assert.equal(gone.resetsAt, null);

  // The same holds for a balance somebody noted by hand before a reset.
  const noted = { id: 'n', name: 'Noted', allowance: 'x', reset: { type: 'monthly', day: 1 }, check: { kind: 'mcp', tool: 't' } };
  const note = { n: { at: at('2026-12-20T00:00:00Z'), left: 5, limit: 10 } };
  const rowAt = (now) => buildRows([noted], withRecorded([noted], {}, note), now)[0];
  assert.equal(rowAt(at('2026-12-31T00:00:00Z')).value, 5);
  assert.equal(rowAt(at('2027-01-02T00:00:00Z')).value, null);
  assert.equal(rowAt(at('2027-01-02T00:00:00Z')).resetsAt, at('2027-02-01T00:00:00Z'));
});

test('rows run soonest reset first, then unknown dates, then prepaid', () => {
  const now = at('2026-12-19T12:00:00Z');
  const entry = (id, reset) => ({ id, name: id, allowance: 'x', reset, check: { kind: 'manual', url: 'https://example.com' } });
  const rows = buildRows([entry('a-prepaid', { type: 'none' }), entry('b-unknown', { type: 'unknown' }), entry('c-late', { type: 'monthly', day: 18 }), entry('d-soon', { type: 'monthly', day: 20 })], {}, now);
  assert.deepEqual(rows.map((r) => r.id), ['d-soon', 'c-late', 'b-unknown', 'a-prepaid']);
});

test('Google credits are one pool: what every open grant has left, until the first one lapses', async () => {
  const day = (iso) => [String(at(iso) / 1000)];
  const g = (left, until) => ['grant', 'account', ['EUR', '9', 110000000], ['EUR'], left, 'id', [1], ['1796889600'], day(until)];
  const entry = { id: 'gemini', name: 'Gemini API', allowance: 'x', reset: { type: 'none' }, check: { kind: 'browser', page: 'google-credits', parser: 'google-credits', authuser: 'me@example.com' } };
  let asked;
  const readPage = async (page, options) => { asked = options.authuser; return [[g(['EUR', '9', 110000000], '2027-06-30T00:00:00Z'), g(['EUR', '3', 804000000], '2027-03-11T00:00:00Z'), g(['EUR'], '2027-01-11T00:00:00Z')]]; };
  const now = at('2026-12-19T12:00:00Z');
  const { results } = await gather([entry], { now, ctx: { keys: {}, readPage } });
  const [row] = buildRows([entry], results, now);
  assert.equal(asked, 'me@example.com');
  assert.deepEqual([row.value.toFixed(2), row.limit.toFixed(2), row.unit, row.resetText], ['12.91', '18.22', 'EUR', 'expires 2027-03-11 (81d)']);
  assert.equal(toJson([row], now).rows[0].left.lapsing.toFixed(2), '3.80', 'only the first grant ends on that date');
});

test('Antigravity has one pool per model group: the weekly limit, with the 5-hour one beside it', async () => {
  const bucket = (window, remaining_fraction, rest = {}) => ({ window, remaining_fraction, ...rest });
  const answer = { command: { data: { groups: [
    { name: 'Gemini Models', buckets: [bucket('weekly', 0, { reset_time: '2026-12-19T15:43:04Z' }), bucket('5h', 1, { disabled: true })] },
    { name: 'Claude and GPT models', buckets: [bucket('weekly', 0.2457, { reset_time: '2026-12-19T16:35:24Z' }), bucket('5h', 0.9)] },
  ] } } };
  const entry = { id: 'antigravity', name: 'Antigravity', allowance: 'x', reset: { type: 'rolling' }, check: { kind: 'cli', command: ['agy'], parser: 'antigravity' } };
  const now = at('2026-12-19T12:00:00Z');
  const { results } = await gather([entry], { now, ctx: { keys: {}, exec: async () => JSON.stringify(answer) } });
  assert.deepEqual(buildRows([entry], results, now).map((r) => [r.name, r.leftText, r.share, r.resetsAt]), [
    ['Antigravity · Gemini', 'week 0% left', 0, at('2026-12-19T15:43:04Z')],
    ['Antigravity · Claude', 'week 25% left · 5h 90% left', 0.25, at('2026-12-19T16:35:24Z')],
  ]);
});

test('a row says which service it belongs to and what its date does to what is left', async () => {
  const now = at('2026-12-19T12:00:00Z');
  const entry = (id, over) => ({ id, name: id, allowance: 'x', tier: 'main', reset: { type: 'billing-cycle' }, check: { kind: 'browser', page: id, parser: 'runway' }, ...over });
  const entries = [entry('Runway'), entry('Voices', { stacks: true })];
  const readPage = async () => ({ used: 100, limit: 1000, resetsAt: '2026-12-21T00:00:00Z', bought: 78 });
  const { results } = await gather(entries, { now, ctx: { keys: {}, readPage } });
  const { rows } = toJson(buildRows(entries, results, now), now);
  const seen = Object.fromEntries(rows.map((r) => [r.name, [r.service, r.label, r.atReset, r.spendSoon, r.tier]]));
  assert.deepEqual(seen.Runway, ['Runway', null, 'lapses', true, 'main']);
  assert.deepEqual(seen['Runway · bought'], ['Runway', 'bought', null, false, 'minor']);
  assert.deepEqual(seen.Voices, ['Voices', null, 'adds', false, 'main'], 'stacking credits are never urgent');
});

test('a missing or stopped agent Chrome is a plain reason, not a crash or a hang', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
  const file = path.join(dir, 'agents.json');
  assert.throws(() => browserPort(undefined, file), /no agent Chrome is set up/);
  fs.writeFileSync(file, JSON.stringify({ default: 'main', browsers: { main: { port: 1 } } }));
  assert.equal(browserPort(undefined, file), 1);
  assert.throws(() => browserPort('other', file), /no agent Chrome named other/);
  const before = process.env.NEBI_AGENT_CHROME_HOME;
  process.env.NEBI_AGENT_CHROME_HOME = dir;
  try {
    await assert.rejects(readPage('mistral'), /the agent Chrome is not running/);
    await assert.rejects(readPage('nope'), /no page script/);
  } finally {
    if (before === undefined) delete process.env.NEBI_AGENT_CHROME_HOME; else process.env.NEBI_AGENT_CHROME_HOME = before;
  }
});
