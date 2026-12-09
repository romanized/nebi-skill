#!/usr/bin/env node
// actions-guard.mjs — Claude Code PreToolUse hook (matcher Bash): paces GitHub Actions minutes.
// Why: in November 2026 agents pushed to open PRs over and over (one PR ran 125 times) and the
// whole 3,000-minute monthly quota was gone on the 7th.
// It fires only on commands that start CI on GitHub: git push, gh pr create, gh pr ready,
// gh workflow run, gh run rerun. Public repos are free and skipped. For a private repo it reads
// the verdict nebi/actions-budget.mjs cached in ~/.agents/nebi/state/actions-pace.json:
//   OK   silent
//   SLOW allow, with additionalContext on minutes used and how to push cheaper
//   STOP deny, unless Nebi opened the break-glass for that repo today: actions-budget.mjs
//        --break-glass <owner/repo>, run in a terminal (it refuses a shell without one, which is what
//        an agent gets). Agent commands that run it or touch its file are denied here, whatever the verdict.
// A stale or missing verdict is used as is (a missing or other-month one counts as OK) and is
// refreshed by a detached background process, so the hook never waits on the GitHub API.
// Fail-safe: any error → exit 0 and no output, never blocks a tool.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACE_MAX_AGE_MS = 20 * 60 * 1000;
const VISIBILITY_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_THROTTLE_MS = 5 * 60 * 1000;
const WRAPPERS = new Set(['sudo', 'command', 'exec', 'env', 'nohup', 'time', 'then', 'do', 'else', '!']);

const stateDir = () => process.env.NEBI_STATE_DIR || path.join(os.homedir(), '.agents', 'nebi', 'state');
const monthOf = (now) => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

// ---------------------------------------------------------------- reading the command

/** Simple commands of a shell line as word lists; quotes removed, comments and heredoc bodies dropped. */
export function splitCommands(text) {
  const cmds = [];
  let words = [];
  let word = '';
  let isWord = false;
  const endWord = () => { if (isWord) words.push(word); word = ''; isWord = false; };
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = []; };
  const heredocs = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { word += text[i + 1] ?? ''; isWord = true; i++; }
    else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end < 0 ? text.length : end);
      isWord = true;
      i = end < 0 ? text.length : end;
    } else if (ch === '"') {
      isWord = true;
      for (i++; i < text.length && text[i] !== '"'; i++) word += text[i] === '\\' ? (text[++i] ?? '') : text[i];
    } else if (ch === '#' && !isWord) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      endWord();
      const tag = /^<<-?\s*(['"]?)([\w-]+)\1/.exec(text.slice(i));
      if (tag) { heredocs.push(tag[2]); i += tag[0].length - 1; } else i++;
    } else if (ch === '\n') {
      endCmd();
      for (const end of heredocs.splice(0)) {
        for (let from = i + 1; from <= text.length;) {
          const nl = text.indexOf('\n', from);
          const stop = nl < 0 ? text.length : nl;
          if (text.slice(from, stop).trim() === end) { i = stop; break; }
          if (nl < 0) { i = text.length; break; }
          from = stop + 1;
        }
      }
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') endCmd();
    else if (/\s/.test(ch)) endWord();
    else { word += ch; isWord = true; }
  }
  endCmd();
  return cmds;
}

const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const GH_CI = [['pr', 'create'], ['pr', 'ready'], ['workflow', 'run'], ['run', 'rerun']];

const repoFlag = (args) => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-R' || args[i] === '--repo') return args[i + 1];
    if (args[i].startsWith('--repo=')) return args[i].slice(7);
  }
  return null;
};

/** The first CI-starting command in a shell line: { kind, cwd, repo } (cwd follows `cd` and `git -C`), or null. */
export function ciCommand(command, baseCwd) {
  let cwd = baseCwd;
  const go = (dir) => { if (dir) cwd = path.resolve(cwd || '.', dir.replace(/^~(?=$|\/)/, os.homedir())); };
  for (const words of splitCommands(command)) {
    let i = 0;
    while (i < words.length && (WRAPPERS.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]))) i++;
    const name = (words[i] ?? '').split('/').pop();
    const args = words.slice(i + 1);
    if (name === 'cd') { go(args[0]); continue; }
    if (name === 'git') {
      let at = 0;
      let dir = cwd;
      while (at < args.length && args[at].startsWith('-')) {
        if (args[at] === '-C') dir = path.resolve(dir || '.', args[at + 1] ?? '.');
        at += GIT_VALUE_FLAGS.has(args[at]) ? 2 : 1;
      }
      if (args[at] === 'push' && !args.slice(at + 1).some((a) => a === '--dry-run' || a === '-n')) {
        return { kind: 'git push', cwd: dir, repo: null };
      }
    } else if (name === 'gh') {
      const rest = args.filter((a) => !a.startsWith('-'));
      const hit = GH_CI.find(([a, b]) => rest[0] === a && rest[1] === b);
      if (hit) return { kind: `gh ${hit.join(' ')}`, cwd, repo: repoFlag(args) };
    }
  }
  return null;
}

// ---------------------------------------------------------------- the real dependencies

const GITHUB_REMOTE = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;

function remoteSlug(cwd) {
  const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const m = GITHUB_REMOTE.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

function readPace() {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir(), 'actions-pace.json'), 'utf8')); } catch { return null; }
}

const visibilityFile = () => path.join(stateDir(), 'actions-repo-visibility.json');

/** true = private, false = public, null = unknown. A day's cache first, then one quick gh call. */
function visibility(slug, now) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(visibilityFile(), 'utf8')); } catch {}
  const hit = cache[slug];
  if (hit && now.getTime() - hit.at < VISIBILITY_TTL_MS) return hit.private;
  let isPrivate;
  try {
    isPrivate = execFileSync('gh', ['api', `repos/${slug}`, '--jq', '.private'], { encoding: 'utf8', timeout: 700, stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch { return null; }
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

/** Runs the break-glass flag or names its state file as a bare word. Prose (a quoted note, a commit
 *  message, a heredoc body) passes, so writing about the break-glass is never blocked. */
export function touchesBreakGlass(command) {
  return splitCommands(command).some((words) => words.some((w) => /^--break-glass(?:=|$)/.test(w) || (!/\s/.test(w) && w.includes('actions-break-glass'))));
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

function facts(p, ageMin) {
  return `GitHub Actions minutes this month: ${p.used} of ${p.quota} used (pace line ${p.paceLine}, ${p.reserve} kept in reserve), `
    + `${p.dailyBudget} min/day left for the ${p.daysLeft} days to go (figures ${ageMin} min old).`;
}

/** The hook's JSON answer for one PreToolUse payload, or null to stay silent. Any error stays silent too. */
export function decide(input, deps = realDeps()) {
  try { return decideOrThrow(input, deps); } catch { return null; }
}

function decideOrThrow(input, deps) {
  if (input?.tool_name !== 'Bash') return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !/\b(git|gh)\b|break-glass/.test(command)) return null;
  if (touchesBreakGlass(command)) {
    return deny('Blocked: only Nebi opens the CI break-glass, by running actions-budget.mjs --break-glass in a terminal. '
      + 'Do not run it, create or edit its file, or look for another way around the CI budget. Report that the push is waiting on it.');
  }
  const hit = ciCommand(command, input?.tool_input?.cwd ?? input?.cwd ?? process.cwd());
  if (!hit) return null;

  const now = deps.now;
  let pace = deps.readPace();
  const isCurrent = pace && pace.month === monthOf(now);
  if (!isCurrent || now.getTime() - pace.at > PACE_MAX_AGE_MS) deps.refreshPace(now);
  if (!isCurrent || pace.verdict === 'OK') return null;

  const slug = hit.repo ? hit.repo.split('/').slice(-2).join('/') : deps.remoteSlug(hit.cwd);
  if (!slug || deps.visibility(slug, now) !== true) return null; // public, unknown or not on GitHub

  const ageMin = Math.max(0, Math.round((now.getTime() - pace.at) / 60000));
  const base = `${hit.kind} on private repo ${slug} starts CI. ${facts(pace, ageMin)}`;
  if (pace.verdict === 'SLOW') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: `${base} Running ahead of pace. Verify locally first, batch commits into one push, keep PRs as drafts, avoid re-runs.`,
      },
    };
  }
  if (deps.breakGlass(slug, now)) return null;
  return deny(`Blocked: ${base} The month's CI allowance is spent or far ahead of pace. Do not retry, loop or look for a way around this. `
    + `Run the repo's checks locally, keep the commits unpushed, and report that the push is waiting on the CI budget. `
    + `Nebi can allow pushes to ${slug} for today by running \`node ~/.claude/nebi/actions-budget.mjs --break-glass ${slug}\` in a terminal.`);
}

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

function main() {
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const out = decide(input);
  if (out) process.stdout.write(JSON.stringify(out));
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try { main(); } catch { /* fail-safe */ }
  process.exit(0);
}
