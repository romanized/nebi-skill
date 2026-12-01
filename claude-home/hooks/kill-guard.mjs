#!/usr/bin/env node
// kill-guard.mjs — Claude Code PreToolUse hook (matcher Bash): denies pkill calls
// that would kill far more than the agent meant to.
// Why: on 2026-10-12 two sub-agents killed every other Claude session and all
// Chrome tabs, twice. macOS pkill stops reading options at the first pattern, so
// in `pkill -f "cat" -U $(id -u) -x` and `pkill -f "recv.py" -n -o` the trailing
// "-U", "-x", "-n", "-o" became extra -f patterns ("cat" also hits "Applications").
// pkill skips its own ancestors, so the session that fired it survived.
// Rules, applied to pkill, to killall and to a pgrep whose output feeds kill:
//   1. no option after the first pattern (put options first, or use `--`);
//   2. a pattern must not be a bare shared name such as node, claude or chrome
//      (with or without -x); without -x it must also be 5+ characters.
// The command is read by one small shell scanner: only the command word counts,
// so `grep -rn pkill .` searches for a word and `echo pkill -f cat` prints one;
// comments and heredoc bodies are data, while $( … ), backticks, `sh -c`/`eval`
// strings and `python3 -c`/`node -e`/`osascript -e` code run and are scanned;
// redirections such as 2>&1 are not patterns; \pkill and /usr/bin/pkill are pkill.
// Fail-safe: any error → exit 0, never blocks a tool.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// pkill/pgrep options that take a value (macOS BSD).
const ARG_FLAGS = new Set(['F', 'G', 'M', 'N', 'P', 'U', 'c', 'g', 'j', 't', 'u']);
const SHARED_NAMES = /^(claude|claude code|node|bun|npm|npx|python3?|zsh|bash|sh|chrome|google chrome|google chrome helper|ghostty|codex|chatgpt)$/i;
// Words before the real command that leave it the command: `sudo pkill`, `command pkill`.
const PREFIXES = new Set(['sudo', 'command', 'builtin', 'exec', 'env', 'nohup', 'time', 'nice', 'timeout', 'gtimeout',
  'caffeinate', 'stdbuf', 'xargs', 'then', 'do', 'else', '!']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Commands that run the words after them as a command: `timeout 5 pkill …`, `xargs pkill …`,
// osascript's `do shell script "…"`.
const WRAPPERS = new Set([...PREFIXES, 'strace', 'watch', 'shell', 'script']);
// Interpreters whose -c/-e code can shell out: `python3 -c '…os.system("pkill …")'`.
const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby', 'node', 'bun', 'php', 'osascript']);
const MAX_DEPTH = 4;

/**
 * The simple commands in a shell command, each a word list with quotes and escapes
 * removed and redirections dropped. What runs inside $( … ), backticks and <( … ) comes
 * back as commands of its own, and so does a heredoc body fed to a shell; a command
 * whose words held $( … ) or backticks has `hasSubstitution` set. `closer` ends a
 * substitution; `isMath` reads $(( … )), where `<<` and `>` are operators, not redirections.
 */
function scan(text, start = 0, closer = '', isMath = false) {
  const cmds = [];
  const heredocs = []; // { end, isIndented, reader } waiting for the next newline
  let words = [];
  let word = '';
  let isWord = false;
  let isTarget = false; // the next word is a redirection's target
  let hasSub = false;
  let parens = 0;
  const endWord = () => {
    if (isWord && !isTarget) words.push(word);
    if (isWord) isTarget = false;
    word = '';
    isWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) cmds.push(Object.assign(words, { hasSubstitution: hasSub }));
    words = [];
    hasSub = false;
  };
  // $( … ) or backticks from `from` (just inside) to `close`: its commands, its text kept in the word.
  const substitute = (at, from, close) => {
    const inner = scan(text, from, close);
    cmds.push(...inner.cmds);
    word += text.slice(at, inner.end + 1);
    isWord = true;
    hasSub = true;
    return inner.end;
  };
  let i = start;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === closer && parens === 0) break;
    if (ch === '\\') {
      if (text[i + 1] !== '\n') { word += text[i + 1] ?? ''; isWord = true; }
      i++;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      word += text.slice(i + 1, stop);
      isWord = true;
      i = stop;
    } else if (ch === '$' && text[i + 1] === "'") {
      for (i += 2; i < text.length && text[i] !== "'"; i++) word += text[i] === '\\' ? (text[++i] ?? '') : text[i];
      isWord = true;
    } else if (ch === '"') {
      isWord = true;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') word += text[++i] ?? '';
        else if (text[i] === '`') i = substitute(i, i + 1, '`');
        else if (text[i] === '$' && text[i + 1] === '(' && text[i + 2] !== '(') i = substitute(i, i + 2, ')');
        else word += text[i];
      }
    } else if (ch === '`') {
      i = substitute(i, i + 1, '`');
    } else if (ch === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
      const inner = scan(text, i + 3, ')', true);
      cmds.push(...inner.cmds);
      word += text.slice(i, inner.end + 2);
      isWord = true;
      i = inner.end + 1;
    } else if ((ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(') {
      if (ch !== '$') endWord();
      i = substitute(i, i + 2, ')');
    } else if (isMath) {
      if (ch === '(') parens++;
      if (ch === ')') parens--;
      if (/\s/.test(ch)) endWord();
      else { word += ch; isWord = true; }
    } else if (ch === '#' && !isWord) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      endWord();
      let j = i + 2;
      const isIndented = text[j] === '-';
      if (isIndented) j++;
      while (text[j] === ' ' || text[j] === '\t') j++;
      const tag = /^(['"]?)([\w-]+)\1/.exec(text.slice(j));
      if (tag) heredocs.push({ end: tag[2], isIndented, reader: words });
      i = tag ? j + tag[0].length - 1 : i + 1;
    } else if (ch === '<' || ch === '>' || (ch === '&' && text[i + 1] === '>')) {
      // A redirection: an fd number right before it is part of it (2>&1), and so is its target.
      if (isWord && /^\d+$/.test(word)) { word = ''; isWord = false; } else endWord();
      let j = i + 1;
      while ('<>&'.includes(text[j] ?? '-') || (text[j] === '|' && text[j - 1] === '>')) j++;
      i = j - 1;
      isTarget = true;
    } else if (ch === '\n') {
      endCommand();
      // Closed heredoc bodies are data, unless a shell reads them; an unclosed one stays script.
      for (const doc of heredocs.splice(0)) {
        for (let from = i + 1; from < text.length;) {
          const nl = text.indexOf('\n', from);
          const stop = nl < 0 ? text.length : nl;
          const line = text.slice(from, stop);
          if ((doc.isIndented ? line.trim() : line) === doc.end) {
            if (SHELLS.has(invocation(doc.reader).name)) cmds.push(...scan(text.slice(i + 1, from)).cmds);
            i = stop;
            break;
          }
          from = stop + 1;
        }
      }
    } else if (ch === '(' || ch === ')') {
      parens = Math.max(0, parens + (ch === '(' ? 1 : -1));
      endCommand();
    } else if (ch === ';' || ch === '&' || ch === '|') {
      endCommand();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word += ch;
      isWord = true;
    }
  }
  endCommand();
  return { cmds, end: i };
}

// Options of a word in PREFIXES that take a value: short letters, which may be bundled (`sudo -Eu root`)
// or carry the value attached (`stdbuf -oL`), and long names given as `--user root` (`--user=root` is one word).
const TIMEOUT_OPTIONS = { short: 'ks', long: ['--kill-after', '--signal'] };
const VALUE_OPTIONS = {
  sudo: {
    short: 'aCcDgpRrTtUu', // -h takes only an attached value
    long: ['--auth-type', '--chdir', '--chroot', '--close-from', '--command-timeout', '--group', '--host', '--login-class',
      '--other-user', '--prompt', '--role', '--type', '--user'],
  },
  env: { short: 'aCLPUu', long: ['--argv0', '--chdir', '--unset'] },
  exec: { short: 'a', long: [] },
  nice: { short: 'n', long: ['--adjustment'] },
  timeout: TIMEOUT_OPTIONS,
  gtimeout: TIMEOUT_OPTIONS,
  caffeinate: { short: 'tw', long: [] },
  stdbuf: { short: 'eio', long: ['--error', '--input', '--output'] },
  xargs: { short: 'adEIJLnPRSs', long: ['--arg-file', '--delimiter', '--max-args', '--max-chars', '--max-procs'] },
};
// `env -S 'cmd args'` runs the split string, so env stays the command and innerScript reads it.
// Only no-value letters may come before the S: in `-uSSH_AUTH_SOCK` the S starts -u's value.
const ENV_SPLIT = /^(-[0iv]*S|--split-string)/;

/** How many words an option word of a PREFIXES word takes up: 2 when its value is the next word. */
function optionLength(command, option) {
  const { short = '', long = [] } = VALUE_OPTIONS[command] ?? {};
  if (option.startsWith('--')) return long.includes(option) ? 2 : 1;
  const letters = option.slice(1);
  const at = [...letters].findIndex((c) => short.includes(c));
  return at >= 0 && at === letters.length - 1 ? 2 : 1;
}

/** The command a word list runs, without its path, and its arguments: `sudo /usr/bin/pkill -f x` is pkill. */
function invocation(words) {
  let i = 0;
  while (i < words.length && (PREFIXES.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]))) {
    const at = i;
    const word = words[i++];
    if (!PREFIXES.has(word)) continue;
    while ((words[i] ?? '').startsWith('-')) {
      if (word === 'env' && ENV_SPLIT.test(words[i])) return { at, name: 'env', args: words.slice(at + 1) };
      i += optionLength(word, words[i]);
    }
    if ((word === 'timeout' || word === 'gtimeout') && /^[\d.]/.test(words[i] ?? '')) i++; // the duration
  }
  return { at: i, name: baseName(words[i] ?? ''), args: words.slice(i + 1) };
}

const baseName = (word) => word.split('/').pop();

// A word that can sit between a command and the command it runs, as in `timeout 5 pkill …`.
const leadsToCommand = (w) => WRAPPERS.has(w) || w.startsWith('-') || /^[A-Za-z_]\w*=/.test(w) || /^\d/.test(w);

/** True when words[at] is a command this word list runs, not an argument to one. */
const isCommandWord = (words, start, at) => at === start || words.slice(start, at).every(leadsToCommand);

/** The script a shell, eval or interpreter runs from its arguments (`sh -c '…'`, `python3 -c '…'`), or null. */
function innerScript(name, args) {
  if (name === 'eval') return args.join(' ');
  if (name === 'env') {
    const at = args.findIndex((a) => ENV_SPLIT.test(a));
    if (at < 0) return null;
    const attached = /^(?:-[0iv]*S|--split-string=)(.+)$/.exec(args[at]);
    // Only the split string is split; each later argument stays one word, so it is quoted back.
    const rest = args.slice(at + (attached ? 1 : 2)).map((a) => `'${a.replace(/'/g, "'\\''")}'`);
    return [attached ? attached[1] : (args[at + 1] ?? ''), ...rest].join(' ');
  }
  if (SHELLS.has(name)) {
    const at = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    return at < 0 ? null : (args[at + 1] ?? null);
  }
  if (!INTERPRETERS.has(name)) return null;
  const parts = [];
  for (let i = 0; i < args.length; i++) {
    if (/^-(?:c|e|ce|ec)$/.test(args[i]) || args[i] === '--eval') parts.push(args[i + 1] ?? '');
  }
  return parts.join('; ') || null;
}

/** A word with every shell expansion taken out ($( … ), $(( … )), backticks, ${ … }, $NAME, $1): what is known before it runs. */
function literalPart(word) {
  let out = '';
  for (let i = 0; i < word.length; i++) {
    if (word[i] === '`') {
      const end = word.indexOf('`', i + 1);
      i = end < 0 ? word.length : end;
    } else if (word[i] === '$' && (word[i + 1] === '(' || word[i + 1] === '{')) {
      const [open, close] = word[i + 1] === '(' ? '()' : '{}';
      let depth = 0;
      for (i++; i < word.length; i++) {
        if (word[i] === open) depth++;
        else if (word[i] === close && --depth === 0) break;
      }
    } else {
      const name = /^\$(?:[A-Za-z_]\w*|[0-9@*#?$!])/.exec(word.slice(i));
      if (name) i += name[0].length - 1;
      else out += word[i];
    }
  }
  return out;
}

/** Why this pkill/killall/pgrep argument list is dangerous, or null when it is fine. */
export function problemWith(args, name = 'pkill') {
  const flags = new Set();
  let i = 0;
  let afterDashDash = false;
  for (; i < args.length; i++) {
    const t = args[i];
    if (t === '--') { afterDashDash = true; i++; break; }
    if (!t.startsWith('-') || t === '-') break;
    if (i === 0 && /^-([0-9]+|[A-Z]{2,}[0-9]*)$/.test(t)) continue; // signal: -9, -TERM, -USR1
    const letters = t.slice(1);
    const at = [...letters].findIndex((c) => ARG_FLAGS.has(c));
    for (const c of at < 0 ? letters : letters.slice(0, at + 1)) flags.add(c);
    if (at === letters.length - 1) i++; // value is the next token
  }
  const patterns = args.slice(i);
  if (patterns.length === 0) return null;
  if (!afterDashDash) {
    const late = patterns.slice(1).find((t) => t.startsWith('-') && t !== '-');
    if (late) {
      return `"${late}" comes after the pattern "${patterns[0]}". macOS ${name} stops reading options at the first pattern, so "${late}" becomes another pattern that matches almost every process (this killed every Claude session and all Chrome tabs twice on 2026-10-12). Put all options before the pattern, or better, kill the exact PID.`;
    }
  }
  // A pattern is read as a plain word: anchors and quotes do not make it specific. Only its literal
  // part is known here, since the shell fills in $( … ), $NAME and the like when it runs:
  // "$(printf cat)" may well be "cat", and with -x any expansion leaves the exact name unknown.
  const plain = (p) => literalPart(p).replace(/[\^$()\\'"[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  const expands = (p) => literalPart(p) !== p;
  const broad = patterns.find((p) => SHARED_NAMES.test(plain(p)) || (flags.has('x') ? expands(p) : plain(p).length < 5));
  if (broad !== undefined) {
    const known = expands(broad) ? `, judged on its literal part "${plain(broad)}" because the shell fills in the rest when it runs,` : '';
    return `pattern "${broad}"${known} is too broad: ${name} matches it as a substring${flags.has('f') ? ' of every full command line' : ' of every process name'}, so it also hits other Claude sessions, their MCP servers and Chrome (e.g. "cat" matches "Applications"). Kill the exact PID you started, or use a long, specific pattern such as the script's full path.`;
  }
  return null;
}

/** First dangerous pkill/killall (or pgrep feeding kill) in a shell command, or null. */
export function check(command, depth = 0) {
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
      if (wordName !== 'pkill' && wordName !== 'killall' && !(wordName === 'pgrep' && feedsKill)) continue;
      const problem = problemWith(words.slice(at + 1), wordName);
      if (problem) return `Blocked ${wordName}: ${problem}`;
    }
    const inner = depth < MAX_DEPTH ? innerScript(name, args) : null;
    if (inner === null) continue;
    if (name === 'osascript') {
      const quit = /\bquit\s+app\s+["']?([^"'\n]+?)["']?\s*$/im.exec(inner);
      if (quit && SHARED_NAMES.test(quit[1])) return `Blocked osascript: quit app "${quit[1]}" quits every ${quit[1]} process`;
    }
    // Interpreter code is also scanned with quotes stripped: there a string is shell text.
    const reason = check(inner, depth + 1) ?? (INTERPRETERS.has(name) ? check(inner.replace(/['"]/g, ''), depth + 1) : null);
    if (reason) return reason;
  }
  return null;
}

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (input?.tool_name !== 'Bash') return;
  const command = input?.tool_input?.command;
  // Quotes and escapes can split the name (`p'kill'`), so the gate tests a stripped copy;
  // osascript is gated too because `quit app "…"` kills without naming pkill.
  if (typeof command !== 'string' || !/\b(pkill|pgrep|killall|osascript)\b/.test(command.replace(/['"\\]/g, ''))) return;
  const reason = check(command);
  if (!reason) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }));
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try { main(); } catch { /* fail-safe */ }
  process.exit(0);
}
