#!/usr/bin/env node
// GitHub Actions minutes used this month against the plan quota, paced across the month.
// Read-only; needs only `gh`.
//
// Usage: node actions-budget.mjs [--quota 3000] [--owner <login>] [--repo <name>]
//          [--brief | --json | --check | --audit] [--refresh]
//   (none)    one block: used/quota, pace line, daily budget, verdict, top repos
//   --brief   one line
//   --json    the pace record as JSON
//   --check   exit 0 OK, 1 SLOW, 2 STOP (prints the brief line), for scripts
//   --audit   read every private repo's workflow files and rank the minute-wasters
//   --refresh ignore the 20-minute verdict cache (brief/json/check read it by default)
//   --help    print this text and exit (also -h)
//   --break-glass <owner/repo>  let actions-guard pass CI commands for that repo until midnight UTC.
//             Nebi only: it needs a terminal, which an agent's shell does not have.
// Test seams: --used <min> and --now <ISO date> replace the measurement and the clock.
//
// Pacing: 10% of the quota is kept as a reserve for the month's last days. The pace line is
// (quota - reserve) x elapsed fraction of the month (UTC days, today counted). OK while used is
// at or under the line, SLOW above it, STOP at the reserve or beyond 1.5x the line.
// The verdict is cached in ~/.agents/nebi/state/actions-pace.json so hooks never wait on GitHub.
// Only a default run is cached: --repo, --used, --quota, --now, --owner or a bad number never touch it.
//
// Exact figures need the `user` scope (gh auth refresh -h github.com -s user); without it the
// script estimates from job timings and caches finished runs, so a second run only fetches new ones.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_QUOTA = 3000;
export const RESERVE_FRACTION = 0.1;
export const CACHE_MS = 20 * 60 * 1000;
export const EXIT_CODES = { OK: 0, SLOW: 1, STOP: 2 };

export const stateDir = () => process.env.NEBI_STATE_DIR || path.join(os.homedir(), '.agents', 'nebi', 'state');
export const paceFile = () => path.join(stateDir(), 'actions-pace.json');
export const breakGlassFile = () => path.join(stateDir(), 'actions-break-glass.json');

/** Opens the CI break-glass for one repo for the rest of the UTC day; older days are dropped. */
export function openBreakGlass(slug, now, { tty = Boolean(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
  if (!tty) throw new Error('--break-glass runs only in a terminal: Nebi opens it, an agent cannot');
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug ?? '')) throw new Error('--break-glass needs <owner>/<repo>');
  const today = now.toISOString().slice(0, 10);
  let map = {};
  try { map = JSON.parse(fs.readFileSync(breakGlassFile(), 'utf8')); } catch { /* none yet */ }
  map = Object.fromEntries(Object.entries(map).filter(([, day]) => day === today));
  map[slug] = today;
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(breakGlassFile(), JSON.stringify(map));
  return `CI commands for ${slug} pass the actions guard until midnight UTC (${today}).`;
}
export const monthOf = (now) => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

/** The pace maths for one moment; `used` and `now` are injected so the result is repeatable. */
export function computePace({ used, quota = DEFAULT_QUOTA, now = new Date() }) {
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const day = now.getUTCDate();
  const reserve = Math.round(quota * RESERVE_FRACTION);
  const spendable = quota - reserve;
  const paceLine = (spendable * day) / days;
  const daysLeft = days - day + 1;
  const dailyBudget = Math.max(0, (spendable - used) / daysLeft);
  let verdict = 'OK';
  if (used >= spendable || used > 1.5 * paceLine) verdict = 'STOP';
  else if (used > paceLine) verdict = 'SLOW';
  return {
    month: monthOf(now), day, days, daysLeft, quota, reserve, used,
    paceLine: Math.round(paceLine), dailyBudget: Math.round(dailyBudget), verdict,
  };
}

const ADVICE = {
  OK: 'On pace. Push when a step is finished and checked locally.',
  SLOW: 'Ahead of pace. Verify locally first, batch commits into one push, keep PRs as drafts, avoid re-runs.',
  STOP: 'Out of pace or into the reserve. Hold pushes to private repos; ask Nebi before starting any CI.',
};

export function briefLine(p) {
  return `Actions ${p.verdict}: ${p.used}/${p.quota} min used, pace line ${p.paceLine}, ${p.dailyBudget} min/day left (${p.daysLeft} days incl. today)`;
}

export function formatBlock(p, source, topRepos = []) {
  const lines = [
    `Actions ${p.month}: ${p.used} / ${p.quota} min (${Math.round((p.used / p.quota) * 100)}%) [${source}]`,
    `  Pace line, day ${p.day}/${p.days}: ${p.paceLine} min (reserve ${p.reserve} min kept for the last days)`,
    `  Daily budget: ${p.dailyBudget} min/day for the ${p.daysLeft} days left, today included`,
    `  Verdict: ${p.verdict}. ${ADVICE[p.verdict]}`,
  ];
  if (topRepos.length) {
    lines.push('  Per repo this month (top 5):');
    for (const [name, min] of topRepos) lines.push(`    ${String(min).padStart(5)} min  ${name}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- the 20-minute verdict cache

export function readPaceCache(now = new Date(), quota = DEFAULT_QUOTA) {
  try {
    const rec = JSON.parse(fs.readFileSync(paceFile(), 'utf8'));
    if (rec.month !== monthOf(now) || rec.quota !== quota) return null;
    if (!(now.getTime() - rec.at < CACHE_MS) || rec.at > now.getTime()) return null;
    return rec;
  } catch { return null; }
}

export function writePaceCache(record) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const tmp = `${paceFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, paceFile());
}

// ---------------------------------------------------------------- measuring minutes

const opts = { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] };
const gh = (p) => JSON.parse(execFileSync('gh', ['api', p], opts));
const ghLines = (p, jq) => execFileSync('gh', ['api', '--paginate', p, '--jq', jq], opts)
  .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

const mult = (labels) => (labels.some((l) => /macos/i.test(l)) ? 10 : labels.some((l) => /windows/i.test(l)) ? 2 : 1);

/** Exact numbers from the billing API (needs the `user` scope); throws without it. */
function billingUsage(owner, now) {
  const items = gh(`/users/${owner}/settings/billing/usage/summary?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}&product=Actions`).usageItems || [];
  const used = Math.round(items.filter((i) => i.unitType === 'Minutes').reduce((a, i) => a + i.grossQuantity, 0));
  return { used, perRepo: {}, source: 'billing API' };
}

/**
 * Estimate: private repos only (public repos on standard runners are free), each job rounded
 * up to a whole minute, macOS x10 and Windows x2. Finished runs are cached per month.
 */
function estimateUsage(owner, now, onlyRepo) {
  const month = monthOf(now);
  const since = `${month}-01`;
  const cacheFile = path.join(stateDir(), `actions-minutes-${month}.json`);
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  const listed = JSON.parse(execFileSync('gh', ['repo', 'list', owner, '--limit', '300', '--visibility', 'private', '--json', 'name,pushedAt'], opts));
  if (onlyRepo && !listed.some((r) => r.name === onlyRepo)) console.error(`(no private repo named "${onlyRepo}" under ${owner}: check the name; counting 0 minutes)`);
  const repos = listed.filter((r) => r.pushedAt >= since && (!onlyRepo || r.name === onlyRepo));
  const perRepo = {};
  let used = 0;
  for (const { name } of repos) {
    for (const run of ghLines(`/repos/${owner}/${name}/actions/runs?created=>=${since}&per_page=100`, '.workflow_runs[]|{id,name,status}')) {
      const key = `${name}#${run.id}`;
      let min = cache[key];
      if (min === undefined) {
        min = 0;
        for (const j of ghLines(`/repos/${owner}/${name}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, '.jobs[]|{runner_name,started_at,completed_at,labels}')) {
          if (!j.runner_name || !j.started_at || !j.completed_at) continue; // skipped or refused for billing
          min += Math.ceil((Date.parse(j.completed_at) - Date.parse(j.started_at)) / 60000) * mult(j.labels);
        }
        if (run.status === 'completed') cache[key] = min;
      }
      perRepo[name] = (perRepo[name] || 0) + min;
      used += min;
    }
  }
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  return { used, perRepo, source: 'estimate' };
}

function measure(owner, now, onlyRepo) {
  try { return billingUsage(owner, now); }
  catch {
    console.error('(billing API unavailable without the `user` scope; estimating from job timings)');
    return estimateUsage(owner, now, onlyRepo);
  }
}

const topOf = (perRepo, n = 5) => Object.entries(perRepo).filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1]).slice(0, n);

/** Pace record (with source and top repos) for a usage reading. */
export function buildRecord(usage, { quota, now }) {
  return { ...computePace({ used: usage.used, quota, now }), at: now.getTime(), source: usage.source, topRepos: topOf(usage.perRepo) };
}

// ---------------------------------------------------------------- workflow audit

const stripComment = (s) => s.replace(/(^|\s)#.*$/, '');
const indentOf = (s) => s.length - s.trimStart().length;
const isBlank = (s) => stripComment(s).trim() === '';

/** The text after `key:` and the lines nested under a top-level key, or null when the key is absent. */
function topBlock(lines, key) {
  const head = new RegExp(`^["']?${key}["']?\\s*:(.*)$`);
  const at = lines.findIndex((l) => head.test(l));
  if (at < 0) return null;
  const body = [];
  for (let i = at + 1; i < lines.length; i++) {
    if (!isBlank(lines[i]) && indentOf(lines[i]) === 0 && !/^\s*-/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return { inline: stripComment(lines[at].match(head)[1]).trim(), body };
}

/** Child blocks of a mapping body: [{ key, inline, body }] at the body's first indent. */
function children(body) {
  const first = body.find((l) => !isBlank(l));
  if (!first) return [];
  const ind = indentOf(first);
  const out = [];
  for (const line of body) {
    if (isBlank(line)) { out.at(-1)?.body.push(line); continue; }
    const m = indentOf(line) === ind && line.trim().match(/^["']?([\w.-]+)["']?\s*:(.*)$/);
    if (m) out.push({ key: m[1], inline: stripComment(m[2]).trim(), body: [] });
    else out.at(-1)?.body.push(line);
  }
  return out;
}

const cronField = (f, lo, hi) => {
  const values = new Set();
  for (const part of f.split(',')) {
    const [range, step] = part.split('/');
    let [a, b] = range === '*' ? [lo, hi] : range.split('-').map(Number);
    if (b === undefined || Number.isNaN(b)) b = step ? hi : a;
    for (let v = a; v <= b; v += Number(step) || 1) values.add(v);
  }
  return values.size;
};

/** Runs per week for a five-field cron expression (0 when it cannot be read). */
export function cronRunsPerWeek(expr) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return 0;
  try {
    const perDay = cronField(f[0], 0, 59) * cronField(f[1], 0, 23);
    const names = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
    const dowText = f[4].toUpperCase().replace(/[A-Z]{3}/g, (n) => names[n] ?? n).replace(/\b7\b/g, '0');
    const dow = f[4] === '*' ? 7 : cronField(dowText, 0, 6);
    const dom = f[2] === '*' ? 7 : (cronField(f[2], 1, 31) * 7) / 30.4;
    const days = f[2] === '*' && f[4] === '*' ? 7 : f[2] === '*' ? dow : f[4] === '*' ? dom : Math.max(dow, dom);
    return perDay * days;
  } catch { return 0; }
}

const WEIGHTS = { macos: 10, windows: 4, cron: 6, 'no-concurrency': 3, 'push-any-branch': 3, 'no-timeout': 2, 'no-paths': 2 };

/** Minute-wasters in one workflow file: [{ id, text }]. Reads the YAML by shape, no parser needed. */
export function analyzeWorkflow(yaml) {
  const lines = yaml.replace(/\r/g, '').split('\n');
  const flags = [];
  const add = (id, text) => flags.push({ id, text, weight: WEIGHTS[id] });

  const conc = topBlock(lines, 'concurrency');
  const concText = conc ? `${conc.inline}\n${conc.body.join('\n')}` : '';
  if (!/cancel-in-progress\s*:\s*(?!false\b)\S/.test(concText)) add('no-concurrency', 'no concurrency with cancel-in-progress');

  const jobs = topBlock(lines, 'jobs');
  const bare = (jobs ? children(jobs.body) : []).filter((j) => {
    const props = children(j.body);
    return !props.some((p) => p.key === 'uses' || p.key === 'timeout-minutes');
  }).map((j) => j.key);
  if (bare.length) add('no-timeout', `no timeout-minutes: ${bare.join(', ')}`);

  const on = topBlock(lines, 'on') ?? topBlock(lines, 'true');
  let triggers = {};
  if (on) {
    if (on.inline) {
      for (const t of on.inline.replace(/[[\]{}]/g, '').split(',')) if (t.trim()) triggers[t.trim()] = on.inline;
    } else {
      for (const c of children(on.body)) triggers[c.key] = `${c.inline}\n${c.body.join('\n')}`;
    }
  }
  const push = triggers.push;
  if (push !== undefined && !/\bbranches(-ignore)?\b/.test(push) && !/\btags(-ignore)?\b/.test(push)) {
    add('push-any-branch', 'push trigger with no branch filter');
  }
  const codeTriggers = ['push', 'pull_request', 'pull_request_target'].filter((t) => triggers[t] !== undefined);
  if (codeTriggers.length && !codeTriggers.some((t) => /\bpaths(-ignore)?\b/.test(triggers[t]))) {
    add('no-paths', 'no paths/paths-ignore, so docs-only changes run CI');
  }

  const code = lines.map(stripComment).join('\n');
  const mac = code.match(/\bmacos-(?:latest|\d[\w.]*)(?:-(?:xl|large|intel))?/gi);
  const win = code.match(/\bwindows-(?:latest|\d[\w.]*)(?:-(?:arm|large))?/gi);
  if (mac) add('macos', `macOS runner ${[...new Set(mac)].join(', ')} (10x minutes)`);
  if (win) add('windows', `Windows runner ${[...new Set(win)].join(', ')} (2x minutes)`);

  const crons = [...code.matchAll(/cron\s*:\s*["']?([^"'\n]+?)["']?\s*$/gm)].map((m) => m[1]);
  const worst = crons.map((c) => [c, cronRunsPerWeek(c)]).filter(([, n]) => n > 1.01).sort((a, b) => b[1] - a[1])[0];
  if (worst) add('cron', `cron "${worst[0]}" runs about ${Math.round(worst[1])}x a week`);

  return flags;
}

const execFileP = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 30000 }, (err, stdout) => resolve(err ? null : stdout));
});

async function pool(items, size, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

/** Audit every non-archived private repo of the owner that has workflows; worst first. */
export async function auditOwner(owner) {
  const listed = JSON.parse(await execFileP('gh', ['repo', 'list', owner, '--limit', '300', '--visibility', 'private', '--json', 'name,isArchived']) || '[]');
  const repos = listed.filter((r) => !r.isArchived).map((r) => r.name);
  const perRepo = await pool(repos, 6, async (name) => {
    const names = await execFileP('gh', ['api', `repos/${owner}/${name}/contents/.github/workflows`, '--jq', '.[]|select(.type=="file")|.name']);
    if (!names) return [];
    const files = names.trim().split('\n').filter((n) => /\.ya?ml$/.test(n));
    return (await pool(files, 4, async (file) => {
      const yaml = await execFileP('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${owner}/${name}/contents/.github/workflows/${encodeURIComponent(file)}`]);
      if (yaml === null) return null;
      const flags = analyzeWorkflow(yaml);
      return { repo: name, file, flags, score: flags.reduce((a, f) => a + f.weight, 0) };
    })).filter(Boolean);
  });
  return perRepo.flat().sort((a, b) => b.score - a.score || `${a.repo}/${a.file}`.localeCompare(`${b.repo}/${b.file}`));
}

export function formatAudit(rows) {
  if (!rows.length) return 'No private repo has workflow files.';
  const lines = [`Workflow audit: ${rows.length} workflow files, worst first (score = minute-waste weight)`, ''];
  for (const r of rows) {
    lines.push(`${String(r.score).padStart(3)}  ${r.repo} / ${r.file}`);
    if (!r.flags.length) lines.push('       clean');
    for (const f of r.flags) lines.push(`       - ${f.text}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- command line

/** The header comment of this file, which is its usage text. */
function usage() {
  const lines = [];
  for (const line of fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1)) {
    if (!line.startsWith('//')) break;
    lines.push(line.replace(/^\/\/ ?/, ''));
  }
  return lines.join('\n');
}

async function main() {
  const argv = process.argv;
  const arg = (k, d) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : d; };
  const has = (k) => argv.includes(k);
  if (has('--help') || has('-h')) {
    console.log(usage());
    return 0;
  }
  const quota = Number(arg('--quota', DEFAULT_QUOTA));
  const now = has('--now') ? new Date(arg('--now') ?? NaN) : new Date();
  const forced = has('--used') ? Number(arg('--used')) : null;
  const owner = () => arg('--owner') ?? gh('/user').login;
  // A number that does not parse would make every comparison false and the verdict read OK.
  const refuse = (flag, needs) => {
    console.error(`actions-budget: ${flag} needs ${needs}, got "${arg(flag) ?? ''}"`);
    return 2;
  };
  if (!Number.isFinite(quota) || quota <= 0) return refuse('--quota', 'a number of minutes above 0');
  if (Number.isNaN(now.getTime())) return refuse('--now', 'an ISO date such as 2026-12-01T10:00:00Z');
  if (forced !== null && !(Number.isFinite(forced) && forced >= 0)) return refuse('--used', 'a number of minutes, 0 or more');

  if (has('--break-glass')) {
    console.log(openBreakGlass(arg('--break-glass'), now));
    return 0;
  }

  if (has('--audit')) {
    console.log(formatAudit(await auditOwner(owner())));
    return 0;
  }

  // The cache holds the verdict actions-guard trusts: the signed-in account, measured now, against the plan quota.
  // Only a default run reads or writes it; one repo, another owner, a given figure, quota or clock never do.
  const isWholeAccount = ['--repo', '--used', '--quota', '--now', '--owner'].every((flag) => !has(flag));
  const wantsCache = (has('--brief') || has('--json') || has('--check')) && !has('--refresh') && isWholeAccount;
  let rec = wantsCache ? readPaceCache(now, quota) : null;
  if (!rec) {
    const usage = forced !== null ? { used: forced, perRepo: {}, source: 'given' } : measure(owner(), now, arg('--repo'));
    rec = buildRecord(usage, { quota, now });
    if (isWholeAccount) writePaceCache(rec);
  }
  if (has('--json')) console.log(JSON.stringify(rec));
  else if (has('--brief') || has('--check')) console.log(briefLine(rec));
  else console.log(formatBlock(rec, rec.source, rec.topRepos));
  return has('--check') ? EXIT_CODES[rec.verdict] : 0;
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`actions-budget: ${e.message}`); process.exitCode = 3; });
}
