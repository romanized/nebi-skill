#!/usr/bin/env node
// credits: what is left on every paid tool and allowance on this Mac, when it resets and how to check it.
// One engine with two faces: agents run it on demand (nothing loads it at session start), and the
// Headroom notch app runs `--json` on a timer to show the same rows to the owner.
//
// Usage: node credits.mjs [service] [--json] [--refresh]
//   (none)     one table, soonest reset first; `*` marks an allowance mostly unused that resets within 3 days
//   <service>  only rows whose id or name contains it, plus each one's notes and sources
//   --json     the same rows as JSON, schema 1: { schema, generatedAt, rows: [{ id, group ("plans" = a Claude
//              account, "tools" = everything else), name, use, allowance, status (ok | cached | not-live |
//              no-key | failed | recorded), tier ("main" = a pool worth watching | "minor"), pool (its size
//              in a few characters, or null), left: { text, value, limit, unit, share }, resetsAt,
//              resetEstimated, resetText, checkedAt, spendSoon, check, also }] }. Times are ISO 8601 UTC or
//              null; no field is ever left out.
//   --refresh  run every live check now instead of reusing results under an hour old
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
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_MS = 60 * 60 * 1000;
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

// ---------------------------------------------------------------- parsers (real responses, checked 2026-12-18)

const nextMonthUtc = (month) => { const [y, m] = month.split('-').map(Number); return Date.UTC(y, m, 1); };

export const PARSERS = {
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

/** NAME=value pairs from an env file; the process environment wins. Values are never logged. */
export function readKeys(file = secretsFile(), env = process.env) {
  const keys = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/);
      if (m) keys[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no secrets file: every rest check reports a missing key */ }
  for (const [k, v] of Object.entries(env)) if (v && /^[A-Z0-9_]+$/.test(k)) keys[k] = v;
  return keys;
}

const AUTH = { 'xi-api-key': (k) => ({ 'xi-api-key': k }), bearer: (k) => ({ Authorization: `Bearer ${k}` }), key: (k) => ({ Authorization: `Key ${k}` }) };

const defaultExec = (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 << 20, env: process.env }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

/** One live check. Returns { ok: true, data } or { ok: false, status, error }; never throws. */
export async function runCheck(entry, ctx) {
  const check = entry.check || {};
  const parser = PARSERS[check.parser];
  const timeoutMs = check.timeoutMs || ctx.timeoutMs || TIMEOUT_MS;
  try {
    if (check.kind === 'rest') {
      const key = ctx.keys[check.keyEnv];
      if (!key) return { ok: false, status: 'no-key', error: `${check.keyEnv} is not in tools.env` };
      const res = await ctx.fetch(check.url, { headers: { Accept: 'application/json', ...AUTH[check.auth](key) }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, status: 'failed', error: `HTTP ${res.status}` };
      return { ok: true, data: parser(await res.json()) };
    }
    if (check.kind === 'cli') {
      const [cmd, ...args] = check.command.map(expand);
      const out = await ctx.exec(cmd, args, timeoutMs);
      return { ok: true, data: parser(JSON.parse(out.slice(out.indexOf('{')))) };
    }
    if (check.kind === 'local') {
      return { ok: true, data: parser(JSON.parse(ctx.readFile(expand(check.file)))) };
    }
  } catch (err) {
    const why = err?.name === 'TimeoutError' || err?.killed ? `timed out after ${timeoutMs / 1000}s` : String(err?.message || err).split('\n')[0].slice(0, 80);
    return { ok: false, status: 'failed', error: why };
  }
  return { ok: false, status: 'not-live' };
}

export const isLive = (entry) => ['rest', 'cli', 'local'].includes(entry.check?.kind);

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

/** Live results for every live entry: fresh cache hits reused unless refresh; only successful network and command checks are cached. */
export async function gather(entries, { now, refresh = false, cache = {}, ctx }) {
  const results = {};
  const next = { ...cache };
  await Promise.all(entries.filter(isLive).map(async (entry) => {
    // A local file read is free and is the freshest copy there is, so it never goes through the cache.
    const cacheable = entry.check.kind !== 'local';
    if (!cacheable) delete next[entry.id];
    const hit = cacheable ? cache[entry.id] : null;
    if (!refresh && hit && now - hit.at < CACHE_MS) { results[entry.id] = { ...hit.result, at: hit.at, cached: true }; return; }
    const result = await runCheck(entry, ctx);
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
  if (c.kind === 'mcp') return `MCP ${c.tool}`;
  return c.url || 'unknown';
}

/** Whole percent left; only a full pool reads 100, so "100%" never hides a little spending. */
function pct(share) {
  return share >= 1 ? 100 : Math.min(99, Math.round(share * 100));
}

function resetText(rule, resetsAt, now) {
  if (resetsAt) {
    const ms = Math.max(0, resetsAt - now);
    return `${rule?.estimated ? '~' : ''}${isoDay(resetsAt)} (${ms < DAY ? `${Math.floor(ms / 3_600_000)}h` : `${Math.floor(ms / DAY)}d`})`;
  }
  if (rule?.type === 'none') return 'never (prepaid)';
  if (rule?.type === 'rolling') return `rolling ${rule.hours}h`;
  if (rule?.type === 'billing-cycle') return 'billing day unset';
  if (rule?.type === 'interval') return `every ${rule.days} days, last renewal unset`;
  return 'unknown';
}

/** The `*` mark: at least half the allowance left and a reset within 3 days. */
export const shouldMark = (share, resetsAt, now) => share != null && share >= UNUSED_SHARE && resetsAt != null && resetsAt > now && resetsAt - now <= SOON_MS;

function rowFrom(entry, live, now) {
  const base = { id: entry.id, group: entry.group ?? 'tools', tier: entry.tier ?? 'minor', pool: entry.pool ?? null, resetEstimated: false, name: entry.name, allowance: entry.allowance, how: howToCheck(entry), use: entry.use, reset: entry.reset, check: entry.check, also: entry.also, sources: entry.sources,
    value: null, limit: null, unit: null };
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
    resetsAt = d.resetsAt ?? nextReset(entry.reset, now);
    // A check that reports a balance but not the plan's size takes the size from the entry (`limit`).
    const limit = d.limit ?? entry.limit ?? null;
    const left = d.left ?? (limit != null && d.used != null ? limit - d.used : undefined);
    const share = d.share ?? (limit ? left / limit : null);
    const text = d.text ?? [
      limit != null ? `${fmtNum(left)} of ${fmtNum(limit)} ${d.unit} (${pct(share)}%)` : `${fmtNum(left)} ${d.unit}`,
      d.extra,
    ].filter(Boolean).join(' ');
    return {
      ...base,
      id: d.key ? `${entry.id}:${d.key}` : entry.id,
      name: d.name ?? entry.name,
      allowance: d.allowance ?? (d.plan ? `${d.plan}: ${entry.allowance}` : entry.allowance),
      left: `${text} @${stamp(d.checkedAt ?? live.at, now)}`,
      leftText: text, value: typeof left === 'number' ? left : null, limit, unit: d.unit ?? null,
      status: live.recorded ? 'recorded' : live.cached ? 'cached' : 'ok',
      share, checkedAt: d.checkedAt ?? live.at, resetsAt,
      resetEstimated: d.resetsAt == null && guessed(resetsAt),
      resetText: resetText(entry.reset, resetsAt, now),
    };
  });
}

export function buildRows(entries, results, now) {
  const rows = entries.flatMap((e) => rowFrom(e, results[e.id], now)).map((r) => ({ ...r, mark: shouldMark(r.share, r.resetsAt, now) }));
  return rows.sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity) || a.name.localeCompare(b.name));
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
      id: r.id, group: r.group, tier: r.tier, name: r.name, use: r.use ?? null, allowance: r.allowance, pool: r.pool, status: r.status,
      left: { text: r.leftText, value: r.value, limit: r.limit, unit: r.unit, share: r.share ?? null },
      resetsAt: iso(r.resetsAt), resetEstimated: r.resetEstimated, resetText: r.resetText, checkedAt: iso(r.checkedAt),
      spendSoon: r.mark, check: r.how, also: r.also ?? null,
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
  out.push(`(${new Date(now).toISOString().slice(0, 16)}Z; live rows cached 1 h, --refresh to recheck; credits.mjs <service> for notes and sources)`);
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
  const ctx = { keys: readKeys(), fetch: globalThis.fetch, exec: defaultExec, readFile: (f) => fs.readFileSync(f, 'utf8'), timeoutMs: TIMEOUT_MS, ...given };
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
