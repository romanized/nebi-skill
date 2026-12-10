#!/usr/bin/env node
// actions-guard.mjs — Claude Code PreToolUse hook: paces GitHub Actions minutes (matcher Bash) and
// keeps its own state files out of agents' hands (Bash, and Write|Edit|MultiEdit|NotebookEdit).
// Why: in November 2026 agents pushed to open PRs over and over (one PR ran 125 times) and the
// whole 3,000-minute monthly quota was gone on the 7th.
// It fires on commands that start CI on GitHub: git push, gh pr create/ready/merge/reopen/update-branch,
// gh workflow run, gh run rerun, and a `gh api` call that dispatches, re-runs or merges; also behind
// timeout, xargs, `bash -c` and eval. Public repos are free and skipped. For a private repo it reads
// the verdict nebi/actions-budget.mjs cached in ~/.agents/nebi/state/actions-pace.json:
//   OK   silent
//   SLOW allow, with additionalContext on minutes used and how to push cheaper
//   STOP deny, unless Nebi opened the break-glass for that repo today: actions-budget.mjs
//        --break-glass <owner/repo>, run in a terminal (it refuses a shell without one, which is what
//        an agent gets). When GitHub does not say whether the repo is public, STOP denies with "retry".
// Whatever the verdict, an agent command that runs the break-glass, or writes one of the guard's
// state files (break-glass, pace, repo visibility) by shell or by file tool, is denied; `bash -c`
// and eval strings count. Reading them, or printing or searching for the flag's name, is not, and
// a pace or visibility fixture in a folder only known at run time ("$d/actions-pace.json") passes.
// It also carries the chained-check rule from check-chain.mjs: a git merge, git push or gh pr merge
// that runs in one command with a test or CI run whose result nothing reads is denied; a git commit
// in that shape only gets a note.
// A stale or missing verdict is used as is (a missing or other-month one counts as OK) and is
// refreshed by a detached background process, so the hook never waits on the GitHub API.
// Fail-safe: any error → exit 0 and no output, never blocks a tool.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainedCheck } from './check-chain.mjs';
import { isEntry } from './runtime.mjs';
import { INTERPRETERS, MAX_DEPTH, gitCommand, innerScript, invocation, scan } from './shell-words.mjs';

const PACE_MAX_AGE_MS = 20 * 60 * 1000;
const VISIBILITY_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_THROTTLE_MS = 5 * 60 * 1000;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const stateDir = () => process.env.NEBI_STATE_DIR || path.join(os.homedir(), '.agents', 'nebi', 'state');
const monthOf = (now) => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const expandHome = (word) => word.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, os.homedir());

// ---------------------------------------------------------------- reading the command

const GH_CI = [['pr', 'create'], ['pr', 'ready'], ['pr', 'merge'], ['pr', 'reopen'], ['pr', 'update-branch'], ['workflow', 'run'], ['run', 'rerun']];
// REST paths that start workflow runs when written to: a dispatch, a re-run, a merge.
const API_CI = /(?:^|\/)repos\/([^/\s]+)\/([^/\s]+)\/(?:\S*\/)?(?:dispatches|rerun|rerun-failed-jobs|merge)\/?$/;

const repoFlag = (args) => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-R' || args[i] === '--repo') return args[i + 1];
    if (args[i].startsWith('--repo=')) return args[i].slice(7);
  }
  return null;
};

/** The repo a `gh api` call starts CI on, or null. gh sends POST as soon as a field or body is given. */
function apiCiRepo(args) {
  const target = args.map((a) => API_CI.exec(a)).find(Boolean);
  if (!target) return null;
  let method = null;
  for (let i = 0; i < args.length && !method; i++) {
    if (args[i] === '-X' || args[i] === '--method') method = args[i + 1];
    else method = /^(?:-X|--method=)(.+)$/.exec(args[i])?.[1] ?? null;
  }
  const hasBody = args.some((a) => /^(-f|-F|--field|--raw-field|--input)/.test(a));
  return (method ?? (hasBody ? 'POST' : 'GET')).toUpperCase() === 'GET' ? null : `${target[1]}/${target[2]}`;
}

/** The first CI-starting command in a shell line: { kind, cwd, repo } (cwd follows `cd` and `git -C`), or null. */
export function ciCommand(command, baseCwd, depth = 0) {
  let cwd = baseCwd;
  const go = (dir) => { if (dir) cwd = path.resolve(cwd || '.', expandHome(dir)); };
  for (const words of scan(command).cmds) {
    const { name, args } = invocation(words);
    if (name === 'cd') { go(args[0]); continue; }
    if (name === 'git') {
      const { options, sub, rest } = gitCommand(args);
      let dir = cwd;
      for (const [at, option] of options.entries()) if (option === '-C') dir = path.resolve(dir || '.', options[at + 1] ?? '.');
      if (sub === 'push' && !rest.some((a) => a === '--dry-run' || a === '-n')) return { kind: 'git push', cwd: dir, repo: null };
    } else if (name === 'gh') {
      const rest = args.filter((a) => !a.startsWith('-'));
      const hit = GH_CI.find(([a, b]) => rest[0] === a && rest[1] === b);
      if (hit) return { kind: `gh ${hit.join(' ')}`, cwd, repo: repoFlag(args) };
      const apiRepo = rest[0] === 'api' ? apiCiRepo(args) : null;
      if (apiRepo) return { kind: 'gh api (starts CI)', cwd, repo: apiRepo };
    } else if (depth < MAX_DEPTH && !INTERPRETERS.has(name)) {
      // `bash -c "git push"`, `eval "git push"`, `env -S "git push"`: the string is a command line too.
      const inner = innerScript(name, args);
      const hit = inner === null ? null : ciCommand(inner, cwd, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

// ---------------------------------------------------------------- the guard's own state files

const STATE_FILE = /^actions-(break-glass|pace|repo-visibility)\.json/;
const BREAK_GLASS_FILE = /^actions-break-glass\.json/;
const FLAG = /^--break-glass(?:=|$)/;
// Tools that only search for or show text: naming the flag there runs nothing.
const SEARCH_TOOLS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
const PRINTERS = new Set(['echo', 'printf']);
const GIT_READS = new Set(['log', 'show', 'grep', 'diff', 'blame', 'shortlog', 'rev-list', 'reflog']);
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// Commands that write or remove every file they are given, and ones that write only the last.
const WRITES_ALL = new Set(['tee', 'mv', 'rm', 'unlink', 'touch', 'truncate', 'shred']);
const WRITES_LAST = new Set(['cp', 'ln', 'install', 'rsync', 'ditto', 'mv']);

const sameDir = (a, b) => {
  if (a === b) return true;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
};
const inStateDir = (dir, cwd) => sameDir(path.resolve(cwd || '.', expandHome(dir) || '.'), stateDir());

/**
 * Which of the guard's state files a path names in the real state folder: 'break-glass', 'state'
 * (pace or repo visibility), or null. In a shell word the folder may only be known when the shell runs
 * it (a variable, a glob): then the break-glass name alone decides, while a pace or visibility file
 * counts only when its folder is literally the state folder, so a fixture in "$d/" passes.
 */
function stateFileKind(word, cwd, { isShellWord = false } = {}) {
  if (typeof word !== 'string' || (isShellWord && /\s/.test(word))) return null;
  const name = path.basename(word);
  if (!STATE_FILE.test(name)) return null;
  const kind = BREAK_GLASS_FILE.test(name) ? 'break-glass' : 'state';
  const dir = expandHome(word).slice(0, -name.length);
  if (isShellWord && /[$`*?]/.test(dir)) return kind === 'break-glass' ? kind : null;
  return inStateDir(dir, cwd) ? kind : null;
}

/** True when these words run the break-glass flag; printing or searching for it runs nothing. */
function runsFlag(words) {
  if (!words.some((w) => FLAG.test(w))) return false;
  const { name, args } = invocation(words);
  if (SEARCH_TOOLS.has(name) || PRINTERS.has(name)) return false;
  if (name === 'git') return !GIT_READS.has(gitCommand(args).sub);
  if (name !== 'find') return true;
  // Only what find runs can run the flag: `-exec grep -l -- --break-glass {} +` searches.
  for (let i = 0; i < args.length; i++) {
    if (!FIND_RUNS.has(args[i])) continue;
    const end = args.findIndex((a, at) => at > i && (a === ';' || a === '+'));
    const part = args.slice(i + 1, end < 0 ? args.length : end);
    if (runsFlag(part)) return true;
    i = end < 0 ? args.length : end;
  }
  return false;
}

/**
 * What a command does to the CI break-glass: 'break-glass' when it runs the flag or writes the
 * break-glass file, 'state' when it writes the pace or visibility file, false otherwise. Prose (a quoted
 * note, a commit message, a heredoc body), a search or print of the flag's name and a read of the files
 * all pass. `bash -c`, `sh -c` and eval strings are read as commands too.
 */
export function touchesBreakGlass(command, baseCwd, depth = 0) {
  let cwd = baseCwd;
  const kindOf = (word) => stateFileKind(word, cwd, { isShellWord: true });
  for (const words of scan(command).cmds) {
    const { name, args } = invocation(words);
    if (name === 'cd') { if (args[0]) cwd = path.resolve(cwd || '.', expandHome(args[0])); continue; }
    if (runsFlag(words)) return 'break-glass';
    const files = args.filter((a) => !a.startsWith('-'));
    const written = [...words.writes];
    if (WRITES_ALL.has(name)) written.push(...files);
    if (WRITES_LAST.has(name) && files.length > 1) {
      const target = files.at(-1);
      written.push(target);
      // `cp x <state dir>/` writes x's own name there.
      if (inStateDir(target, cwd)) {
        const copied = files.slice(0, -1).map((f) => path.basename(f)).filter((f) => STATE_FILE.test(f));
        if (copied.length) return copied.some((f) => BREAK_GLASS_FILE.test(f)) ? 'break-glass' : 'state';
      }
    }
    if (/^(sed|perl)$/.test(name) && args.some((a) => /^-[A-Za-z]*i/.test(a))) written.push(...files);
    if (name === 'dd') written.push(...args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)));
    const kinds = written.map(kindOf);
    if (kinds.includes('break-glass')) return 'break-glass';
    if (kinds.includes('state')) return 'state';
    const inner = depth < MAX_DEPTH && !INTERPRETERS.has(name) ? innerScript(name, args) : null;
    const found = inner === null ? false : touchesBreakGlass(inner, cwd, depth + 1);
    if (found) return found;
  }
  return false;
}

// ---------------------------------------------------------------- the real dependencies

const GITHUB_REMOTE = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;

function remoteSlug(cwd) {
  const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const m = GITHUB_REMOTE.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The cached verdict, or null when there is none or it lacks the numbers a real account-wide run writes. */
function readPace() {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(stateDir(), 'actions-pace.json'), 'utf8'));
    return Number.isFinite(record?.used) && Number.isFinite(record?.quota) ? record : null;
  } catch { return null; }
}

const visibilityFile = () => path.join(stateDir(), 'actions-repo-visibility.json');

/**
 * true = private, false = public, null = unknown. A day's cache first, then one gh call. When gh
 * fails or is slow, an expired answer still stands: a repo's visibility almost never changes.
 */
function visibility(slug, now) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(visibilityFile(), 'utf8')); } catch {}
  const hit = cache[slug];
  if (hit && now.getTime() - hit.at < VISIBILITY_TTL_MS) return hit.private;
  let isPrivate;
  try {
    isPrivate = execFileSync('gh', ['api', `repos/${slug}`, '--jq', '.private'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch { return typeof hit?.private === 'boolean' ? hit.private : null; }
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(visibilityFile(), JSON.stringify({ ...cache, [slug]: { private: isPrivate, at: now.getTime() } }));
  } catch { /* the answer still stands */ }
  return isPrivate;
}

/** Start actions-budget.mjs in the background so the next hook finds a fresh verdict; at most once per 5 minutes. */
function refreshPace(now) {
  const marker = path.join(stateDir(), 'actions-pace.refresh');
  try {
    if (now.getTime() - fs.statSync(marker).mtimeMs < REFRESH_THROTTLE_MS) return;
  } catch { /* no marker yet */ }
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(marker, String(now.getTime()));
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'nebi', 'actions-budget.mjs');
  spawn(process.execPath, [script, '--json', '--refresh'], { detached: true, stdio: 'ignore', env: process.env }).unref();
}

/** True when Nebi opened the break-glass for this repo today (UTC). */
function breakGlass(slug, now) {
  let map = {};
  try { map = JSON.parse(fs.readFileSync(path.join(stateDir(), 'actions-break-glass.json'), 'utf8')); } catch { return false; }
  const today = now.toISOString().slice(0, 10);
  return Object.entries(map).some(([repo, day]) => repo.toLowerCase() === slug.toLowerCase() && day === today);
}

export const realDeps = () => ({ now: new Date(), readPace, remoteSlug, visibility, refreshPace, breakGlass });

// ---------------------------------------------------------------- the decision

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
// Context only: no permissionDecision, so the normal permission flow still runs.
const note = (text) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });

const BREAK_GLASS_DENY = 'Blocked: only Nebi opens the CI break-glass, by running actions-budget.mjs --break-glass in a terminal. '
  + 'Do not run it, write the guard\'s state files (break-glass, pace, repo visibility), or look for another way around the CI budget. '
  + 'Report that the push is waiting on it.';
const STATE_DENY = 'Blocked: actions-pace.json and actions-repo-visibility.json in ~/.agents/nebi/state are written only by actions-budget.mjs '
  + 'and this guard, so the CI verdict stays honest. Read them freely; do not edit, copy over or remove them. '
  + 'For a test fixture, write to a temp folder (d=$(mktemp -d)) and point NEBI_STATE_DIR at it.';

function facts(p, ageMin) {
  return `GitHub Actions minutes this month: ${p.used} of ${p.quota} used (pace line ${p.paceLine}, ${p.reserve} kept in reserve), `
    + `${p.dailyBudget} min/day left for the ${p.daysLeft} days to go (figures ${ageMin} min old).`;
}

/** The hook's JSON answer for one PreToolUse payload, or null to stay silent. Any error stays silent too. */
export function decide(input, deps = realDeps()) {
  try { return decideOrThrow(input, deps); } catch { return null; }
}

function decideOrThrow(input, deps) {
  const cwd = input?.tool_input?.cwd ?? input?.cwd ?? process.cwd();
  if (FILE_TOOLS.has(input?.tool_name)) {
    const file = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;
    const kind = stateFileKind(file, cwd);
    return kind ? deny(kind === 'break-glass' ? BREAK_GLASS_DENY : STATE_DENY) : null;
  }
  if (input?.tool_name !== 'Bash') return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !/\b(git|gh)\b|break-glass|actions-(pace|repo-visibility)/.test(command)) return null;
  const touched = touchesBreakGlass(command, cwd);
  if (touched) return deny(touched === 'break-glass' ? BREAK_GLASS_DENY : STATE_DENY);

  let chain = null;
  try { chain = chainedCheck(command); } catch { /* the budget check still runs */ }
  if (chain?.deny) return deny(chain.deny);
  const budget = budgetDecision(command, cwd, deps);
  if (!chain?.advise) return budget;
  if (!budget) return note(chain.advise);
  if (budget.hookSpecificOutput.permissionDecision) return budget;
  return note(`${budget.hookSpecificOutput.additionalContext}\n${chain.advise}`);
}

/** The pacing answer for a command that starts CI: null, a SLOW note or a STOP deny. */
function budgetDecision(command, cwd, deps) {
  const hit = ciCommand(command, cwd);
  if (!hit) return null;

  const now = deps.now;
  const pace = deps.readPace();
  const isCurrent = pace && pace.month === monthOf(now);
  if (!isCurrent || now.getTime() - pace.at > PACE_MAX_AGE_MS) deps.refreshPace(now);
  if (!isCurrent || pace.verdict === 'OK') return null;

  const slug = hit.repo ? hit.repo.split('/').slice(-2).join('/') : deps.remoteSlug(hit.cwd);
  if (!slug) return null; // not on GitHub
  const isPrivate = deps.visibility(slug, now);
  if (isPrivate === false) return null; // public repos are free

  const ageMin = Math.max(0, Math.round((now.getTime() - pace.at) / 60000));
  if (isPrivate !== true) {
    // Unknown: gh failed and no earlier answer is cached. Under STOP a guess could burn the reserve.
    if (pace.verdict !== 'STOP' || deps.breakGlass(slug, now)) return null;
    return deny(`Blocked: ${hit.kind} on ${slug} starts CI if the repo is private, and GitHub did not answer whether it is. ${facts(pace, ageMin)} `
      + `The month's CI allowance is spent or far ahead of pace, so this waits until that is known: public repos pass. `
      + `Retry in a minute; if it still fails, check \`gh auth status\` and report that the push is waiting on it. `
      + `Nebi can allow pushes to ${slug} for today by running \`node ~/.claude/nebi/actions-budget.mjs --break-glass ${slug}\` in a terminal.`);
  }
  const base = `${hit.kind} on private repo ${slug} starts CI. ${facts(pace, ageMin)}`;
  if (pace.verdict === 'SLOW') {
    return note(`${base} Running ahead of pace. Verify locally first, batch commits into one push, keep PRs as drafts, avoid re-runs.`);
  }
  if (deps.breakGlass(slug, now)) return null;
  return deny(`Blocked: ${base} The month's CI allowance is spent or far ahead of pace. Do not retry, loop or look for a way around this. `
    + `Run the repo's checks locally, keep the commits unpushed, and report that the push is waiting on the CI budget. `
    + `Nebi can allow pushes to ${slug} for today by running \`node ~/.claude/nebi/actions-budget.mjs --break-glass ${slug}\` in a terminal.`);
}

function main() {
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const out = decide(input);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (isEntry(import.meta.url)) {
  try { main(); } catch { /* fail-safe */ }
  process.exit(0);
}
