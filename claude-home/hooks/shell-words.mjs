// shell-words.mjs — the small shell scanner the guard hooks share (kill-guard, actions-guard, check-chain).
// It splits a Bash command into its simple commands the way a shell would, well enough to answer
// "which command word runs here, with which arguments, joined to its neighbours how?".
// Quoted text stays inside its word, so a commit message or a search pattern is never a command;
// comments and heredoc bodies are data; $( … ), backticks, `sh -c`/`eval` strings run and are read.
// No imports and no side effects: every guard can load it for free.

// Words before the real command that leave it the command: `sudo pkill`, `command git push`.
export const PREFIXES = new Set(['sudo', 'command', 'builtin', 'exec', 'env', 'nohup', 'time', 'nice', 'timeout', 'gtimeout',
  'caffeinate', 'stdbuf', 'xargs', 'then', 'do', 'else', '!']);
export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Commands that run the words after them as a command: `timeout 5 pkill …`, `xargs pkill …`,
// osascript's `do shell script "…"`.
export const WRAPPERS = new Set([...PREFIXES, 'strace', 'watch', 'shell', 'script']);
// Interpreters whose -c/-e code can shell out: `python3 -c '…os.system("pkill …")'`.
export const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby', 'node', 'bun', 'php', 'osascript']);
export const MAX_DEPTH = 4;

/**
 * The simple commands in a shell command, each a word list with quotes and escapes
 * removed and redirections dropped. What runs inside $( … ), backticks and <( … ) comes
 * back as commands of its own, and so does a heredoc body fed to a shell. `closer` ends a
 * substitution; `isMath` reads $(( … )), where `<<` and `>` are operators, not redirections.
 * Each word list also carries:
 *   hasSubstitution  its words held $( … ) or backticks
 *   sep              the operator before it: '' (first), ';', '\n', '&', '&&', '||', '|', '|&', ')'
 *   end              the operator that ended it (same set, '' at the end of the text)
 *   writes           the targets of its output redirections (`> file`, `>> file`, `&> file`)
 *   inner            the commands its substitutions (or its heredoc script) run
 *   nested           true for a command that came from a substitution or a heredoc script
 *   opens            how many `(` subshells open right before it
 *   closes           how many `)` close right after it
 * (`{` and `}` stay words: a group's `{` leads its first command, its `}` is a command of its own.)
 */
export function scan(text, start = 0, closer = '', isMath = false) {
  const cmds = [];
  const heredocs = []; // { end, isIndented, reader } waiting for the next newline
  let words = [];
  let word = '';
  let isWord = false;
  let target = null; // the redirection operator whose target the next word is
  let writes = [];
  let inner = [];
  let hasSub = false;
  let parens = 0;
  let sep = '';
  let opens = 0;
  let last = null; // the last command this level pushed, which a `)` after it closes

  const endWord = () => {
    if (isWord && target === null) words.push(word);
    if (isWord && target !== null) {
      if (target.includes('>')) writes.push(word);
      target = null;
    }
    word = '';
    isWord = false;
  };
  const endCommand = (op = '') => {
    endWord();
    if (words.length) {
      last = Object.assign(words, { hasSubstitution: hasSub, sep, end: op, writes, inner, opens, closes: 0 });
      cmds.push(last);
      sep = op;
      opens = 0;
    } else if (op === '\n' ? sep === ')' : op !== '(' && op !== '') {
      // No command since the last operator. A newline after `&&`, `|` or `;` only continues the
      // line, and `(` opens a group without joining anything; any other operator replaces it.
      sep = op;
    }
    if (op === '(') opens++;
    if (op === ')' && last) last.closes++;
    words = [];
    writes = [];
    inner = [];
    hasSub = false;
  };
  const nest = (found) => {
    for (const cmd of found) cmd.nested = true;
    cmds.push(...found);
    inner.push(...found);
  };
  // $( … ) or backticks from `from` (just inside) to `close`: its commands, its text kept in the word.
  const substitute = (at, from, close) => {
    const sub = scan(text, from, close);
    nest(sub.cmds);
    word += text.slice(at, sub.end + 1);
    isWord = true;
    hasSub = true;
    return sub.end;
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
      const sub = scan(text, i + 3, ')', true);
      nest(sub.cmds);
      word += text.slice(i, sub.end + 2);
      isWord = true;
      i = sub.end + 1;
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
      target = text.slice(i, j);
      i = j - 1;
    } else if (ch === '\n') {
      endCommand('\n');
      // Closed heredoc bodies are data, unless a shell reads them; an unclosed one stays script.
      for (const doc of heredocs.splice(0)) {
        for (let from = i + 1; from < text.length;) {
          const nl = text.indexOf('\n', from);
          const stop = nl < 0 ? text.length : nl;
          const line = text.slice(from, stop);
          if ((doc.isIndented ? line.trim() : line) === doc.end) {
            if (SHELLS.has(invocation(doc.reader).name)) {
              const script = scan(text.slice(i + 1, from)).cmds;
              for (const cmd of script) cmd.nested = true;
              cmds.push(...script);
              doc.reader.inner?.push(...script);
            }
            i = stop;
            break;
          }
          from = stop + 1;
        }
      }
    } else if (ch === '(' || ch === ')') {
      parens = Math.max(0, parens + (ch === '(' ? 1 : -1));
      endCommand(ch);
    } else if (ch === ';' || ch === '&' || ch === '|') {
      let op = ch;
      if (text[i + 1] === ch || (ch === '|' && text[i + 1] === '&')) op += text[++i];
      endCommand(op);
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
export function invocation(words) {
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

export const baseName = (word) => word.split('/').pop();

// A word that can sit between a command and the command it runs, as in `timeout 5 pkill …`.
const leadsToCommand = (w) => WRAPPERS.has(w) || w.startsWith('-') || /^[A-Za-z_]\w*=/.test(w) || /^\d/.test(w);

/** True when words[at] is a command this word list runs, not an argument to one. */
export const isCommandWord = (words, start, at) => at === start || words.slice(start, at).every(leadsToCommand);

/** The script a shell, eval or interpreter runs from its arguments (`sh -c '…'`, `python3 -c '…'`), or null. */
export function innerScript(name, args) {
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
export function literalPart(word) {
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

// git's own options that take a value, before the subcommand: `git -C dir push`.
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

/** A git argument list split at its subcommand: `-C x push -u origin` is { options: ['-C', 'x'], sub: 'push', rest: ['-u', 'origin'] }. */
export function gitCommand(args) {
  let at = 0;
  while (at < args.length && args[at].startsWith('-')) at += GIT_VALUE_FLAGS.has(args[at]) ? 2 : 1;
  return { options: args.slice(0, at), sub: args[at] ?? '', rest: args.slice(at + 1) };
}
