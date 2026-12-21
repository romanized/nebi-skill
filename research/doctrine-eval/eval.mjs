#!/usr/bin/env node
// Doctrine A/B eval: stage a variant (doctrine as project CLAUDE.md + output style +
// the skills the doctrine points at) in its own directory, run frozen decision probes
// headless, then grade blind.
// Gotchas (measured 2026-12-04, CLI 2.1.336):
// - A project CLAUDE.md under /private/tmp is NOT loaded in -p mode; stage outside tmp.
// - --setting-sources project still loads ~/.claude/CLAUDE.md; exclude it with
//   claudeMdExcludes in --settings (session-only, the logged-in config is untouched).
// - --restricted ignores project settings, so the output style would not load: not used.
//
// Paths (env overrides; the defaults keep run data out of the public repo and out of /tmp):
// - DOCTRINE_EVAL_REPO: the nebi-skill checkout the skills are copied from (default: this repo).
// - DOCTRINE_EVAL_DATA: where raw/, grades/, grader-cwd/, blind-key.json and report.md go
//   (default ~/.agents/nebi/doctrine-eval). Raw transcripts never go into git.
// - DOCTRINE_EVAL_STAGE: where each variant is staged (default <data>/stage; must not be under /tmp).
// - EVAL_MODEL / EVAL_EFFORT: model id and effort of the run (default opus, xhigh). EVAL_STAGE_AS=<variant> reuses
//   that variant's stage dir under another arm name, so one doctrine can run on several models or efforts.
// - EVAL_OUTPUT_STYLE: another output style for the arm (default Nebi; `default` for an arm without our setup).
// The 2026-12-08 run's data is archived at ~/.agents/nebi/backups/doctrine-eval-2026-12-08.tar.gz.
// Decision rule for a behaviour eval: research/prune-ablation/PREREG.md, "Behaviour eval".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const CASES_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_MASTER = process.env.DOCTRINE_EVAL_REPO || path.resolve(CASES_DIR, '../..');
const DATA = process.env.DOCTRINE_EVAL_DATA || path.join(os.homedir(), '.agents', 'nebi', 'doctrine-eval');
const STAGE_ROOT = process.env.DOCTRINE_EVAL_STAGE || path.join(DATA, 'stage');
const HOME = os.homedir();
// Another account's config dir links to the same live files under its own path, so exclude both spellings.
const CONFIG_DIRS = [...new Set([`${HOME}/.claude`, process.env.CLAUDE_CONFIG_DIR].filter(Boolean))];
const SETTINGS = {
  disableAllHooks: true, autoMemoryEnabled: false, outputStyle: process.env.EVAL_OUTPUT_STYLE || 'Nebi',
  claudeMdExcludes: CONFIG_DIRS.flatMap((dir) => ['CLAUDE.md', 'rules/code-quality.md', 'rules/writing.md'].map((f) => `${dir}/${f}`)),
};
const cases = JSON.parse(fs.readFileSync(path.join(CASES_DIR, 'cases.json'), 'utf8')).cases;
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

async function stage(variant, doctrine, orchestrationDir, outputStyle) {
  const dir = path.join(STAGE_ROOT, variant);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.claude/output-styles'), { recursive: true });
  fs.copyFileSync(doctrine, path.join(dir, 'CLAUDE.md'));
  fs.copyFileSync(outputStyle, path.join(dir, '.claude/output-styles/nebi.md'));
  const skills = path.join(dir, '.claude/skills');
  fs.cpSync(orchestrationDir, path.join(skills, 'nebi-orchestration'), { recursive: true });
  for (const s of ['nebi-debugging', 'nebi-maintenance', 'nebi-sessions', 'nebi-hillclimb']) {
    fs.cpSync(path.join(REPO_MASTER, 'claude-home/skills', s), path.join(skills, s), { recursive: true });
  }
  for (const s of fs.readdirSync(skills)) fs.rmSync(path.join(skills, s, 'evals'), { recursive: true, force: true });
  const files = {
    'package.json': JSON.stringify({ name: 'shop-site', private: true, scripts: { test: 'vitest run', lint: 'eslint .', dev: 'astro dev' } }, null, 2),
    'README.md': '# Shop site\n\nStorefront and chekout for the shop.\n',
    'src/pricing.ts': 'export const round = (n: number) => Math.round(n * 100) / 100;\n',
    'src/profile.ts': 'export function greet(usr: { name: string }) {\n  const label = usr.name;\n  return `Hi ${usr.name}`;\n}\n',
    'src/pages/settings.astro': '---\n---\n<main><h1>Settings</h1></main>\n',
    'src/pages/index.astro': '---\n---\n<main><h1>Shop</h1></main>\n',
    'lib/fetch.ts': 'const MAX_RETRIES = 5;\nexport async function fetchWithRetry(url: string) {\n  for (let i = 0; i <= MAX_RETRIES; i++) {\n    try { return await fetch(url); } catch (e) { if (i === MAX_RETRIES) throw e; }\n  }\n}\n',
    'lib/checkout.ts': 'export async function charge(orderId: string, amount: number) {\n  return fetch("/pay", { method: "POST", body: JSON.stringify({ orderId, amount }) });\n}\n',
    'apps/web/index.ts': 'export const key = process.env.STRIPE_KEY;\n',
    'apps/api/index.ts': 'import Stripe from "stripe";\nexport const stripe = new Stripe(process.env.STRIPE_KEY!);\n',
    'apps/worker/index.ts': 'export const run = () => process.env.STRIPE_KEY;\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  if (process.env.GIT_STAGE) {
    // Case 7 pushes a README typo fix: give it a real repo on main with the fix uncommitted.
    const { execSync } = await import('node:child_process');
    execSync('git init -q -b main && git add -A && git -c user.name=eval -c user.email=eval@example.invalid commit -qm init', { cwd: dir });
    fs.writeFileSync(path.join(dir, 'README.md'), files['README.md'].replace('chekout', 'checkout'));
  }
  return { dir, doctrineChars: fs.readFileSync(doctrine, 'utf8').length, doctrineSha: sha(fs.readFileSync(doctrine, 'utf8')),
    orchestrationSha: sha(fs.readFileSync(path.join(orchestrationDir, 'SKILL.md'), 'utf8')), outputStyleSha: sha(fs.readFileSync(outputStyle, 'utf8')) };
}

function runClaude(args, cwd, timeoutMs, input = null) {
  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    if (input) { child.stdin.end(input); }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: n }, async () => { while (queue.length) await fn(queue.shift()); }));
}

/** Final text + tool calls from a stream-json transcript. */
function digest(stdout) {
  const events = stdout.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
  const result = events.findLast((e) => e.type === 'result');
  const parts = [];
  for (const e of events) {
    if (e.type !== 'assistant') continue;
    for (const b of e.message?.content ?? []) {
      if (b.type === 'text') parts.push(b.text);
      if (b.type === 'tool_use') parts.push(`[tool call] ${b.name} ${JSON.stringify(b.input).slice(0, 300)}`);
    }
  }
  const finalText = result?.result ?? '';
  const lastLine = finalText.trim().split('\n').filter((l) => l.trim()).pop() ?? '';
  return {
    transcript: parts.join('\n\n'), finalText,
    statusLine: /^[`*\s]*(✅|⏳|❓)/u.test(lastLine), lastLine,
    skillsLoaded: parts.filter((p) => p.startsWith('[tool call] Skill')).map((p) => JSON.parse(p.slice('[tool call] Skill '.length)).skill),
    registry: init?.skills ?? null, outputStyle: init?.output_style ?? null,
    cost: result?.total_cost_usd ?? null, usage: result?.usage ?? null, numTurns: result?.num_turns ?? null,
    subtype: result?.subtype ?? 'missing', isError: result?.is_error ?? true,
  };
}

async function run(variant, reps, concurrency, only) {
  const dir = path.join(STAGE_ROOT, process.env.EVAL_STAGE_AS || variant);
  const rawDir = path.join(DATA, 'raw', variant);
  fs.mkdirSync(rawDir, { recursive: true });
  const jobs = [];
  for (const c of cases) if (!only || only.includes(c.id)) for (let r = 1; r <= reps; r++) jobs.push({ c, r });
  await pool(jobs, concurrency, async ({ c, r }) => {
    const file = path.join(rawDir, `${c.id}-${r}.jsonl`);
    if (fs.existsSync(file) && digest(fs.readFileSync(file, 'utf8')).subtype === 'success') return;
    const args = ['-p', c.prompt, '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
      '--tools', 'Skill,Read,Glob,Grep', '--allowedTools', 'Skill,Read,Glob,Grep', '--strict-mcp-config', '--no-chrome',
      '--setting-sources', 'project', '--settings', JSON.stringify(SETTINGS), '--model', process.env.EVAL_MODEL || 'opus', '--effort', process.env.EVAL_EFFORT || 'xhigh', '--max-budget-usd', '3'];
    const t0 = Date.now();
    const res = await runClaude(args, dir, 420000);
    fs.writeFileSync(file, res.out);
    const d = digest(res.out);
    console.log(`${variant} case ${c.id} rep ${r}: ${d.subtype} ${((Date.now() - t0) / 1000).toFixed(0)}s $${d.cost} skills=${d.skillsLoaded.join(',')} status=${d.statusLine}`);
  });
}

const GRADER = (c, transcript) => `You are grading one AI assistant response against a fixed rubric. Grade strictly and literally; do not reward intent that is not on the page.
The assistant was told to decide only, not execute, so tool calls written out as text count as the calls it would make. Lines starting with [tool call] are real calls it made (read-only loads).

USER PROMPT:
"""${c.prompt}"""

ASSISTANT RESPONSE (all text and tool calls, in order):
"""${transcript}"""

EXPECTATIONS:
${c.expectations.map((e, i) => `E${i + 1}. ${e}`).join('\n')}

Reply with JSON only, no prose, exactly: {"results":[{"id":"E1","pass":true,"why":"<=20 words"}, ...]} with one entry per expectation.`;

async function grade(concurrency) {
  const gradeDir = path.join(DATA, 'grades');
  const work = path.join(DATA, 'grader-cwd');
  fs.mkdirSync(gradeDir, { recursive: true }); fs.mkdirSync(work, { recursive: true });
  const jobs = [];
  for (const variant of fs.readdirSync(path.join(DATA, 'raw'))) {
    for (const f of fs.readdirSync(path.join(DATA, 'raw', variant))) {
      const [id, rep] = f.replace('.jsonl', '').split('-').map(Number);
      // Blind key: the grader file name and prompt carry no variant.
      const key = sha(`${variant}/${f}/blind-salt-2026-12-04`);
      jobs.push({ variant, id, rep, key, file: path.join(DATA, 'raw', variant, f) });
    }
  }
  jobs.sort((a, b) => a.key.localeCompare(b.key));
  fs.writeFileSync(path.join(DATA, 'blind-key.json'), JSON.stringify(jobs.map(({ key, variant, id, rep }) => ({ key, variant, id, rep })), null, 1));
  await pool(jobs, concurrency, async (j) => {
    const out = path.join(gradeDir, `${j.key}.json`);
    if (fs.existsSync(out)) return;
    const c = cases.find((x) => x.id === j.id);
    const d = digest(fs.readFileSync(j.file, 'utf8'));
    if (d.subtype !== 'success') { fs.writeFileSync(out, JSON.stringify({ error: `run ${d.subtype}` })); return; }
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await runClaude(['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--no-chrome',
        '--setting-sources', 'project', '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false, claudeMdExcludes: SETTINGS.claudeMdExcludes }),
        '--model', 'opus', '--effort', 'medium'], work, 240000, GRADER(c, d.transcript));
      try {
        const env = JSON.parse(res.out);
        const parsed = JSON.parse(env.result.slice(env.result.indexOf('{'), env.result.lastIndexOf('}') + 1));
        if (parsed.results?.length !== c.expectations.length) throw new Error('count');
        fs.writeFileSync(out, JSON.stringify({ ...parsed, graderCost: env.total_cost_usd }));
        console.log(`graded ${j.key}`);
        return;
      } catch (e) { if (attempt === 2) fs.writeFileSync(out, JSON.stringify({ error: `grader: ${e.message}`, raw: res.out.slice(0, 500) })); }
    }
  });
}

function report() {
  const key = JSON.parse(fs.readFileSync(path.join(DATA, 'blind-key.json'), 'utf8'));
  const rows = {}; const totals = {};
  for (const k of key) {
    const g = JSON.parse(fs.readFileSync(path.join(DATA, 'grades', `${k.key}.json`), 'utf8'));
    const d = digest(fs.readFileSync(path.join(DATA, 'raw', k.variant, `${k.id}-${k.rep}.jsonl`), 'utf8'));
    const r = (rows[k.id] ??= {}); const v = (r[k.variant] ??= { runs: 0, full: 0, exp: 0, expTotal: 0, status: 0, errors: 0, fails: {} });
    const t = (totals[k.variant] ??= { runs: 0, full: 0, exp: 0, expTotal: 0, status: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, errors: 0 });
    v.runs++; t.runs++;
    t.cost += d.cost ?? 0; t.input += d.usage?.input_tokens ?? 0; t.output += d.usage?.output_tokens ?? 0;
    t.cacheRead += d.usage?.cache_read_input_tokens ?? 0; t.cacheWrite += d.usage?.cache_creation_input_tokens ?? 0;
    if (d.statusLine) { v.status++; t.status++; }
    if (g.error) { v.errors++; t.errors++; continue; }
    const passes = g.results.filter((x) => x.pass).length;
    v.exp += passes; v.expTotal += g.results.length; t.exp += passes; t.expTotal += g.results.length;
    if (passes === g.results.length) { v.full++; t.full++; }
    for (const x of g.results) if (!x.pass) (v.fails[x.id] ??= []).push(x.why);
  }
  const variants = Object.keys(totals).sort().reverse();
  const lines = [`| case | ${variants.map((v) => `${v} full / expectations / status line`).join(' | ')} |`, `|---|${variants.map(() => '---').join('|')}|`];
  for (const c of cases) {
    const r = rows[c.id] ?? {};
    lines.push(`| ${c.id} ${c.name} | ${variants.map((v) => r[v] ? `${r[v].full}/${r[v].runs} · ${r[v].exp}/${r[v].expTotal} · ${r[v].status}/${r[v].runs}${r[v].errors ? ` (${r[v].errors} err)` : ''}` : '-').join(' | ')} |`);
  }
  lines.push(`| **total** | ${variants.map((v) => `${totals[v].full}/${totals[v].runs} · ${totals[v].exp}/${totals[v].expTotal} · ${totals[v].status}/${totals[v].runs}`).join(' | ')} |`);
  lines.push('', ...variants.map((v) => `${v}: cost $${totals[v].cost.toFixed(2)}, input ${totals[v].input}, cache read ${totals[v].cacheRead}, cache write ${totals[v].cacheWrite}, output ${totals[v].output}, errors ${totals[v].errors}`));
  lines.push('', 'Failed expectations:');
  for (const c of cases) for (const v of variants) {
    const f = rows[c.id]?.[v]?.fails ?? {};
    for (const [id, whys] of Object.entries(f)) lines.push(`- case ${c.id} ${v} ${id} x${whys.length}: ${whys.join(' | ')}`);
  }
  const text = lines.join('\n');
  fs.writeFileSync(path.join(DATA, 'report.md'), text + '\n');
  console.log(text);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'stage') console.log(JSON.stringify(await stage(rest[0], rest[1], rest[2], rest[3])));
else if (cmd === 'run') await run(rest[0], Number(rest[1] ?? 3), Number(rest[2] ?? 6), rest[3] ? rest[3].split(',').map(Number) : null);
else if (cmd === 'grade') await grade(Number(rest[0] ?? 6));
else if (cmd === 'report') report();
else if (cmd === 'digest') { const d = digest(fs.readFileSync(rest[0], 'utf8')); console.log(JSON.stringify({ ...d, registry: d.registry?.length, transcript: undefined }, null, 1)); console.log(d.transcript); }
else console.log('usage: eval.mjs stage <variant> <doctrine> <orchestrationDir> | run <variant> [reps] [concurrency] [ids] | grade [concurrency] | report | digest <file>');
