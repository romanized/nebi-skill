#!/usr/bin/env node
// kill-guard.mjs — Claude Code PreToolUse hook (matcher Bash): denies kill commands
// that would kill far more than the agent meant to.
// Why: on 2026-10-12 two sub-agents killed every other Claude session and all
// Chrome tabs, twice. macOS pkill stops reading options at the first pattern, so
// in `pkill -f "cat" -U $(id -u) -x` and `pkill -f "recv.py" -n -o` the trailing
// "-U", "-x", "-n", "-o" became extra -f patterns ("cat" also hits "Applications").
// pkill skips its own ancestors, so the session that fired it survived.
// On 2026-12-06 `pkill -f "smoke-c1.mjs"` killed three sibling lanes: a headless
// claude carries its whole prompt in its command line, and their briefs named that file.
// Rules, applied to pkill, to killall and to a pgrep whose output feeds kill:
//   1. no option after the first pattern (put options first, or use `--`);
//   2. a pattern must not be a shared name such as node, claude or chrome, alone, as one
//      side of an `a|b` pattern, wrapped in wildcards, or cut short (`claud`, `chrom`);
//      without -x it must also be 5+ characters. killall matches whole names, so a short
//      exact name such as Dock is fine there (not with -m, which makes it a pattern);
//   3. a -f pattern must not match another running Claude session's command line.
// And to kill itself:
//   4. no `kill … -1` (every process you own), and no pkill/killall by owner with no pattern (`pkill -U 501`);
//   5. no kill fed by a process list filtered on a shared name (`ps | grep claude | xargs kill`), when
//      that list reaches the kill: the same pipeline, a $( … ) in it, or a variable set from it earlier.
// The command is read by the shared scanner in shell-words.mjs: only the command word counts,
// so `grep -rn pkill .` searches for a word and `echo pkill -f cat` prints one;
// comments and heredoc bodies are data, while $( … ), backticks, `sh -c`/`eval`
// strings and `python3 -c`/`node -e`/`osascript -e` code run and are scanned;
// redirections such as 2>&1 are not patterns; \pkill and /usr/bin/pkill are pkill.
// Fail-safe: any error → exit 0, never blocks a tool.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isEntry } from './runtime.mjs';
import { INTERPRETERS, MAX_DEPTH, baseName, innerScript, invocation, isCommandWord, literalPart, scan } from './shell-words.mjs';

// pkill/pgrep options that take a value (macOS BSD; -d is pgrep's delimiter, -s a session id), and killall's.
const ARG_FLAGS = new Set(['F', 'G', 'M', 'N', 'P', 'U', 'c', 'd', 'g', 'j', 's', 't', 'u']);
const KILLALL_ARG_FLAGS = new Set(['c', 't', 'u']);
// Names many unrelated processes share: every Claude session, its MCP servers, the browser, the terminal.
const SHARED = ['claude', 'claude code', 'node', 'bun', 'npm', 'npx', 'python', 'python3', 'zsh', 'bash', 'sh',
  'chrome', 'google chrome', 'google chrome helper', 'ghostty', 'codex', 'chatgpt'];
const isShared = (text) => SHARED.includes(text.toLowerCase());
// `claud` and `chrom` match as substrings just as well as the full name does.
const isSharedPrefix = (text) => text.length >= 4 && SHARED.some((name) => name.startsWith(text.toLowerCase()));
// Interpreter code that can start a shell command; only then is a string in it read as shell text.
const SHELL_OUT = /\b(exec\w*|system|spawn\w*|popen\w*)\b|subprocess|do shell script|`|%x/i;
// Options that already narrow a pkill to one parent, process group, session or terminal.
const NARROWING_FLAGS = ['P', 'g', 's', 't'];
// Options that pick processes by owner: with no pattern and nothing narrower, that is every process the user owns.
const OWNER_FLAGS = ['U', 'u', 'G'];

/** The options, patterns and (killall -c) extra names of a pkill/killall/pgrep argument list. */
function readArgs(args, name) {
  const valueFlags = name === 'killall' ? KILLALL_ARG_FLAGS : ARG_FLAGS;
  const flags = new Set();
  const values = {};
  const named = [];
  let i = 0;
  let afterDashDash = false;
  for (; i < args.length; i++) {
    const t = args[i];
    if (t === '--') { afterDashDash = true; i++; break; }
    if (!t.startsWith('-') || t === '-') break;
    if (i === 0 && /^-([0-9]+|[A-Z]{2,}[0-9]*)$/.test(t)) continue; // signal: -9, -TERM, -USR1
    const letters = t.slice(1);
    const at = [...letters].findIndex((c) => valueFlags.has(c));
    for (const c of at < 0 ? letters : letters.slice(0, at + 1)) flags.add(c);
    if (at < 0) continue;
    const value = at === letters.length - 1 ? args[++i] : letters.slice(at + 1); // the next token, or attached
    if (value !== undefined) values[letters[at]] = value;
    if (name === 'killall' && letters[at] === 'c' && value) named.push(value); // -c <name> is a name to match
  }
  return { flags, values, patterns: args.slice(i), named, afterDashDash };
}

// A pattern is read as plain words: anchors, wildcards and quotes do not make it specific, and each
// side of `a|b` matches on its own. Only its literal part is known here, since the shell fills in
// $( … ), $NAME and the like when it runs: "$(printf cat)" may well be "cat".
const pieces = (pattern) => literalPart(pattern).split('|')
  .map((piece) => piece.replace(/[\^$()\\'"[\]{}.*+?]/g, ' ').replace(/\s+/g, ' ').trim());
const expands = (pattern) => literalPart(pattern) !== pattern;

/** Why this pkill/killall/pgrep argument list is dangerous, or null when it is fine. */
export function problemWith(args, name = 'pkill') {
  const { flags, values, patterns: listed, named, afterDashDash } = readArgs(args, name);
  const patterns = [...listed, ...named];
  if (patterns.length === 0) {
    // `pkill -U 501`, `killall -u nebi`: no pattern, so every process that user owns matches.
    const owner = OWNER_FLAGS.find((flag) => values[flag] !== undefined && (name !== 'killall' || flag === 'u'));
    if (owner === undefined || NARROWING_FLAGS.some((flag) => values[flag] !== undefined)) return null;
    const whose = owner === 'G' ? 'in that group' : 'that user owns';
    return `"-${owner} ${values[owner]}" with no pattern kills every process ${whose}: for your own user that is every process you own, every Claude session, the browser and the terminal included. Kill the exact PID you started (kill <pid>), or add a long, specific pattern such as the script's full path.`;
  }
  if (!afterDashDash) {
    const late = listed.slice(1).find((t) => t.startsWith('-') && t !== '-');
    if (late) {
      return `"${late}" comes after the pattern "${listed[0]}". macOS ${name} stops reading options at the first pattern, so "${late}" becomes another pattern that matches almost every process (this killed every Claude session and all Chrome tabs twice on 2026-10-12). Put all options before the pattern, or better, kill the exact PID.`;
    }
  }
  // killall matches the whole name unless -m makes it a pattern; pkill does with -x.
  const isExact = name === 'killall' ? !flags.has('m') : flags.has('x');
  const sharedPiece = (p) => pieces(p).find((piece) => isShared(piece) || (!isExact && isSharedPrefix(piece)));
  // With an exact match any expansion leaves the name unknown; without one, a short piece matches too much.
  const broad = patterns.find((p) => sharedPiece(p) !== undefined || (isExact ? expands(p) : pieces(p).some((piece) => piece.length < 5)));
  if (broad === undefined) return null;
  const plain = pieces(broad).join(' ').trim();
  const killByPid = 'Kill the exact PID you started';
  if (expands(broad) && plain === '') {
    return `pattern "${broad}" has no literal part to judge, only a variable or substitution the shell fills in when it runs, so it is too broad to allow: it may match any process. Kill the PID (kill "$PID"), or put the literal script path in the pattern.`;
  }
  const known = expands(broad) ? `, judged on its literal part "${plain}" because the shell fills in the rest when it runs,` : '';
  if (isExact) {
    const shared = sharedPiece(broad);
    const why = shared !== undefined
      ? `${name} kills every process named "${shared}", and other Claude sessions, their MCP servers or the browser run under that name`
      : `the exact name is only known when the shell runs it`;
    return `name "${broad}"${known} is too broad: ${why}. ${killByPid} (kill <pid>).`;
  }
  return `pattern "${broad}"${known} is too broad: ${name} matches it as a substring${flags.has('f') ? ' of every full command line' : ' of every process name'}, so it also hits other Claude sessions, their MCP servers and Chrome (e.g. "cat" matches "Applications"). ${killByPid}, or use a long, specific pattern such as the script's full path.`;
}

// ---------------------------------------------------------------- other Claude sessions

/** Every running process as { pid: this hook's pid, list: [{ pid, ppid, command }] }. NEBI_KILL_GUARD_PS names a file to read instead (tests). */
function runningProcesses() {
  const file = process.env.NEBI_KILL_GUARD_PS;
  const text = file
    ? readFileSync(file, 'utf8')
    : execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 1500, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  return { pid: process.pid, list: parseProcessList(text) };
}

/** `ps -o pid=,ppid=,command=` output as records; a prompt's later lines stay with their process. */
export function parseProcessList(text) {
  const list = [];
  for (const line of text.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (row) list.push({ pid: Number(row[1]), ppid: Number(row[2]), command: row[3] });
    else if (list.length) list.at(-1).command += `\n${line}`;
  }
  return list;
}

const isClaude = (command) => {
  const [first = '', second = ''] = command.trimStart().split(/\s+/, 2);
  return baseName(first) === 'claude' || (/^(node|bun)$/.test(baseName(first)) && /claude-code|\/claude(\.[cm]?js)?$/.test(second));
};

/**
 * Why a `pkill -f` (or a pgrep -f feeding kill) would hit other Claude sessions, or null.
 * `lookup` returns the process list; the caller's own ancestors are left out, as pkill leaves them alone.
 * Any doubt (no list, a pattern with expansions or one JavaScript cannot read) is null.
 */
function sessionProblem(args, name, lookup) {
  const { flags, patterns } = readArgs(args, name);
  if (!flags.has('f') || NARROWING_FLAGS.some((flag) => flags.has(flag))) return null;
  let procs;
  try { procs = lookup(); } catch { return null; }
  if (!Array.isArray(procs?.list) || procs.list.length === 0) return null;
  const parentOf = new Map(procs.list.map((p) => [p.pid, p.ppid]));
  const mine = new Set();
  for (let pid = procs.pid; pid && !mine.has(pid); pid = parentOf.get(pid)) mine.add(pid);
  for (const pattern of patterns) {
    if (expands(pattern)) continue;
    let matcher;
    try { matcher = new RegExp(pattern, flags.has('i') ? 'i' : ''); } catch { continue; }
    const hits = procs.list.filter((p) => !mine.has(p.pid) && isClaude(p.command) && matcher.test(p.command));
    if (hits.length === 0) continue;
    const sessions = hits.length === 1 ? '1 other Claude session' : `${hits.length} other Claude sessions`;
    return `pattern "${pattern}" also matches ${sessions} (PID ${hits.map((p) => p.pid).join(', ')}). A headless claude carries its whole prompt in its command line, so ${name} -f hits every session whose prompt mentions that text (this killed three sibling lanes on 2026-12-06). Kill by PID instead: \`kill <pid>\`, with the PID from $! when you start the process, or from \`pgrep -fl\` on the pattern, taking the line that is not a claude process.`;
  }
  return null;
}

// ---------------------------------------------------------------- kill itself

/** Why this `kill` argument list is dangerous, or null. The first argument may be the signal (-1 is HUP there). */
function killProblem(args) {
  if (args.slice(1).includes('-1')) {
    return '"-1" as a PID signals every process you own: all Claude sessions, the browser and the terminal. Kill the exact PID you started (kill <pid>).';
  }
  return null;
}

/** A shared name a grep or awk stage filters a piped list on (`grep -i claude`, `awk '/node/…'`), or undefined. */
function sharedFilter(words) {
  if (words.sep !== '|' && words.sep !== '|&') return undefined;
  const { name, args } = invocation(words);
  let terms = [];
  if (/^(grep|egrep|fgrep|rg)$/.test(name)) terms = args.filter((a) => !a.startsWith('-'));
  else if (/^g?awk$/.test(name)) terms = args.flatMap((a) => [...a.matchAll(/\/((?:[^/\\\n]|\\.)+)\//g)].map((m) => m[1]));
  // `[c]laude` is the usual trick to keep grep from matching itself: still claude.
  return terms.flatMap((term) => pieces(term.replace(/\[(\w)\]/g, '$1'))).find(isShared);
}

// Loop words that keep a pipeline going until their `done`: `ps … | while read p; do kill $p; done`.
const LOOPS = new Set(['while', 'until', 'for', 'select']);

/** The commands of one nesting level: those not inside another command's $( … ) in the same list. */
const ownLevel = (list) => {
  const deeper = new Set(list.flatMap((words) => words.inner ?? []));
  return list.filter((words) => !deeper.has(words));
};

/** One level's commands split into pipelines; a loop piped into keeps going until its `done`. */
function pipelines(list) {
  const out = [];
  let loops = 0;
  for (const words of list) {
    const joins = loops > 0 || words.sep === '|' || words.sep === '|&';
    if (joins && out.length) out.at(-1).push(words);
    else out.push([words]);
    if (LOOPS.has(words[0])) loops++;
    if (words[0] === 'done' && loops > 0) loops--;
  }
  return out;
}

/** A kill whose PIDs are not all literal numbers: it takes them from somewhere. */
const isFedKill = (words) => {
  const { name, args } = invocation(words);
  const pids = args.filter((a) => !a.startsWith('-'));
  return name === 'kill' && (pids.length === 0 || pids.some((pid) => !/^\d+$/.test(pid)));
};

/** The shared name a pipeline that lists processes with ps filters on, or undefined. */
const sharedList = (pipeline) => (pipeline.some((words) => invocation(words).name === 'ps')
  ? pipeline.map(sharedFilter).find((name) => name !== undefined)
  : undefined);

/**
 * Why a kill fed by a filtered process list is dangerous (`ps aux | grep claude | xargs kill`), or null.
 * Only a list that reaches the kill counts: the same pipeline, or a ps pipeline inside a $( … ) or
 * <( … ) of that pipeline, such as the kill's own. `lsof -ti:3000 | xargs kill; ps aux | grep node` only looks at the list afterwards.
 */
/** Variables one level sets from a ps list filtered on a shared name: `pids=$(ps aux | grep node | awk …)` gives { pids: 'node' }. */
function keptLists(level) {
  const kept = {};
  for (const words of level) {
    const shared = pipelines(ownLevel(words.inner ?? [])).map(sharedList).find((name) => name !== undefined);
    if (shared === undefined) continue;
    for (const word of words) {
      const name = /^([A-Za-z_]\w*)=/.exec(word)?.[1];
      if (name && /\$\(|`/.test(word)) kept[name] = shared;
    }
  }
  return kept;
}

function fedKillProblem(cmds, depth = 0) {
  if (depth > MAX_DEPTH) return null;
  const level = ownLevel(cmds);
  const kept = keptLists(level);
  // A list kept in a variable reaches the kill later: `pids=$(ps … | grep node); kill $pids`.
  const viaVariable = (pipeline) => kept[Object.keys(kept).find((name) => pipeline.some((words) => words.some((w) => new RegExp(`\\$\\{?${name}\\b`).test(w))))];
  for (const pipeline of pipelines(level)) {
    const kills = pipeline.filter(isFedKill);
    // The list can also come in through a substitution: `kill $(ps … | grep node)`, `done < <(ps … | grep node)`.
    const fed = () => pipeline.flatMap((words) => pipelines(ownLevel(words.inner ?? []))).map(sharedList).find((name) => name !== undefined);
    const shared = kills.length === 0 ? undefined : sharedList(pipeline) ?? fed() ?? viaVariable(pipeline);
    if (shared !== undefined) {
      return `the process list is filtered on "${shared}", a name every Claude session, its MCP servers or the browser runs under, so this kills all of them. Kill the exact PID you started (kill <pid>), or filter on something only your process has, such as the script's full path.`;
    }
    for (const words of pipeline) {
      const inner = words.inner?.length ? fedKillProblem(words.inner, depth + 1) : null;
      if (inner) return inner;
    }
  }
  return null;
}

/** First dangerous pkill/killall/kill (or pgrep feeding kill) in a shell command, or null. `lookup` lists the running processes; without it rule 3 is skipped. */
export function check(command, depth = 0, lookup = null) {
  const cmds = scan(command).cmds;
  const has = (words, name) => words.some((w) => baseName(w) === name);
  // Any kill in the command makes a pgrep pick what dies: `kill $(pgrep …)`,
  // `pgrep … | xargs kill`, `pgrep … | while read p; do kill $p; done`.
  const feedsKill = cmds.some((words) => has(words, 'kill') || has(words, 'killall'));
  for (const words of cmds) {
    const { at: start, name, args } = invocation(words);
    // Only the command word counts, so `grep -rn pkill .` and `echo pkill -f cat` pass;
    // wrapper words (`timeout 5`, `env -i`) still lead to the command they run.
    for (const [at, word] of words.entries()) {
      if (!isCommandWord(words, start, at)) continue;
      const wordName = baseName(word);
      const rest = words.slice(at + 1);
      let problem = null;
      if (wordName === 'kill') problem = killProblem(rest);
      else if (wordName === 'pkill' || wordName === 'killall' || (wordName === 'pgrep' && feedsKill)) {
        problem = problemWith(rest, wordName) ?? (lookup && wordName !== 'killall' ? sessionProblem(rest, wordName, lookup) : null);
      }
      if (problem) return `Blocked ${wordName}: ${problem}`;
    }
    const inner = depth < MAX_DEPTH ? innerScript(name, args) : null;
    if (inner === null) continue;
    if (name === 'osascript') {
      const quit = /\bquit\s+app\s+["']?([^"'\n]+?)["']?\s*$/im.exec(inner);
      if (quit && isShared(quit[1])) return `Blocked osascript: quit app "${quit[1]}" quits every ${quit[1]} process`;
    }
    // Interpreter code that shells out is also scanned with quotes stripped: there a string is shell text.
    // Code that only prints or compares a string (`print("pkill -f node is blocked")`) runs nothing.
    const reason = check(inner, depth + 1, lookup)
      ?? (INTERPRETERS.has(name) && SHELL_OUT.test(inner) ? check(inner.replace(/['"]/g, ''), depth + 1, lookup) : null);
    if (reason) return reason;
  }
  const fed = fedKillProblem(cmds);
  return fed ? `Blocked kill: ${fed}` : null;
}

/** The cheap first test: a command with none of these words cannot be a mass kill. hookc.toml [kill-guard] must let all of them through. */
export function mayKill(command) {
  // Quotes and escapes can split the name (`p'kill'`), so the gate tests a stripped copy;
  // osascript is gated too because `quit app "…"` kills without naming pkill.
  const bare = command.replace(/['"\\]/g, '');
  return /\b(pkill|pgrep|killall|osascript)\b/.test(bare) || (/\bkill\b/.test(bare) && /\bps\b|\s-1(?![\w.])/.test(bare));
}

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (input?.tool_name !== 'Bash') return;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !mayKill(command)) return;
  let processes; // listed once, and only when a pkill -f gets that far
  const reason = check(command, 0, () => (processes ??= runningProcesses()));
  if (!reason) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }));
}

if (isEntry(import.meta.url)) {
  try { main(); } catch { /* fail-safe */ }
  process.exit(0);
}
