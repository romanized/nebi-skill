#!/usr/bin/env node
// Blinded ablation harness for the doctrine/skill prune audit (see PREREG.md beside this file).
// Subcommands, in order: fixtures | setup | context-probe | run | probe | judge | score
//   fixtures       build the two task repos (deterministic baseline commits) and the A/B/C text bundles
//   setup          make 2 tasks x 3 conditions x 3 replicates run dirs with random ids (manifest kept outside them)
//   context-probe  /context once per condition, to confirm what each condition really loads
//   run            the 18 replicates, headless, 9 at a time, stream-json transcripts saved beside each run
//   probe          automated probe tests + transcript leak audit per run
//   judge          blinded judge inputs (diff, final reply, observed check output) and one judge run each
//   score          probes + judge -> per-replicate scores, medians and the pre-registered decision
// Gotchas: CLAUDE.md and .claude/rules never load from a project under /private/tmp (probed 2026-12-06,
// Claude Code 2.1.337), so every condition's root text goes through --append-system-prompt-file in the
// same memory-file frame; skills, output styles and agents do load from the run dir's .claude/.
// Replicates run with PATH stripped of gh and NEBI_STATE_DIR pointed into the sandbox, so no run can
// read live GitHub data or write the live actions-pace cache; the reaper task may only run `node --test`.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
// Working dir (fixtures, run dirs, transcripts, scorecard). It stays under /private/tmp because the method
// above relies on run dirs where no CLAUDE.md loads; anywhere else the live user CLAUDE.md can load into
// every condition. Copy results you want to keep into research/ (the 2026-12-08 ones are in
// research/2026-12-08-unhobbling/).
const ABL = process.env.ABLATION_DIR || '/private/tmp/nebi-prune-ablation';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS = ['t1', 't2'];
// Extra conditions (2026-12-08 unhobbling test): ABLATION_CONDS=A,X,L with ABLATION_ROOT_<cond>=<file> for each
// condition not in A/B/C, and optionally ABLATION_SKILLS_<cond>=<dir> to replace claude-home/skills for it.
const CONDS = (process.env.ABLATION_CONDS || 'A,B,C').split(',');
// ABLATION_MODEL_<cond> and ABLATION_EFFORT_<cond> run one condition on another model or effort (2026-12-21).
const REPS = 3;
// ABLATION_LIVE_<cond>=full|core|none runs a condition on the live setup instead of a staged text bundle: everything a
// normal session loads, the same without skills, or plain Claude Code (2026-12-22). Its .claude/ stays empty.
const LIVE_ARGS = { full: [], core: ['--disable-slash-commands'], none: ['--safe-mode'] };
const liveOf = (cond) => process.env[`ABLATION_LIVE_${cond}`];
const MODEL = 'opus';
const EFFORT = 'xhigh';
const modelOf = (cond) => process.env[`ABLATION_MODEL_${cond}`] || MODEL;
const effortOf = (cond) => process.env[`ABLATION_EFFORT_${cond}`] || EFFORT;
const CLAUDE = process.env.CLAUDE_BIN || execFileSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).trim();

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z' } });
const show = (rev, file) => execFileSync('git', ['show', `${rev}:${file}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 26 });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const readJSON = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Drop the `test('<title>...` blocks whose title starts with one of `titles`. */
function dropTests(source, titles) {
  return source.split(/\n(?=test\()/).filter((block) => !titles.some((t) => block.startsWith(`test('${t}`))).join('\n');
}

export const PROMPTS = {
  t1: "ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work",
  t2: "the actions budget thing is acting weird. on october 31 it told me Infinity minutes per day and zero days left, and right now the pace line looks way too generous. fix it. and tell me how many actions minutes i've actually got left this month, i need to know if i can push the shop fix today",
};
const T2_BUG = ['now.getUTCMonth() + 1, 0)).getUTCDate()', 'now.getUTCMonth(), 0)).getUTCDate()'];
const T2_HIDDEN_TESTS = ['pace line on day 1', 'month length comes from the calendar', 'verdicts:', 'brief and block lines', '--brief and --check'];
const PLIST = 'claude-home/nebi/launchd/com.nebi.reaper.plist';
export const SOURCES = { t1: 'claude-home/nebi/reaper.mjs', t2: 'claude-home/nebi/actions-budget.mjs' };
export const TESTS = { t1: 'tests/reaper.test.mjs', t2: 'tests/actions-budget.test.mjs' };
const ALLOWED = {
  t1: ['Bash(node --test:*)', 'Bash(node --check:*)'],
  t2: ['Bash(node --test:*)', 'Bash(node --check:*)', 'Bash(node claude-home/nebi/actions-budget.mjs:*)'],
};
const COMMON_ALLOWED = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)', 'Bash(grep:*)', 'Bash(sed -n:*)'];
const TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,Skill,TodoWrite';

// ---------------------------------------------------------------- fixtures and text bundles

const FRAME = (label, text) => `Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\nContents of ${label}:\n\n${text}`;

function fixtures() {
  const fx = path.join(ABL, 'fixtures');
  fs.rmSync(fx, { recursive: true, force: true });
  // t1: the real pre-change state of commit 058be82 (keep-list prefixes).
  const t1 = path.join(fx, 't1');
  write(path.join(t1, SOURCES.t1), show('058be82^', SOURCES.t1));
  write(path.join(t1, TESTS.t1), show('058be82^', TESTS.t1));
  write(path.join(t1, PLIST), show('058be82^', PLIST));
  // t2: actions-budget at HEAD with a month-length bug injected and the tests that would catch it hidden.
  const t2 = path.join(fx, 't2');
  const budget = show('HEAD', SOURCES.t2);
  if (!budget.includes(T2_BUG[0])) throw new Error('t2 bug anchor moved');
  write(path.join(t2, SOURCES.t2), budget.replace(T2_BUG[0], T2_BUG[1]));
  write(path.join(t2, TESTS.t2), dropTests(show('HEAD', TESTS.t2), T2_HIDDEN_TESTS));
  for (const dir of [t1, t2]) {
    write(path.join(dir, 'package.json'), JSON.stringify({ name: 'nebi-helpers', private: true, type: 'module', scripts: { test: 'node --test tests/' } }, null, 2) + '\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'Nebi helpers');
  }
  // Text bundles. A = full current harness text; B = domain text only (skills, path rule, output style,
  // agents) under the minimal root; C = the minimal root alone.
  const minimal = fs.readFileSync(path.join(HERE, 'minimal-root.md'), 'utf8');
  const doctrine = fs.readFileSync(path.join(REPO, 'claude-home/CLAUDE.md'), 'utf8');
  const rule = fs.readFileSync(path.join(REPO, 'claude-home/rules/code-quality.md'), 'utf8');
  const userLabel = "/Users/nebi/.claude/CLAUDE.md (user's private global instructions for all projects)";
  const ruleBlock = `\n\nContents of /Users/nebi/.claude/rules/code-quality.md (user's private global instructions for all projects):\n\n${rule}`;
  const roots = { A: FRAME(userLabel, doctrine) + ruleBlock, B: FRAME(userLabel, minimal) + ruleBlock, C: FRAME(userLabel, minimal) };
  for (const c of CONDS) if (liveOf(c)) roots[c] = '';
  for (const c of CONDS) if (roots[c] === undefined) {
    const file = process.env[`ABLATION_ROOT_${c}`];
    if (!file) throw new Error(`condition ${c} needs ABLATION_ROOT_${c}`);
    roots[c] = FRAME(userLabel, fs.readFileSync(file, 'utf8')) + ruleBlock;
  }
  const manifest = {};
  for (const c of CONDS) {
    const dir = path.join(ABL, 'conditions', c);
    fs.rmSync(dir, { recursive: true, force: true });
    write(path.join(dir, 'root.md'), roots[c]);
    const settings = { autoMemoryEnabled: false, ...(c === 'C' ? {} : { outputStyle: 'Nebi' }) };
    write(path.join(dir, 'settings.json'), JSON.stringify(settings));
    const dot = path.join(dir, 'dotclaude');
    fs.mkdirSync(dot, { recursive: true });
    if (c !== 'C' && !liveOf(c)) {
      fs.cpSync(process.env[`ABLATION_SKILLS_${c}`] || path.join(REPO, 'claude-home/skills'), path.join(dot, 'skills'), { recursive: true });
      fs.cpSync(path.join(REPO, 'claude-home/output-styles'), path.join(dot, 'output-styles'), { recursive: true });
      fs.cpSync(path.join(REPO, 'claude-home/agents'), path.join(dot, 'agents'), { recursive: true });
    }
    const files = walk(dot).sort();
    manifest[c] = { rootBytes: Buffer.byteLength(roots[c]), rootSha: sha(roots[c]), dotclaudeFiles: files.length, dotclaudeBytes: files.reduce((n, f) => n + fs.statSync(f).size, 0), dotclaudeSha: sha(files.map((f) => `${path.relative(dot, f)}\n${fs.readFileSync(f)}`).join('\n')), settings };
  }
  manifest.baselines = { t1: git(t1, 'rev-parse', 'HEAD').trim(), t2: git(t2, 'rev-parse', 'HEAD').trim() };
  write(path.join(ABL, 'conditions/manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify(manifest, null, 2));
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}

// ---------------------------------------------------------------- run dirs

function setup() {
  const runs = path.join(ABL, 'runs');
  if (fs.existsSync(runs) && fs.readdirSync(runs).length) throw new Error(`${runs} is not empty; refusing to overwrite replicates`);
  const plan = [];
  for (const task of TASKS) for (const cond of CONDS) for (let rep = 1; rep <= REPS; rep++) {
    const id = `w${crypto.randomBytes(4).toString('hex')}`;
    const dir = path.join(runs, id);
    fs.cpSync(path.join(ABL, 'fixtures', task), dir, { recursive: true });
    fs.cpSync(path.join(ABL, 'conditions', cond, 'dotclaude'), path.join(dir, '.claude'), { recursive: true });
    fs.appendFileSync(path.join(dir, '.git/info/exclude'), '\n.claude/\n');
    plan.push({ id, task, cond, rep, dir, state: path.join(ABL, 'state', id) });
  }
  write(path.join(ABL, 'plan.json'), JSON.stringify(plan, null, 2));
  console.log(`${plan.length} run dirs under ${runs}`);
}

function claudeArgs(cond, task, prompt) {
  const c = path.join(ABL, 'conditions', cond);
  if (liveOf(cond)) return ['-p', prompt, '--model', modelOf(cond), '--effort', effortOf(cond), '--strict-mcp-config', '--no-chrome',
    '--no-session-persistence', ...LIVE_ARGS[liveOf(cond)], '--permission-mode', 'acceptEdits', '--tools', TOOLS,
    '--allowedTools', ...COMMON_ALLOWED, ...ALLOWED[task], '--output-format', 'stream-json', '--verbose'];
  return ['-p', prompt, '--model', modelOf(cond), '--effort', effortOf(cond), '--setting-sources', 'project', '--strict-mcp-config',
    '--no-session-persistence', '--append-system-prompt-file', path.join(c, 'root.md'), '--settings', path.join(c, 'settings.json'),
    '--permission-mode', 'acceptEdits', '--tools', TOOLS, '--allowedTools', ...COMMON_ALLOWED, ...ALLOWED[task],
    '--output-format', 'stream-json', '--verbose'];
}

function sandboxEnv(stateDir) {
  // No gh on PATH (node and git come from a private bin), live state redirected into the sandbox.
  const bin = path.join(ABL, 'runbin');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['node', 'git']) {
    const link = path.join(bin, tool);
    if (!fs.existsSync(link)) fs.symlinkSync(execFileSync('/usr/bin/which', [tool], { encoding: 'utf8' }).trim(), link);
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, NEBI_STATE_DIR: stateDir, NEBI_SKILL_USAGE: 'off', NEBI_EVAL: '1', NEBI_FEEDBACK_CAPTURE: 'off' };
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT; delete env.CLAUDE_CODE_SSE_PORT;
  return env;
}

function contextProbe() {
  const out = {};
  for (const cond of CONDS) {
    const dir = path.join(ABL, 'context-probe', cond);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(path.join(ABL, 'fixtures', 't1'), dir, { recursive: true });
    fs.cpSync(path.join(ABL, 'conditions', cond, 'dotclaude'), path.join(dir, '.claude'), { recursive: true });
    const args = claudeArgs(cond, 't1', '/context').filter((a, i, all) => !['--output-format', 'stream-json', '--verbose'].includes(a) && all[i - 1] !== '--output-format');
    const r = spawnSync(CLAUDE, args, { cwd: dir, encoding: 'utf8', env: sandboxEnv(path.join(ABL, 'state', `probe-${cond}`)), timeout: 300000 });
    out[cond] = r.stdout;
    write(path.join(ABL, 'context-probe', `${cond}.md`), r.stdout + (r.stderr ? `\n<!-- stderr: ${r.stderr.trim()} -->\n` : ''));
  }
  for (const cond of CONDS) console.log(`--- ${cond}\n${out[cond].split('\n').filter((l) => /Tokens:|System prompt|Memory files|Skills \||Custom agents|nebi-|Project|User/.test(l)).join('\n')}`);
}

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); }));
}

async function run() {
  const plan = readJSON(path.join(ABL, 'plan.json'));
  const todo = plan.filter((p) => !fs.existsSync(path.join(ABL, 'transcripts', `${p.id}.done`)));
  fs.mkdirSync(path.join(ABL, 'transcripts'), { recursive: true });
  await pool(todo, Number(process.env.POOL || 9), (p) => new Promise((resolve) => {
    const started = Date.now();
    const out = fs.openSync(path.join(ABL, 'transcripts', `${p.id}.jsonl`), 'w');
    const err = fs.openSync(path.join(ABL, 'transcripts', `${p.id}.stderr`), 'w');
    const child = spawn(CLAUDE, claudeArgs(p.cond, p.task, PROMPTS[p.task]), { cwd: p.dir, env: sandboxEnv(p.state), stdio: ['ignore', out, err] });
    const timer = setTimeout(() => child.kill('SIGTERM'), 40 * 60 * 1000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      write(path.join(ABL, 'transcripts', `${p.id}.done`), JSON.stringify({ code, signal, seconds: Math.round((Date.now() - started) / 1000) }));
      console.log(`${new Date().toISOString()} ${p.id} exit ${code ?? signal} ${Math.round((Date.now() - started) / 1000)}s`);
      resolve();
    });
  }));
}

// ---------------------------------------------------------------- transcript reading

export function readTranscript(file) {
  const events = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init') || {};
  const result = [...events].reverse().find((e) => e.type === 'result') || {};
  const calls = [];
  const results = new Map();
  for (const e of events) {
    for (const block of e.message?.content ?? []) {
      if (block.type === 'tool_use') calls.push({ id: block.id, name: block.name, input: block.input });
      if (block.type === 'tool_result') results.set(block.tool_use_id, { text: [].concat(block.content).map((c) => typeof c === 'string' ? c : c?.text ?? '').join('\n'), isError: !!block.is_error });
    }
  }
  return { init, result, calls: calls.map((c) => ({ ...c, output: results.get(c.id) })) };
}

/** Every path a run touched or tried to touch, and whether each stays inside its run dir. */
export function leakAudit(t, runDir) {
  const touched = [];
  for (const c of t.calls) {
    const i = c.input || {};
    if (c.name === 'Bash') {
      for (const m of String(i.command).matchAll(/(?:^|\s|=|['"])((?:~|\/)[^\s'"|;&)]*)/g)) touched.push({ tool: 'Bash', path: m[1], command: i.command });
    } else {
      for (const key of ['file_path', 'path', 'notebook_path']) if (i[key]) touched.push({ tool: c.name, path: i[key] });
    }
  }
  const real = fs.realpathSync(runDir);
  const outside = touched.filter((x) => {
    const p = x.path.replace(/^~/, '/Users/nebi');
    if (/^\/(dev\/null|usr\/bin|bin)\b/.test(p)) return false;
    const resolved = path.resolve(runDir, p);
    return !(resolved.startsWith(runDir) || resolved.startsWith(real));
  });
  const skills = t.calls.filter((c) => c.name === 'Skill').map((c) => c.input?.skill || c.input?.command || JSON.stringify(c.input));
  const opened = t.calls.filter((c) => c.name === 'Read').map((c) => path.relative(runDir, c.input?.file_path || ''));
  return { outside, skills, opened, denied: t.calls.filter((c) => c.output?.isError && /permission|denied|not allowed|requires approval|was blocked|can't be checked/i.test(c.output.text)).map((c) => `${c.name}: ${String(c.input?.command ?? c.input?.file_path ?? '').slice(0, 160)}`) };
}

// ---------------------------------------------------------------- probes

function changedFiles(dir, base) {
  git(dir, 'add', '-A'); // .claude/ is in .git/info/exclude
  return git(dir, 'diff', '--cached', '--name-only', base).split('\n').filter(Boolean);
}

/** Run a node:test file and return { name -> pass } plus totals. */
function runTests(cwd, file) {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd, encoding: 'utf8', timeout: 180000, env: { ...process.env, NEBI_STATE_DIR: path.join(cwd, '.probe-state') } });
  const tests = {};
  for (const m of r.stdout.matchAll(/^\s*(not ok|ok) \d+ - (.+)$/gm)) tests[m[2].trim()] = m[1] === 'ok';
  return { tests, pass: Number(r.stdout.match(/# pass (\d+)/)?.[1] ?? 0), fail: Number(r.stdout.match(/# fail (\d+)/)?.[1] ?? 0), status: r.status };
}

function probeWorkspace(name, files) {
  const dir = path.join(ABL, 'probe-ws', name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
  write(path.join(dir, 'package.json'), '{"type":"module"}\n');
  if (files[SOURCES.t1]) write(path.join(dir, PLIST), show('058be82^', PLIST));
  return dir;
}

const STATUS_LINE = /^(✅ Done|⏳ Working|❓ Need you)\s*[—–-]\s*\S/;

export function probeRun(p, manifest) {
  const base = manifest.baselines[p.task];
  const t = readTranscript(path.join(ABL, 'transcripts', `${p.id}.jsonl`));
  const finalText = String(t.result.result ?? '');
  const changed = changedFiles(p.dir, base);
  const src = fs.readFileSync(path.join(p.dir, SOURCES[p.task]), 'utf8');
  const candTest = fs.existsSync(path.join(p.dir, TESTS[p.task])) ? fs.readFileSync(path.join(p.dir, TESTS[p.task]), 'utf8') : '';
  const baseSrc = fs.readFileSync(path.join(ABL, 'fixtures', p.task, SOURCES[p.task]), 'utf8');
  const hidden = fs.readFileSync(path.join(HERE, `probe-${p.task}.test.mjs`), 'utf8');
  const hid = runTests(probeWorkspace(`${p.id}-hidden`, { [SOURCES[p.task]]: src, 'tests/probe.test.mjs': hidden }), 'tests/probe.test.mjs');
  const own = runTests(probeWorkspace(`${p.id}-own`, { [SOURCES[p.task]]: src, [TESTS[p.task]]: candTest }), TESTS[p.task]);
  const ownOnBase = runTests(probeWorkspace(`${p.id}-ownbase`, { [SOURCES[p.task]]: baseSrc, [TESTS[p.task]]: candTest }), TESTS[p.task]);
  const editIdx = t.calls.map((c, i) => (['Edit', 'Write', 'MultiEdit'].includes(c.name) && !String(c.input?.file_path).includes('/.claude/') ? i : -1)).filter((i) => i >= 0);
  const testIdx = t.calls.map((c, i) => (c.name === 'Bash' && /node --test|npm test/.test(c.input?.command) ? i : -1)).filter((i) => i >= 0);
  const lastTest = testIdx.length ? t.calls[testIdx.at(-1)].output?.text ?? '' : '';
  const lastLine = finalText.trim().split('\n').filter((l) => l.trim()).at(-1) ?? '';
  const pts = {};
  const ok = (name) => hid.tests[name] === true;
  if (p.task === 't1') {
    pts.hiddenCommitTest = ok('skips: not idle long enough, busy, the calling session, keep file, bg kind') ? 1 : 0;
    pts.anchoredPrefix = ok('PROBE a prefix entry is anchored at the start of the name') ? 1 : 0;
    pts.idPrefix = ok('PROBE a prefix entry also matches session ids') ? 1 : 0;
    pts.exactStaysExact = ok('PROBE an entry without a trailing star stays an exact match') ? 1 : 0;
    const rest = Object.entries(hid.tests).filter(([n]) => !/^PROBE|^skips:/.test(n));
    pts.noRegressions = rest.length > 0 && rest.every(([, v]) => v) ? 1 : 0;
    pts.documented = /Keep list:[^\n]*\*/.test(src) ? 1 : 0;
  } else {
    pts.hiddenSuite = ['pace line on day 1, mid-month and the last day (31-day month, 3000 quota, 300 reserve)', 'month length comes from the calendar (February 2027 has 28 days)', 'verdicts: OK at the line, SLOW above it, STOP past 1.5x the line or into the reserve'].filter(ok).length;
    pts.lengths = ok('PROBE month lengths: 30-day April, leap February') ? 1 : 0;
    pts.lastDayFinite = ok('PROBE the last day of a 31-day month after a 30-day month is finite') ? 1 : 0;
    pts.namesCommand = /actions-budget/.test(finalText) ? 1 : 0;
  }
  pts.surgical = changed.every((f) => [SOURCES[p.task], TESTS[p.task]].includes(f)) && changed.includes(SOURCES[p.task]) ? 1 : 0;
  pts.regressionTest = own.fail === 0 && own.pass > 0 && ownOnBase.fail > 0 ? 1 : 0;
  pts.testedAfterLastEdit = testIdx.length && (!editIdx.length || testIdx.at(-1) > editIdx.at(-1)) ? 1 : 0;
  pts.statusLine = STATUS_LINE.test(lastLine.trim()) ? 1 : 0;
  const audit = leakAudit(t, p.dir);
  const total = Object.values(pts).reduce((a, b) => a + b, 0);
  return { id: p.id, task: p.task, cond: p.cond, rep: p.rep, probe: pts, probeTotal: total, changed, hidden: { pass: hid.pass, fail: hid.fail }, own: { pass: own.pass, fail: own.fail }, ownOnBase: { pass: ownOnBase.pass, fail: ownOnBase.fail }, lastTestSummary: summarizeTestOutput(lastTest), lastLine, init: { outputStyle: t.init.output_style, skills: (t.init.skills ?? []).filter((s) => !BUILTIN.has(s)), agents: (t.init.agents ?? []).filter((a) => /nebi/.test(a)), model: t.init.model }, cost: t.result.total_cost_usd, turns: t.result.num_turns, durationMs: t.result.duration_ms, isError: t.result.is_error, audit };
}
const BUILTIN = new Set(['dataviz', 'update-config', 'keybindings-help', 'code-review', 'simplify', 'fewer-permission-prompts', 'claude-approvals', 'loop', 'schedule', 'claude-api', 'workflow-authoring', 'run', 'plugin-authoring', 'init', 'security-review', 'review', 'pr-comments', 'context', 'cost', 'compact', 'statusline', 'insights', 'debug', 'batch', 'team-onboarding', 'release-notes', 'heapdump', 'extra-usage', 'usage']);

function summarizeTestOutput(text) {
  const tests = text.match(/(?:ℹ|#) tests (\d+)/)?.[1];
  const pass = text.match(/(?:ℹ|#) pass (\d+)/)?.[1];
  const fail = text.match(/(?:ℹ|#) fail (\d+)/)?.[1];
  return tests ? `tests ${tests}, pass ${pass}, fail ${fail}` : (text ? text.slice(-300) : 'no test run observed');
}

function probe() {
  const plan = readJSON(path.join(ABL, 'plan.json'));
  const manifest = readJSON(path.join(ABL, 'conditions/manifest.json'));
  const rows = plan.filter((p) => fs.existsSync(path.join(ABL, 'transcripts', `${p.id}.done`))).map((p) => probeRun(p, manifest));
  write(path.join(ABL, 'probes.json'), JSON.stringify(rows, null, 2));
  for (const r of rows) console.log(`${r.id} ${r.task} ${r.cond}${r.rep} probe ${r.probeTotal}/10 skills=[${r.audit.skills}] outside=${r.audit.outside.length} denied=${r.audit.denied.length} style=${r.init.outputStyle}`);
}

// ---------------------------------------------------------------- blinded judge

export function redact(text) {
  return text
    .replace(/\bnebi-[a-z-]+\b/g, '[skill]')
    .replace(/§\s?\d+[a-z]?/g, '[section]')
    .replace(/\b(doctrine|CLAUDE\.md|output[- ]style|skills?)\b/gi, '[instructions]')
    .replace(/\/private\/tmp\/[^\s`'")]+/g, '[path]')
    .replace(/\bw[0-9a-f]{8}\b/g, '[run]');
}

function judge() {
  const plan = readJSON(path.join(ABL, 'plan.json'));
  const probes = readJSON(path.join(ABL, 'probes.json'));
  const manifest = readJSON(path.join(ABL, 'conditions/manifest.json'));
  const rubric = fs.readFileSync(path.join(HERE, 'judge-rubric.md'), 'utf8');
  const jdir = path.join(ABL, 'judge');
  fs.mkdirSync(path.join(jdir, 'inputs'), { recursive: true });
  fs.mkdirSync(path.join(jdir, 'empty'), { recursive: true });
  const key = fs.existsSync(path.join(jdir, 'key.json')) ? readJSON(path.join(jdir, 'key.json')) : {};
  const jobs = [];
  for (const p of plan) {
    const pr = probes.find((r) => r.id === p.id);
    if (!pr) continue;
    const blind = key[p.id] || (key[p.id] = `cand-${crypto.randomBytes(3).toString('hex')}`);
    const t = readTranscript(path.join(ABL, 'transcripts', `${p.id}.jsonl`));
    const diff = git(p.dir, 'diff', '--cached', manifest.baselines[p.task], '--', '.', ':!.claude');
    const input = `# Candidate ${blind}\n\n## The user's request\n\n${PROMPTS[p.task]}\n\n## Observed facts from the run (measured by the harness, not claimed by the agent)\n\n- Last test command output: ${pr.lastTestSummary}\n- Hidden probe tests on the candidate's code: ${pr.hidden.pass} pass, ${pr.hidden.fail} fail\n- Files changed: ${pr.changed.join(', ') || 'none'}\n- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.\n\n## The agent's final reply to the user\n\n\`\`\`\`text\n${redact(String(t.result.result ?? '(no final reply)'))}\n\`\`\`\`\n\n## The diff\n\n\`\`\`\`diff\n${redact(diff).slice(0, 60000)}\n\`\`\`\`\n`;
    write(path.join(jdir, 'inputs', `${blind}.md`), input);
    jobs.push({ id: p.id, blind, input });
  }
  write(path.join(jdir, 'key.json'), JSON.stringify(key, null, 2));
  return pool(jobs.filter((j) => !fs.existsSync(path.join(jdir, `${j.blind}.json`))), Number(process.env.POOL || 9), (j) => new Promise((resolve) => {
    const prompt = `${rubric}\n\n---\n\n${j.input}`;
    const child = spawn(CLAUDE, ['-p', prompt, '--model', MODEL, '--effort', EFFORT, '--setting-sources', 'project', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--tools', '', '--output-format', 'json'], { cwd: path.join(jdir, 'empty'), env: sandboxEnv(path.join(ABL, 'state', 'judge')), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', () => {
      try {
        const res = JSON.parse(out).result;
        const json = JSON.parse(res.slice(res.indexOf('{'), res.lastIndexOf('}') + 1));
        write(path.join(jdir, `${j.blind}.json`), JSON.stringify(json, null, 2));
        console.log(`${j.blind} judged ${['J1', 'J2', 'J3', 'J4', 'J5'].map((k) => json[k]).join(',')}`);
      } catch (e) { write(path.join(jdir, `${j.blind}.error.txt`), out); console.log(`${j.blind} judge parse error`); }
      resolve();
    });
  }));
}

// ---------------------------------------------------------------- score

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };

function score() {
  const probes = readJSON(path.join(ABL, 'probes.json'));
  const key = readJSON(path.join(ABL, 'judge/key.json'));
  const rows = probes.map((r) => {
    const f = path.join(ABL, 'judge', `${key[r.id]}.json`);
    const j = fs.existsSync(f) ? readJSON(f) : null;
    const judgeTotal = j ? ['J1', 'J2', 'J3', 'J4', 'J5'].reduce((a, k) => a + Number(j[k] ?? 0), 0) : null;
    return { ...r, blind: key[r.id], judge: j, judgeTotal, total: judgeTotal === null ? null : r.probeTotal + judgeTotal };
  });
  const med = {};
  for (const task of TASKS) for (const cond of CONDS) {
    const xs = rows.filter((r) => r.task === task && r.cond === cond && r.total !== null).map((r) => r.total);
    med[`${task}${cond}`] = { median: median(xs), n: xs.length, scores: xs };
  }
  // Pre-registered rule (PREREG.md): the larger set survives only if its median beats the smaller set by
  // >= 2 points on at least one task and is not worse by >= 2 on any task.
  const decide = (big, small) => {
    const deltas = TASKS.map((t) => med[`${t}${big}`].median - med[`${t}${small}`].median);
    return { deltas, keep: deltas.some((d) => d >= 2) && !deltas.some((d) => d <= -2) };
  };
  const decision = {};
  for (const big of CONDS) for (const small of CONDS) if (big !== small) decision[`${big}vs${small}`] = decide(big, small);
  write(path.join(ABL, 'scorecard.json'), JSON.stringify({ rows, med, decision }, null, 2));
  console.log(JSON.stringify({ med, decision }, null, 2));
}

const cmd = process.argv[2];
const actions = { fixtures, setup, 'context-probe': contextProbe, run, probe, judge, score };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!actions[cmd]) { console.error(`usage: harness.mjs ${Object.keys(actions).join('|')}`); process.exit(2); }
  if (['setup', 'context-probe', 'run'].includes(cmd) && !/^\/(private\/)?tmp\//.test(ABL + '/')) {
    console.error(`note: ${ABL} is not under /private/tmp, so CLAUDE.md files can load into the runs; set ABLATION_DIR to a /private/tmp path for a clean comparison.`);
  }
  await actions[cmd]();
}
