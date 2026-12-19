#!/usr/bin/env node
// credits: what is left on every paid tool and allowance on this Mac, when it resets and how to check it.
// One engine with two faces: agents run it on demand (nothing loads it at session start), and the
// Headroom notch app runs `--json` on a timer to show the same rows to the owner.
//
// Usage: node credits.mjs [service] [--json] [--refresh]
//   (none)     one table, soonest reset first; `*` marks an allowance mostly unused that resets within 3 days
//   <service>  only rows whose id or name contains it, plus each one's notes and sources
//   --json     the same rows as JSON, schema 1: { schema, generatedAt, rows: [{ id, group ("plans" = a Claude
//              account, "tools" = everything else), name ("service · pool"), service, label (the pool, or
//              null), use, allowance, status (ok | cached | not-live |
//              no-key | failed | recorded), tier ("main" = shown in Headroom | "minor" = for agents), pool (its size
//              in a few characters, or null), left: { text, value, limit, unit, share, lapsing (the part of value
//              the date takes, when it is not all) }, resetsAt,
//              resetEstimated, resetText, atReset (what the date does to what is left: "lapses" = lost and
//              refilled, "expires" = lost for good, "adds" = a top-up comes on top; null = no date), checkedAt, spendSoon, check, also, problem (why the last check
//              failed while an older number still shows, or null) }] }. Times are ISO 8601 UTC or null; no
//              field is ever left out. One row is one pool, so a provider can have several ("Runway",
//              "Runway · bought"); undated rows come last, prepaid ones at the very end.
//   --refresh  run every live check now instead of reusing results under 15 minutes old
//   --record <id> --left <n> [--limit <n>] [--unit credits] [--note text] [--resets <ISO date>]
//              note a balance read from a connected tool (a row whose check says "MCP …"), so the next
//              reader and Headroom see it with its date instead of "ask the MCP tool"
//
// The service list is data: credits.json next to this script (master in nebi-skill, public, so no ids or
// keys). Account-specific facts go in ~/.agents/nebi/credits/local.json, an object keyed by service id whose
// fields replace the seed's (for example {"claude-api-credit": {"reset": {"type": "billing-cycle", "day": 6}}}).
// An id the seed lacks adds a whole entry (one Claude API credit row per account), and "hidden": true drops one.
// A plan that renews every N days rather than on a calendar day takes {"reset": {"type": "interval", "days": 30,
// "anchor": "<a renewal that was seen, ISO>"}}; "limit" gives a plan's size when its check reports only a balance.
// Live results are cached in ~/.agents/nebi/credits/cache.json, noted balances in recorded.json beside it. Keys come from the environment, then
// ~/.agents/nebi/secrets/tools.env, and are only ever sent to their own endpoint, never printed.
// Live checks are read-only balance calls, run in parallel with a short timeout, so the table always prints.
// A dashboard with no API for a key is read through the signed-in agent Chrome (check kind "browser",
// credits-browser.mjs). When a check breaks, the last number it gave stays, dated, until its pool resets.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPage } from './credits-browser.mjs';

export const CACHE_MS = 15 * 60 * 1000;
export const SOON_MS = 3 * 86_400_000;
export const UNUSED_SHARE = 0.5;
export const TIMEOUT_MS = 5000;
const DAY = 86_400_000;
// Headroom writes Apple reference dates: seconds since 2001-01-01 UTC.
const APPLE_EPOCH_MS = 978_307_200_000;

const home = () => os.homedir();
const expand = (p) => p.replace(/^~(?=\/|$)/, home());
export const stateDir = () => process.env.NEBI_CREDITS_DIR || path.join(home(), '.agents', 'nebi', 'credits');
export const seedFile = () => process.env.NEBI_CREDITS_SEED || path.join(path.dirname(fileURLToPath(import.meta.url)), 'credits.json');
export const secretsFile = () => process.env.NEBI_SECRETS_FILE || path.join(home(), '.agents', 'nebi', 'secrets', 'tools.env');

// ---------------------------------------------------------------- reset dates

/** Milliseconds a time zone is ahead of UTC at one instant (DST-aware, via Intl). */
export function tzOffset(ms, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in a zone; month is 0-based and may overflow into the next year. */
export function zonedTime(year, month, day, hour, minute, tz) {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - tzOffset(guess, tz);
  const second = guess - tzOffset(first, tz);
  return second;
}

const daysIn = (year, month) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

/** Next reset of a plan that renews every fixed number of days, counted from one renewal that was seen (the anchor). */
function nextInterval(rule, now) {
  const anchor = Date.parse(rule.anchor);
  const step = rule.days * DAY;
  if (!Number.isFinite(anchor) || !(step > 0)) return null;
  return now < anchor ? anchor : anchor + (Math.floor((now - anchor) / step) + 1) * step;
}

/** Next reset instant for a rule, or null when the rule has no fixed date (rolling, none, unknown, a cycle day or anchor not set). */
export function nextReset(rule, now) {
  if (rule?.type === 'interval') return nextInterval(rule, now);
  if (!rule || !['monthly', 'billing-cycle'].includes(rule.type) || !Number.isInteger(rule.day)) return null;
  const tz = rule.tz || 'UTC';
  const [hour, minute] = (rule.time || '00:00').split(':').map(Number);
  const nowParts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric' }).formatToParts(new Date(now));
  const year = Number(nowParts.find((p) => p.type === 'year').value);
  const month = Number(nowParts.find((p) => p.type === 'month').value) - 1;
  for (let k = 0; k < 3; k += 1) {
    const y = year + Math.floor((month + k) / 12);
    const m = (month + k) % 12;
    const at = zonedTime(y, m, Math.min(rule.day, daysIn(y, m)), hour, minute, tz);
    if (at > now) return at;
  }
  return null;
}

// ---------------------------------------------------------------- parsers (real responses, checked 2026-12-18 and 19)
// parser(response, entry, now) gives one pool, or a list of them. A pool in a list has a `key` and a `name`.

const nextMonthUtc = (month) => { const [y, m] = month.split('-').map(Number); return Date.UTC(y, m, 1); };

const isoMs = (s) => (s ? Date.parse(s) : null);
const titled = (entry, detail) => (detail ? `${entry.name} · ${detail}` : entry.name);
/** A row's name is "service · pool"; several pools of one service share the first part. */
const serviceOf = (name) => name.split(' · ')[0];
const labelOf = (name) => name.split(' · ').slice(1).join(' · ') || null;

/** One Console organisation's grants. A spent grant stays, at 0, until the day it would have expired. */
function consoleGrants(org, entry, now) {
  const label = entry.labels?.[org.org] ?? org.org;
  const spent = org.past.filter((g) => g.status !== 'expired' && isoMs(g.expiresAt) > now).map((g) => ({ ...g, left: 0 }));
  const seen = {};
  return [...org.promo, ...org.bought.map((g) => ({ ...g, program: 'bought' })), ...spent].map((g) => {
    const kind = entry.programs?.[g.program] ?? (g.program === 'bought' ? 'bought' : '');
    const id = [label, kind].filter(Boolean).join(' ');
    seen[id] = (seen[id] ?? 0) + 1;
    return {
      key: `${id.toLowerCase().replace(/[^a-z0-9]+/g, '-')}${seen[id] > 1 ? `-${seen[id]}` : ''}`, name: titled(entry, id),
      left: g.left / 100, limit: g.granted / 100, unit: g.currency, resetsAt: isoMs(g.expiresAt), prepaid: !g.expiresAt,
      // The plan's own grant comes back every month; a programme's or a bought one is gone after its date.
      oneTime: Boolean(kind && g.expiresAt),
    };
  });
}

export const PARSERS = {
  'claude-console': (j, entry, now) => j.orgs.flatMap((org) => consoleGrants(org, entry, now)),
  mistral: (j, entry) => [['vibe', 'Vibe'], ['api', 'API']].filter(([id]) => j[id]).map(([id, label]) => {
    const { usage_percentage: used, initial_budget: limit, currency, reset_at: resetsAt } = j[id];
    return { key: id, name: titled(entry, label), left: Math.max(0, limit * (1 - used / 100)), limit, unit: currency, resetsAt: isoMs(resetsAt) };
  }),
  // Monthly grants stack and each lasts a year; Google spends the one that lapses first.
  'google-credits': ([grants]) => {
    const money = ([, units = 0, nanos = 0]) => Number(units) + nanos / 1e9;
    const open = (grants ?? []).map((g) => ({ unit: g[2][0], limit: money(g[2]), left: money(g[4]), until: Number(g[8][0]) * 1000 })).filter((g) => g.left > 0);
    const total = (field) => open.reduce((sum, g) => sum + g[field], 0);
    const until = open.length ? Math.min(...open.map((g) => g.until)) : null;
    const first = open.filter((g) => g.until === until).reduce((sum, g) => sum + g.left, 0);
    // Grants stack and end one by one, so the next date takes only the first of them.
    return { left: total('left'), limit: total('limit'), unit: open[0]?.unit ?? 'USD', resetsAt: until, oneTime: true, lapsing: open.some((g) => g.until !== until) ? first : null };
  },
  // Each model group has a weekly and a 5-hour limit; the weekly one is the pool.
  antigravity: (j, entry) => j.command.data.groups.flatMap(({ name, buckets }) => {
    const window = (id) => buckets.find((b) => b.window === id && !b.disabled);
    const [weekly, short] = [window('weekly'), window('5h')];
    const label = name.split(' ')[0];
    const percent = (b) => Math.round(b.remaining_fraction * 100);
    return weekly ? [{ key: label.toLowerCase(), name: titled(entry, label), left: percent(weekly), limit: 100, unit: '%', resetsAt: isoMs(weekly.reset_time),
      text: `week ${percent(weekly)}% left${short ? ` · 5h ${percent(short)}% left` : ''}` }] : [];
  }),
  runway: (j, entry) => [
    { key: 'plan', name: entry.name, used: j.used, limit: j.limit, unit: 'credits', resetsAt: isoMs(j.resetsAt) },
    ...(j.bought ? [{ key: 'bought', name: titled(entry, 'bought'), left: j.bought, unit: 'credits', prepaid: true, tier: 'minor' }] : []),
  ],
  railway: (j) => {
    const customer = j.data?.workspace?.customer;
    if (!customer) throw new Error('no usage in the answer');
    return { used: customer.currentUsage, unit: 'USD', resetsAt: isoMs(customer.billingPeriod?.end) };
  },
  suno: ({ suno_account: a }, entry) => [
    { key: 'credits', name: entry.name, left: a.credits_remaining, limit: a.monthly_limit, unit: 'credits' },
    { key: 'downloads', name: titled(entry, 'downloads'), left: a.download_credits_remaining, unit: 'downloads' },
    { key: 'visuals', name: titled(entry, 'visuals'), left: a.visuals_credits_remaining, unit: 'credits', tier: 'minor' },
  ].filter((pool) => typeof pool.left === 'number'),
  parallel: (text) => {
    const cents = text.match(/\((\d+)¢\)/);
    if (!cents) throw new Error('no balance in the answer');
    return { left: Number(cents[1]) / 100, unit: 'USD' };
  },
  elevenlabs: (j) => ({ used: j.character_count, limit: j.character_limit, unit: 'credits', plan: j.tier,
    resetsAt: j.next_character_count_reset_unix ? j.next_character_count_reset_unix * 1000 : null }),
  fal: (j) => ({ left: j.credits?.current_balance, unit: j.credits?.currency || 'USD' }),
  higgsfield: (j) => ({ left: j.credits, unit: 'credits', plan: j.subscription_plan_type }),
  tikhub: (j) => ({ left: j.user_data?.balance, unit: 'USD', extra: `+ ${j.user_data?.free_credit} free credit` }),
  firecrawl: (j) => ({ left: j.data?.remainingCredits, limit: j.data?.planCredits, unit: 'credits',
    resetsAt: j.data?.billingPeriodEnd ? Date.parse(j.data.billingPeriodEnd) : null }),
  'actions-budget': (j) => ({ used: j.used, limit: j.quota, unit: 'min', extra: `pace ${j.verdict}, ${j.dailyBudget} min/day`,
    resetsAt: j.month ? nextMonthUtc(j.month) : null }),
  // One row per account. Labels come from the local snapshot at run time, never from the seed.
  headroom: (j) => (j.accounts || []).map((a) => {
    const limit = (id) => (a.limits || []).find((l) => l.id === id);
    const at = (s) => (typeof s === 'number' ? APPLE_EPOCH_MS + s * 1000 : null);
    const session = limit('session');
    const weekly = limit('weekly');
    const parts = [];
    if (session) parts.push(`5h ${100 - session.percent}% left${session.resetsAt ? ` (resets ${hhmm(at(session.resetsAt))})` : ''}`);
    if (weekly) parts.push(`week ${100 - weekly.percent}% left`);
    return {
      key: a.account?.id || a.account?.label,
      name: `Claude ${a.account?.label ?? '?'}`,
      allowance: `${a.account?.plan ?? 'plan'}: 5-hour window + weekly limit`,
      text: parts.join(' · ') || 'no limits reported',
      share: weekly ? (100 - weekly.percent) / 100 : null,
      resetsAt: at(weekly?.resetsAt ?? a.weeklyReset),
      checkedAt: at(a.updatedAt ?? j.generatedAt),
    };
  }),
};

// ---------------------------------------------------------------- live checks

/** NAME=value pairs from env files; the process environment wins. Values are never logged. */
export function readKeys(files = secretsFile(), env = process.env) {
  const keys = {};
  for (const file of [files].flat()) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/);
        if (m) keys[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
      }
    } catch { /* no such file: its checks report a missing key */ }
  }
  for (const [k, v] of Object.entries(env)) if (v && /^[A-Z0-9_]+$/.test(k)) keys[k] = v;
  return keys;
}

const AUTH = { 'xi-api-key': (k) => ({ 'xi-api-key': k }), bearer: (k) => ({ Authorization: `Bearer ${k}` }), key: (k) => ({ Authorization: `Key ${k}` }) };

/** tools.env, plus the files beside it that some entries keep their key in (`check.keyFile`). */
export const keyFiles = (entries) => [...new Set([secretsFile(), ...entries.filter((e) => e.check?.keyFile).map((e) => path.join(path.dirname(secretsFile()), e.check.keyFile))])];

// An app started from Finder has a bare PATH, so the usual tool folders are always added.
const toolPath = () => [process.env.PATH, path.join(home(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');

const defaultExec = (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 << 20, env: { ...process.env, PATH: toolPath() } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

/** A request body with every "$NAME" value filled in from the keys, so ids stay out of the service list. */
const fillBody = (body, keys) => JSON.stringify(body, (_, v) => (typeof v === 'string' && /^\$[A-Z0-9_]+$/.test(v) ? keys[v.slice(1)] : v));

/** One live check. Returns { ok: true, data } or { ok: false, status, error }; never throws. */
export async function runCheck(entry, ctx) {
  const check = entry.check || {};
  const parse = (response) => PARSERS[check.parser](response, entry, ctx.now ?? Date.now());
  const timeoutMs = check.timeoutMs || ctx.timeoutMs || TIMEOUT_MS;
  try {
    if (check.kind === 'rest') {
      const key = ctx.keys[check.keyEnv];
      if (!key) return { ok: false, status: 'no-key', error: `${check.keyEnv} is not in tools.env` };
      const post = check.body ? { method: 'POST', body: fillBody(check.body, ctx.keys) } : {};
      const headers = { Accept: 'application/json', ...(check.body ? { 'Content-Type': 'application/json' } : {}), ...AUTH[check.auth](key) };
      const res = await ctx.fetch(check.url, { ...post, headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, status: 'failed', error: `HTTP ${res.status}` };
      return { ok: true, data: parse(await res.json()) };
    }
    if (check.kind === 'cli') {
      const [cmd, ...args] = check.command.map(expand);
      const out = await ctx.exec(cmd, args, timeoutMs);
      // Some commands print words around their JSON.
      return { ok: true, data: parse(check.format === 'text' ? out : JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))) };
    }
    if (check.kind === 'local') {
      return { ok: true, data: parse(JSON.parse(ctx.readFile(expand(check.file)))) };
    }
    if (check.kind === 'browser') {
      return { ok: true, data: parse(await ctx.readPage(check.page, { browser: check.browser, authuser: check.authuser, timeoutMs })) };
    }
  } catch (err) {
    const why = err?.name === 'TimeoutError' || err?.killed ? `timed out after ${timeoutMs / 1000}s` : String(err?.message || err).split('\n')[0].slice(0, 80);
    return { ok: false, status: 'failed', error: why };
  }
  return { ok: false, status: 'not-live' };
}

export const isLive = (entry) => ['rest', 'cli', 'local', 'browser'].includes(entry.check?.kind);

export function readCache(file = path.join(stateDir(), 'cache.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).entries || {}; } catch { return {}; }
}

export function writeCache(entries, file = path.join(stateDir(), 'cache.json')) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 1));
  fs.renameSync(tmp, file);
}

export function readRecorded(file = path.join(stateDir(), 'recorded.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).entries || {}; } catch { return {}; }
}

/** Note one balance by hand. Returns the stored record; throws on an unknown id or a missing number. */
export function record(entries, id, fields, now, file = path.join(stateDir(), 'recorded.json')) {
  if (!entries.some((e) => e.id === id)) throw new Error(`no service "${id}". Ids: ${entries.map((e) => e.id).join(', ')}`);
  const num = (v) => (v == null ? undefined : Number(String(v).replace(/,/g, '')));
  const left = num(fields.left);
  if (!Number.isFinite(left)) throw new Error('--left needs a number');
  const limit = num(fields.limit);
  const resetsAt = fields.resets ? Date.parse(fields.resets) : undefined;
  if (fields.resets && !Number.isFinite(resetsAt)) throw new Error('--resets needs a date such as 2027-01-06');
  const entry = { at: now, left, limit: Number.isFinite(limit) ? limit : undefined, unit: fields.unit || 'credits', extra: fields.note || undefined, resetsAt };
  const all = { ...readRecorded(file), [id]: entry };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: all }, null, 1));
  fs.renameSync(tmp, file);
  return entry;
}

/**
 * Noted balances for the entries no script can check (connected tools, dashboards). A live check always
 * wins: a note only fills a row that would otherwise say "ask the MCP tool".
 */
export function withRecorded(entries, results, recorded) {
  const out = { ...results };
  for (const entry of entries) {
    const note = recorded[entry.id];
    if (!note || isLive(entry)) continue;
    out[entry.id] = { ok: true, recorded: true, at: note.at, data: { left: note.left, limit: note.limit, unit: note.unit, extra: note.extra, resetsAt: note.resetsAt } };
  }
  return out;
}

/**
 * Live results for every live entry: fresh cache hits reused unless refresh; only successful network and
 * command checks are cached. A check that fails gives way to its own last good result, dated and with the reason.
 */
export async function gather(entries, { now, refresh = false, cache = {}, ctx }) {
  const results = {};
  const next = { ...cache };
  await Promise.all(entries.filter(isLive).map(async (entry) => {
    // A local file read is free and is the freshest copy there is, so it never goes through the cache.
    const cacheable = entry.check.kind !== 'local';
    if (!cacheable) delete next[entry.id];
    const hit = cacheable ? cache[entry.id] : null;
    if (!refresh && hit && now - hit.at < CACHE_MS) { results[entry.id] = { ...hit.result, at: hit.at, cached: true }; return; }
    const result = await runCheck(entry, { ...ctx, now });
    if (!result.ok && hit) { results[entry.id] = { ...hit.result, at: hit.at, recorded: true, problem: result.error }; return; }
    results[entry.id] = { ...result, at: now };
    if (result.ok && cacheable) next[entry.id] = { at: now, result };
  }));
  return { results, cache: next };
}

// ---------------------------------------------------------------- rows

const fmtNum = (n) => (typeof n === 'number' ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(n));
function hhmm(ms) { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
const stamp = (ms, now) => { const d = new Date(ms); const day = d.toDateString() === new Date(now).toDateString() ? '' : `${d.getMonth() + 1}/${d.getDate()} `; return `${day}${hhmm(ms)}`; };
const isoDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export function howToCheck(entry) {
  const c = entry.check || {};
  if (c.kind === 'rest') return `auto: GET ${new URL(c.url).host} (${c.keyEnv})`;
  if (c.kind === 'cli') return `auto: ${c.command.join(' ')}`;
  if (c.kind === 'local') return 'auto: Headroom snapshot';
  if (c.kind === 'browser') return `auto: ${c.url} (agent Chrome)`;
  if (c.kind === 'mcp') return `MCP ${c.tool}`;
  return c.url || 'unknown';
}

/** Whole percent left; only a full pool reads 100, so "100%" never hides a little spending. */
function pct(share) {
  return share >= 1 ? 100 : Math.min(99, Math.round(share * 100));
}

function resetText(rule, resetsAt, now, { prepaid = rule?.type === 'none', oneTime = false } = {}) {
  if (resetsAt) {
    const ms = Math.max(0, resetsAt - now);
    return `${oneTime ? 'expires ' : ''}${rule?.estimated ? '~' : ''}${isoDay(resetsAt)} (${ms < DAY ? `${Math.floor(ms / 3_600_000)}h` : `${Math.floor(ms / DAY)}d`})`;
  }
  if (prepaid) return 'never (prepaid)';
  if (rule?.type === 'rolling') return `rolling ${rule.hours}h`;
  if (rule?.type === 'billing-cycle') return 'billing day unset';
  if (rule?.type === 'interval') return `every ${rule.days} days, last renewal unset`;
  return 'unknown';
}

/** The `*` mark: at least half the allowance left and a reset within 3 days. */
export const shouldMark = (share, resetsAt, now) => share != null && share >= UNUSED_SHARE && resetsAt != null && resetsAt > now && resetsAt - now <= SOON_MS;

function rowFrom(entry, live, now) {
  const base = { id: entry.id, group: entry.group ?? 'tools', tier: entry.tier ?? 'minor', pool: entry.pool ?? null, resetEstimated: false, name: entry.name, allowance: entry.allowance, how: howToCheck(entry), use: entry.use, reset: entry.reset, check: entry.check, also: entry.also, sources: entry.sources,
    stacks: entry.stacks === true, nudge: entry.nudge ?? true, problem: null, value: null, limit: null, unit: null };
  let resetsAt = nextReset(entry.reset, now);
  // A date worked out from a rule somebody guessed (reset.estimated) is shown as a guess.
  const guessed = (at) => Boolean(entry.reset?.estimated) && at != null;
  const manual = entry.check?.kind === 'mcp' ? 'ask the MCP tool' : 'check the page';
  if (!live) return [{ ...base, left: manual, leftText: manual, status: 'not-live', share: null, checkedAt: null, resetsAt, resetEstimated: guessed(resetsAt), resetText: resetText(entry.reset, resetsAt, now) }];
  if (!live.ok) {
    const left = live.status === 'no-key' ? `no key: ${live.error}` : `check failed: ${live.error}`;
    return [{ ...base, left, leftText: left, status: live.status, share: null, checkedAt: live.at, resetsAt, resetEstimated: guessed(resetsAt), resetText: resetText(entry.reset, resetsAt, now) }];
  }
  const rows = Array.isArray(live.data) ? live.data : [live.data];
  return rows.map((d) => {
    resetsAt = d.prepaid ? null : d.resetsAt ?? nextReset(entry.reset, now);
    const named = { ...base, id: d.key ? `${entry.id}:${d.key}` : entry.id, name: d.name ?? entry.name, tier: d.tier ?? base.tier, problem: live.problem ?? null };
    // An old number says nothing once its pool has reset, so it goes instead of passing for today's balance.
    const readUntil = d.prepaid ? null : d.resetsAt ?? nextReset(entry.reset, live.at);
    if (live.recorded && readUntil != null && readUntil <= now) {
      resetsAt = nextReset(entry.reset, now);
      const text = `not read since the last reset${live.problem ? `: ${live.problem}` : ''}`;
      return { ...named, left: text, leftText: text, status: 'not-live', share: null, checkedAt: live.at, resetsAt, resetEstimated: guessed(resetsAt), resetText: resetText(entry.reset, resetsAt, now) };
    }
    // A check that reports a balance but not the plan's size takes the size from the entry (`limit`).
    const limit = d.limit ?? entry.limit ?? null;
    const left = d.left ?? (limit != null && d.used != null ? Math.max(0, limit - d.used) : undefined);
    const share = d.share ?? (limit ? left / limit : null);
    const text = d.text ?? [
      limit != null ? `${fmtNum(left)} of ${fmtNum(limit)} ${d.unit} (${pct(share)}%)` : `${fmtNum(left)} ${d.unit}`,
      d.extra,
    ].filter(Boolean).join(' ');
    return {
      ...named,
      allowance: d.allowance ?? (d.plan ? `${d.plan}: ${entry.allowance}` : entry.allowance),
      left: `${text} @${stamp(d.checkedAt ?? live.at, now)}${live.problem ? ` (check failed: ${live.problem})` : ''}`,
      leftText: text, value: typeof left === 'number' ? left : null, limit, unit: d.unit ?? null,
      status: live.recorded ? 'recorded' : live.cached ? 'cached' : 'ok',
      share, checkedAt: d.checkedAt ?? live.at, resetsAt,
      resetEstimated: d.resetsAt == null && guessed(resetsAt),
      resetText: resetText(entry.reset, resetsAt, now, { prepaid: d.prepaid, oneTime: d.oneTime }),
      oneTime: Boolean(d.oneTime), lapsing: d.lapsing ?? null,
    };
  });
}

/** What a pool's date does to what is left: "lapses" (lost, then refilled), "expires" (lost for good), "adds" (a top-up comes on top), or null without a date. */
const atReset = (r) => (r.resetsAt == null ? null : r.oneTime ? 'expires' : r.stacks ? 'adds' : 'lapses');

export function buildRows(entries, results, now) {
  // "nudge": false keeps the spend-it mark off a pool nobody wants to burn, such as hosting.
  const rows = entries.flatMap((e) => rowFrom(e, results[e.id], now)).map((r) => ({ ...r, mark: r.nudge && !r.stacks && shouldMark(r.share, r.resetsAt, now) }));
  // Soonest reset first, then rows without a known date, then prepaid balances.
  const order = (r) => r.resetsAt ?? (r.resetText.startsWith('never') ? Number.MAX_VALUE : Number.MAX_SAFE_INTEGER);
  return rows.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
}

/**
 * The machine contract (schema 1) that Headroom and parsing agents read. Add fields freely; renaming or
 * removing one is a new schema number, because the Headroom app decodes these names.
 */
export function toJson(rows, now) {
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  return {
    schema: 1,
    generatedAt: iso(now),
    rows: rows.map((r) => ({
      id: r.id, group: r.group, tier: r.tier, name: r.name, service: serviceOf(r.name), label: labelOf(r.name), use: r.use ?? null, allowance: r.allowance, pool: r.pool, status: r.status,
      left: { text: r.leftText, value: r.value, limit: r.limit, unit: r.unit, share: r.share ?? null, lapsing: r.lapsing ?? null },
      resetsAt: iso(r.resetsAt), resetEstimated: r.resetEstimated, resetText: r.resetText, atReset: atReset(r), checkedAt: iso(r.checkedAt),
      spendSoon: r.mark, check: r.how, also: r.also ?? null, problem: r.problem,
    })),
  };
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function renderTable(rows, now) {
  const head = ['', 'service', 'allowance', 'left now (@checked)', 'resets', 'check live'];
  const body = rows.map((r) => [r.mark ? '*' : '', r.name, clip(r.allowance, 48), r.left, r.resetText, r.how]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join(' | ').trimEnd();
  const out = [line(head), widths.map((w) => '-'.repeat(w)).join('-+-'), ...body.map(line)];
  if (rows.some((r) => r.mark)) out.push('', '* over half unused and resets within 3 days: spend it before the reset.');
  if (rows.some((r) => r.check?.kind === 'mcp')) out.push('A row checked through an MCP tool: after you read its balance, note it with credits.mjs --record <id> --left <n> [--limit <n>].');
  out.push(`(${new Date(now).toISOString().slice(0, 16)}Z; live rows cached 15 min, --refresh to recheck; credits.mjs <service> for notes and sources)`);
  return out.join('\n');
}

export function renderDetails(rows) {
  return rows.map((r) => [
    `## ${r.name} (${r.id})`,
    `use: ${r.use}`,
    `allowance: ${r.allowance}`,
    `reset: ${r.reset?.type}${r.reset?.day ? ` day ${r.reset.day} ${r.reset.time || '00:00'} ${r.reset.tz || 'UTC'}` : ''}${r.reset?.note ? ` (${r.reset.note})` : ''}`,
    `check: ${r.how}${r.check?.note ? ` (${r.check.note})` : ''}`,
    r.also ? `also: ${r.also}` : null,
    ...(r.sources || []).map((s) => `source: ${s.fact}: ${s.source}${s.checked ? ` [${s.checked}]` : ''}`),
  ].filter(Boolean).join('\n')).join('\n\n');
}

// ---------------------------------------------------------------- command line

export function loadEntries(file = seedFile(), localFile = path.join(stateDir(), 'local.json')) {
  const services = JSON.parse(fs.readFileSync(file, 'utf8')).services;
  let local = {};
  try { local = JSON.parse(fs.readFileSync(localFile, 'utf8')); } catch { /* optional */ }
  const seeded = new Set(services.map((s) => s.id));
  // An id the seed lacks is a whole new entry; it needs at least a name and a check to make a row.
  const added = Object.entries(local).filter(([id, e]) => !seeded.has(id) && e?.name && e?.check).map(([id, e]) => ({ id, ...e }));
  return [...services.map((s) => ({ ...s, ...(local[s.id] || {}) })), ...added].filter((e) => !e.hidden);
}

/** --help prints this file's own header comment, so the two cannot drift apart. */
function helpText() {
  const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
  return lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n');
}

export async function main(argv = process.argv.slice(2), { now = Date.now(), ctx: given = {}, out = console.log } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { out(helpText()); return 0; }
  const all = loadEntries();
  const option = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--record')) {
    try {
      const id = option('record');
      const saved = record(all, id, { left: option('left'), limit: option('limit'), unit: option('unit'), note: option('note'), resets: option('resets') }, now);
      out(`Noted ${id}: ${fmtNum(saved.left)}${saved.limit ? ` of ${fmtNum(saved.limit)}` : ''} ${saved.unit}. It shows until a live check replaces it.`);
      return 0;
    } catch (err) { out(`Not noted: ${err.message}`); return 1; }
  }
  // The filter is the first word that is neither an option nor an option's value.
  const valued = new Set(['--record', '--left', '--limit', '--unit', '--note', '--resets']);
  const filter = argv.find((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1]))?.toLowerCase();
  const entries = filter ? all.filter((e) => e.id.includes(filter) || e.name.toLowerCase().includes(filter)) : all;
  if (!entries.length) { out(`No service matches "${filter}". Ids: ${all.map((e) => e.id).join(', ')}`); return 1; }
  const ctx = { keys: readKeys(keyFiles(entries)), fetch: globalThis.fetch, exec: defaultExec, readPage, readFile: (f) => fs.readFileSync(f, 'utf8'), timeoutMs: TIMEOUT_MS, ...given };
  const { results, cache } = await gather(entries, { now, refresh: argv.includes('--refresh'), cache: readCache(), ctx });
  try { writeCache(cache); } catch { /* a read-only state folder still prints the table */ }
  const rows = buildRows(entries, withRecorded(entries, results, readRecorded()), now);
  if (argv.includes('--json')) out(JSON.stringify(toJson(rows, now), null, 1));
  else out(filter ? `${renderTable(rows, now)}\n\n${renderDetails(rows)}` : renderTable(rows, now));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().then((code) => { process.exitCode = code; });
}
