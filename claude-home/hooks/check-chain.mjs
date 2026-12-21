// check-chain.mjs — finds a check and the git step it should gate sharing one shell command
// with nothing that reads the check's result. Used by actions-guard.mjs.
// Why: on 2026-12-01 and 2026-12-04 main was fast-forwarded while CI was red, because the merge
// was chained behind ci_local with ";" (or ran in the command that only read its output), and
// on 2026-12-04 a commit claimed 591/591 after `tests | grep`, where grep's exit code hid one failure.
// It fires only when ONE command holds a test or CI runner and, later, a git merge, git push or
// gh pr merge (deny) or a git commit (a note) that runs whatever the runner said:
// joined by ";", a new line, "&" or "||", or behind a runner piped into tail/grep with no pipefail.
// A commit is denied in one shape: `tests | tail -1 && git commit`. The "&&" says the author meant to
// gate it, the pipe undoes that, and the note let false "Verified:" lines through (2026-12-17, -20, -21).
// `check && git push`, a plain `npm test | tail`, `cd x; git merge` and `git fetch; git merge` pass,
// and so does anything that reads the status itself ($?, PIPESTATUS, `|| exit`, `set -e`, `if check; then`,
// `| grep -q "0 failed"`). Printing the status (`echo "exit $?"`) reads nothing: no step depends on it.
// Only a pipe straight after the check masks it; a pipe further on (`check && git diff | tail && git push`)
// and the `;` inside a group the gated path enters (`check && { git commit; git push; }`) do not.
// When a `{ … }` or `( … )` group is in the command, an ungated git step gets a note, never a deny.
// Quoted text and heredoc bodies stay data, so a commit message that mentions tests never fires.
import { INTERPRETERS, MAX_DEPTH, SHELLS, baseName, gitCommand, innerScript, invocation, scan } from './shell-words.mjs';

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const TEST_BINARIES = new Set(['vitest', 'jest', 'pytest', 'mocha']);
const TEST_SUBCOMMAND = new Set(['cargo', 'go', 'deno', 'swift', 'dotnet']);
const READERS = new Set(['tail', 'head', 'cat', 'less', 'grep', 'rg', 'sed', 'awk']);
// Shell words that open a block, a branch or a condition; the command proper starts after them.
const OPENERS = new Set(['{', 'if', 'elif', 'while', 'until', 'then', 'else', 'do', '!']);
const CONDITIONS = new Set(['if', 'elif', 'while', 'until']);
const SCRIPT = /\.(sh|bash|zsh|[cm]?js|ts|py|luau?)$/;
// A package script that tests: `npm test`, `pnpm test:unit`, and behind `run` also ci and verify
// (`npm ci` itself is an install, not a check).
const TEST_SCRIPT = /^(test|t)$|^test[:._-]/;
const RUN_SCRIPT = /^(test|ci|verify)([:._-]|$)/;
// Options whose value is the next word, so `npm --prefix app test` is read as `npm test`.
const VALUE_OPTION = /^(--prefix|-w|--workspace|--filter|-F|-C|--dir|--cwd)$/;
const UV_VALUE_OPTION = /^(-p|--python|--with|--with-requirements|--with-editable|--project|--directory|--group|--extra|--package|--env-file)$/;
const STATUS = /\$\?|PIPESTATUS|pipestatus/;

const short = (words) => {
  const text = words.join(' ');
  return text.length > 70 ? `${text.slice(0, 67)}...` : text;
};
const body = (words) => {
  let at = 0;
  while (at < words.length && OPENERS.has(words[at])) at++;
  return words.slice(at);
};

/** { reads } when this command runs a test or CI runner (reads: false) or only reads the CI result (reads: true); null otherwise. */
function checkIn(words) {
  let { name, args } = invocation(body(words));
  const manager = name;
  const takesValue = (option = '') => {
    if (manager === 'uv') return UV_VALUE_OPTION.test(option);
    // pnpm's -w is --workspace-root and stands alone; npm's -w names a workspace.
    return PACKAGE_MANAGERS.has(manager) && VALUE_OPTION.test(option) && !(manager === 'pnpm' && option === '-w');
  };
  const plain = () => args.filter((a, at) => !a.startsWith('-') && !takesValue(args[at - 1]));
  if (name === 'uv' && plain()[0] === 'run') {
    const tool = plain()[1] ?? '';
    [name, ...args] = [baseName(tool), ...args.slice(args.lastIndexOf(tool) + 1)];
  }
  if (name === 'npx' || name === 'bunx') [name, ...args] = [baseName(plain()[0] ?? ''), ...args.slice(args.indexOf(plain()[0]) + 1)];
  if (PACKAGE_MANAGERS.has(name)) {
    const [first = '', second = ''] = plain();
    if (first === 'run' || first === 'run-script') return RUN_SCRIPT.test(second) ? { reads: false } : null;
    const script = ['exec', 'dlx', 'x'].includes(first) ? second : first;
    return TEST_SCRIPT.test(script) || TEST_BINARIES.has(baseName(script)) ? { reads: false } : null;
  }
  if (TEST_BINARIES.has(name) || /ci_local/.test(name)) return { reads: false };
  if (TEST_SUBCOMMAND.has(name)) return plain()[0] === 'test' ? { reads: false } : null;
  if (name === 'make') return plain().some((a) => /^(test|check|ci)$/.test(a)) ? { reads: false } : null;
  if (name === 'lune') return plain()[0] === 'run' && /(^|\/)(tests?|ci)(\/|\.luau?$|$)/.test(plain()[1] ?? '') ? { reads: false } : null;
  if (name === 'claude') return plain()[0] === 'plugin' && plain()[1] === 'test' ? { reads: false } : null;
  if (/^python3?$/.test(name) && args[0] === '-m') return /^(pytest|unittest)$/.test(args[1] ?? '') ? { reads: false } : null;
  if (name === 'node' && args.includes('--test')) return { reads: false };
  if (SHELLS.has(name) || INTERPRETERS.has(name)) {
    return /ci_local|(^|\/)verify\.[cm]?js$/.test(plain()[0] ?? '') ? { reads: false } : null;
  }
  // `tail -30 /tmp/ci_local.log` reads what the CI run wrote; `cat tools/ci_local.sh` reads the script.
  if (READERS.has(name)) {
    return args.some((a) => /ci_local/.test(a) && /[/.]/.test(a) && !/\s/.test(a) && !SCRIPT.test(a)) ? { reads: true } : null;
  }
  return null;
}

/** The git step this command runs: { label, isCommit }, or null. */
function stepIn(words) {
  const { name, args } = invocation(body(words));
  if (name === 'gh') {
    const rest = args.filter((a) => !a.startsWith('-'));
    return rest[0] === 'pr' && rest[1] === 'merge' ? { label: 'gh pr merge', isCommit: false } : null;
  }
  if (name !== 'git') return null;
  const { sub, rest } = gitCommand(args);
  if (sub === 'merge' && !rest.some((a) => /^--(abort|continue|quit)$/.test(a))) return { label: 'git merge', isCommit: false };
  if (sub === 'push' && !rest.some((a) => a === '--dry-run' || a === '-n')) return { label: 'git push', isCommit: false };
  if (sub === 'commit' && !rest.includes('--dry-run')) return { label: 'git commit', isCommit: true };
  return null;
}

const leading = (words, word) => {
  let n = 0;
  while (n < words.length && words[n] === word) n++;
  return n;
};

/**
 * The group depth of each command and of the separator before it, counting `{ … }` and `( … )`.
 * { depth, sepDepth, closesGroup } per command; closesGroup marks a command that is only `}`.
 */
function depths(cmds) {
  let depth = 0;
  return cmds.map((words) => {
    const sepDepth = depth;
    const shut = leading(words, '}');
    depth = Math.max(0, depth - shut) + (words.opens ?? 0) + leading(words.slice(shut), '{');
    const at = depth;
    depth = Math.max(0, depth - (words.closes ?? 0));
    return { depth: at, sepDepth, closesGroup: shut > 0 && shut === words.length };
  });
}

const isSet = (words, option) => {
  const { name, args } = invocation(words);
  const text = args.join(' ').toLowerCase().replace(/_/g, '');
  if (name === 'setopt') return text.includes(option === 'e' ? 'errexit' : option);
  if (name !== 'set') return false;
  return option === 'e' ? args.some((a) => /^-[a-z]*e[a-z]*$/.test(a)) || text.includes('errexit') : text.includes(option);
};

/** `check | grep -q " 0 failed"` gates on what the check printed, so the pipe is the gate. */
const isQuietGrep = (words) => {
  const { name, args } = invocation(body(words));
  return /^(grep|rg)$/.test(name) && args.some((a) => /^-[A-Za-z]*q[A-Za-z]*$/.test(a) || a === '--quiet');
};

/**
 * How the step at `to` is left ungated by the check at `from`, or null when the check's exit gates it.
 * Returns { why, gated }: one sentence on the cause and the same line written so the check does gate.
 * `defeated` marks a step the author did join with "&&", where only the pipe undoes the gate and nothing
 * after it looks at the output (`npm test | tee log && grep -q "fail 0" log && git commit`).
 */
function gap(cmds, from, to, { check, reads, isHidden, hasPipefail, hasErrexit, levels }) {
  const step = short(body(cmds[to]));
  if (isHidden) {
    return {
      why: `"${check}" runs inside $( … ), where its exit code is dropped or replaced by the command it is piped into.`,
      gated: `${check} && ${step}`,
    };
  }
  // The check's pipeline: what it is piped into decides the exit code unless pipefail is on.
  let last = from;
  while (last + 1 < to && /^\|/.test(cmds[last + 1].sep) && cmds[last + 1].sep !== '||') last++;
  // A reader's pipe is the test itself (`cat ci_local.log | grep -q PASS && git merge`).
  const isMasked = !reads && last > from && !hasPipefail && !isQuietGrep(cmds[last]);
  const pipeline = cmds.slice(from, last + 1).map((words) => short(body(words))).join(' | ');
  const pipedInto = short(cmds[last]);
  if (cmds[last].end === '&') {
    // A background check gates only through a `wait <pid>` whose result is then read.
    const wait = cmds.findIndex((words, at) => at > last && at < to && invocation(words).name === 'wait' && invocation(words).args.length > 0);
    if (wait < 0) {
      return {
        why: `"${check}" runs in the background ("&"), so it has not finished and its exit code is never read.`,
        gated: `${pipeline} && ${step}`,
      };
    }
    last = wait;
  }
  const between = cmds.slice(last + 1, to + 1);
  // `check || exit 1; git push` and `check || return` stop on failure: the author reads the status.
  if (between.some((words) => /^(exit|return)$/.test(invocation(body(words)).name))) return null;
  // Only a `;`, new line, `||` or `&` on the way from the check to the step breaks the gate; a pipe
  // does not, and neither does a separator inside a group the gated path enters
  // (`npm test && { git add -A; git push; }`) or the `;` that ends a group (`{ npm test; } && git push`).
  let lowest = levels[last].depth;
  const broken = between.find((words, at) => {
    const { sepDepth, closesGroup } = levels[last + 1 + at];
    lowest = Math.min(lowest, sepDepth);
    if (sepDepth > lowest || words.sep === '&&' || /^\|&?$/.test(words.sep)) return false;
    if (closesGroup && (words.sep === ';' || words.sep === '\n')) return false;
    return !(hasErrexit && (words.sep === ';' || words.sep === '\n'));
  });
  if (isMasked) {
    return {
      why: `"${check}" is piped into "${pipedInto}", and without pipefail the pipe's exit code is that last command's, not the check's.`,
      gated: `set -o pipefail; ${pipeline} && ${step}`,
      defeated: !broken && !between.some(isQuietGrep),
    };
  }
  if (!broken) return null;
  if (reads) {
    return {
      why: `it shares a command with "${check}", which only reads the CI result, so it runs before anyone has read that result.`,
      gated: 'read the result first, then run the git step in a command of its own',
    };
  }
  const joiner = { ';': '";"', '\n': 'a new line', '&': '"&"', '||': '"||"' }[broken.sep] ?? `"${broken.sep}"`;
  return {
    why: broken.sep === '||'
      ? `"||" after "${check}" runs the next step when the check fails.`
      : `it is joined to "${check}" by ${joiner}, so the check's exit code is never read.`,
    gated: `${pipeline} && ${step}`,
  };
}

/** The options in `bash -eo pipefail -c '…'`, written as the `set` line the script would start with. */
const shellOptions = (name, args) => {
  if (!SHELLS.has(name)) return '';
  const before = args.slice(0, args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) + 1);
  const errexit = before.some((a) => /^-[A-Za-z]*e[A-Za-z]*$/.test(a)) ? 'set -e; ' : '';
  return (before.includes('pipefail') ? 'set -o pipefail; ' : '') + errexit;
};

/**
 * A check whose result does not gate a later git step in the same shell command.
 * Returns { deny: text } for git merge, git push, gh pr merge and a commit whose "&&" gate a pipe undoes,
 * { advise: text } for any other ungated commit, or null.
 */
export function chainedCheck(command, depth = 0) {
  const all = scan(command).cmds;
  // Anything that reads the status itself is the author gating by hand, saving it to a file included;
  // printing it, or naming it in a commit message, is not.
  const onlyShows = (words) => /^(echo|printf|git|gh)$/.test(invocation(body(words)).name) && words.writes.length === 0;
  if (all.some((words) => !onlyShows(words) && words.some((w) => STATUS.test(w)))) return null;
  const cmds = all.filter((words) => !words.nested);
  const flags = { hasPipefail: all.some((words) => isSet(words, 'pipefail')), hasErrexit: all.some((words) => isSet(words, 'e')) };
  const levels = depths(cmds);
  // With a `{ … }` or `( … )` group in play the reading can be off, so a git step there gets a note, not a deny.
  const hasGroup = levels.some(({ depth }) => depth > 0);
  let note = null;
  for (const [from, words] of cmds.entries()) {
    // A check inside $( … ) counts for the command that holds it: `out=$(npm test | tail -3); git push`.
    // Its exit code survives only in a bare assignment, and only when nothing is piped after it.
    const innerAt = words.inner.findIndex((cmd) => checkIn(cmd));
    const own = checkIn(words);
    const check = own ?? (innerAt < 0 ? null : checkIn(words.inner[innerAt]));
    if (!check || CONDITIONS.has(words[0])) continue;
    const pipedTo = words.inner[innerAt + 1]?.sep ?? '';
    const isHidden = !own && (!words.every((w) => /^[A-Za-z_]\w*=/.test(w)) || (/^\|/.test(pipedTo) && pipedTo !== '||' && !flags.hasPipefail));
    const label = short(body(own ? words : words.inner[innerAt]));
    for (let to = from + 1; to < cmds.length; to++) {
      const step = stepIn(cmds[to]);
      if (!step) continue;
      const found = gap(cmds, from, to, { ...flags, levels, check: label, reads: check.reads, isHidden });
      if (!found) continue;
      if (!step.isCommit && hasGroup) {
        note ??= `Note: "${step.label}" may run here whatever the check says: ${found.why} `
          + `Read the check's real result before you trust the git step. If it did run ungated, gate it next time: \`${found.gated}\`.`;
        continue;
      }
      if (!step.isCommit || (found.defeated && !hasGroup)) {
        const history = step.isCommit
          ? 'This is how commits came to claim passing tests that had failed (2026-12-17, 2026-12-20, 2026-12-21).'
          : 'This is how main moved while CI was red (2026-12-01, 2026-12-04).';
        return {
          deny: `Blocked: "${step.label}" would run here whatever the check says: ${found.why} `
            + `${history} Gate it: \`${found.gated}\`. `
            + `Or run the check alone, read its result, then run the git step.`,
        };
      }
      note ??= `Note: this "git commit" ran whatever the check said: ${found.why} `
        + `Read the check's real result before you report it or write it into the commit message. `
        + `Next time gate it (\`${found.gated}\`) or run the check alone first.`;
    }
  }
  // A script handed to a shell is a command line of its own: bash -c "npm test; git push".
  for (const words of depth < MAX_DEPTH ? all : []) {
    const { name, args } = invocation(words);
    const inner = INTERPRETERS.has(name) ? null : innerScript(name, args);
    const found = inner === null ? null : chainedCheck(shellOptions(name, args) + inner, depth + 1);
    if (found?.deny) return found;
    note ??= found?.advise ?? null;
  }
  return note ? { advise: note } : null;
}
