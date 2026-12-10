import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, mayKill, parseProcessList, problemWith } from '../claude-home/hooks/kill-guard.mjs';

const HOOK = fileURLToPath(new URL('../claude-home/hooks/kill-guard.mjs', import.meta.url));

test('blocks the two commands that killed every session on 2026-10-12', () => {
  assert.match(check('pkill -f "cat" -U $(id -u) -x 2>/dev/null; true'), /"-U" comes after the pattern/);
  assert.match(check('pkill -f "recv.py" -n -o 2>/dev/null; ps aux | grep recv.py'), /"-n" comes after the pattern/);
});

test('blocks broad patterns and pgrep feeding kill', () => {
  assert.match(check('pkill -f cat'), /too broad/);
  assert.match(check('pkill node'), /too broad/);
  assert.match(check('sudo pkill -9 -f claude'), /too broad/);
  assert.match(check('pgrep -f vitest -n | xargs kill'), /comes after the pattern/);
  assert.match(check('kill $(pgrep -f chrome)'), /too broad/);
  assert.match(check('kill "$(pgrep -f node)"'), /too broad/);
});

test('allows the specific kills sessions used safely today', () => {
  for (const cmd of [
    'pkill -f "ChatGPT for Chrome chrome-extension"; sleep 10',
    'kill 19478 19437 2>/dev/null; sleep 3; pkill -f "wdb-k24-b/node_modules/vitest" ; sleep 2',
    'pkill -f -n "recv.py"',
    'pkill -x cat',
    'pkill -U $(id -u) -f "/tmp/scratchpad/recv.py"',
    'pkill -f -- "-weird-name-server"',
    'pgrep -lf vitest -n',
    'kill 16212 2>/dev/null; cat vitest.config.ts',
    'pgrep -f "vitest run" | head -3',
    'git commit -m "Block pkill -f cat -U $HOME -x calls"',
    "claude --resume abc 'never pkill with a short pattern or options after it'",
    "git commit -F - <<'EOF'\nBlock pkill calls that take out every session\nEOF\ngit push",
    // A quoted search term is data, not a command.
    'grep -rn "pkill" .',
    "rg 'pkill' mods",
    "grep -rn 'pkill' --include=*.mjs .",
  ]) assert.equal(check(cmd), null, cmd);
  assert.match(check("cat <<EOF > notes.txt\nhi\nEOF\npkill -f node"), /too broad/);
});

test('finds a pkill that quotes, escapes, paths or substitutions used to hide (F02)', () => {
  for (const cmd of [
    `echo "don't" && pkill -f cat && echo "can't"`,
    'echo "`pkill -f cat`"',
    '`pkill -f cat`',
    'echo "$(pkill -f cat)"',
    '/usr/bin/pkill -f cat',
    '\\pkill -f cat',
    'command pkill -f cat',
    'timeout 5 pkill -f cat',
    "bash -c 'pkill -f cat'",
    'eval "pkill -f cat"',
    'bash <<EOF\npkill -f cat\nEOF',
    'echo $((1 << 2))\npkill -f cat',
    'cat <<EOF\npkill -f cat',
    'cat <<< "x"; pkill -f cat',
    "cat <<'MY-EOF'\ndon't stop here\nMY-EOF\npkill -f cat",
    'timeout 5 \\pkill -f cat',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
  for (const cmd of ['kill `pgrep -f cat`', 'kill $(pgrep -f cat)', 'kill -9 "`pgrep -f cat`"']) {
    assert.match(check(cmd) ?? '', /Blocked pgrep: .*too broad/, cmd);
  }
  assert.match(check('pkill -f "my-specific-server.mjs" -n 2>&1'), /"-n" comes after the pattern/);
});

test('redirections are not patterns (F02)', () => {
  for (const cmd of [
    'pkill -f "my-specific-server.mjs" 2>&1',
    'pkill -f "my-specific-server.mjs" > /dev/null',
    'pkill -f "my-specific-server.mjs" 2>/dev/null',
    'pkill -f "my-specific-server.mjs" >/dev/null 2>&1',
    'pkill -f "my-specific-server.mjs" &>/dev/null',
    'pkill -f "my-specific-server.mjs" || true',
    'pkill -f "my-specific-server.mjs"',
    'kill $(pgrep -f "my-specific-server.mjs") 2>/dev/null',
    "echo 'pkill -f cat' > notes.txt",
    'cat <<< "pkill -f cat"',
    '# pkill -f cat\nls',
  ]) assert.equal(check(cmd), null, cmd);
});

test('hook denies through the PreToolUse JSON contract and passes other tools', () => {
  const run = (input) => spawnSync('node', [HOOK], { input: JSON.stringify(input), encoding: 'utf8' });
  const denied = run({ tool_name: 'Bash', tool_input: { command: 'pkill -f "recv.py" -n -o' } });
  assert.equal(denied.status, 0);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'ls -la' } }).stdout, '');
  assert.equal(run({ tool_name: 'Read', tool_input: { file_path: '/x' } }).stdout, '');
  assert.equal(spawnSync('node', [HOOK], { input: 'not json', encoding: 'utf8' }).status, 0);
});

test('only the command word is a call: arguments that name pkill are data (hooks-4)', () => {
  for (const cmd of [
    'grep -rn pkill .',
    'echo pkill -f cat',
    'grep -rn pkill --include=*.mjs .',
    'git log --grep=pkill',
    'man pkill',
  ]) assert.equal(check(cmd), null, cmd);
  // Words that lead to the command still do: `timeout 5 pkill …`, `env -i pkill …`.
  for (const cmd of ['timeout 5 pkill -f cat', 'env -i pkill -f cat', 'xargs pkill -f cat', "timeout 5 'pkill' -f cat"]) {
    assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
  }
});

test('shared names are blocked with -x too, and killall is inspected (hooks-5, security-6/7)', () => {
  for (const cmd of ['pkill -x node', 'pkill -x claude', 'pkill -x ghostty', 'killall node', 'killall -9 claude', 'killall "Google Chrome"']) {
    assert.match(check(cmd) ?? '', /too broad/, cmd);
  }
  assert.equal(check('pkill -x cat'), null);
  assert.equal(check('killall my-specific-server'), null);
});

test('long -f patterns that match every session are too broad (security-8)', () => {
  assert.match(check('pkill -f "Claude Code"') ?? '', /too broad/);
  assert.match(check('pkill -f "$(echo claude)"') ?? '', /too broad/);
  assert.equal(check('pkill -f "ChatGPT for Chrome chrome-extension"'), null);
});

test('quote-split names and interpreter code are scanned (security-5)', () => {
  for (const cmd of [
    "p'kill' -f node",
    'pk\\ill -f node',
    "python3 -c 'import os; os.system(\"pkill -f node\")'",
    "node -e 'require(\"child_process\").exec(\"pkill -f node\")'",
    "osascript -e 'do shell script \"pkill -f node\"'",
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
});

test('a pgrep piped into any kill is checked, and osascript quit app on a shared app is blocked (security-9/7)', () => {
  assert.match(check('pgrep -f cat | while read p; do kill $p; done') ?? '', /too broad/);
  assert.match(check('pgrep -f cat | xargs kill') ?? '', /too broad/);
  assert.equal(check('pgrep -f "vitest run" | head -3'), null);
  assert.equal(check('pgrep -lf vitest -n'), null);
  assert.match(check("osascript -e 'quit app \"Google Chrome\"'") ?? '', /Blocked osascript/);
  assert.equal(check("osascript -e 'quit app \"Safari\"'"), null);
});

test('the hook gate sees through quote-split names and catches killall (security-5/7 in main)', () => {
  const run = (command) => spawnSync('node', [HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
  const deny = (command) => {
    const r = run(command);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).hookSpecificOutput;
  };
  assert.equal(deny("p'kill' -f node").permissionDecision, 'deny');
  assert.match(deny("p'kill' -f node").permissionDecisionReason, /too broad/);
  assert.equal(deny('killall node').permissionDecision, 'deny');
  assert.equal(run('grep -rn pkill .').stdout, '');
  assert.equal(run('echo pkill -f cat').stdout, '');
});

test('problemWith judges a bare argument list: signals, value flags, --, empty patterns', () => {
  // Options with no pattern at all are fine.
  for (const args of [[], ['-9'], ['-SIGKILL'], ['-USR1'], ['-f'], ['-U'], ['-x', 'cat'],
    ['--', '-weird-name-server'], ['-TERM', '-f', 'my-specific-server.mjs'], ['-f', 'abcde']]) {
    assert.equal(problemWith(args), null, JSON.stringify(args));
  }
  // Broad patterns are named, with -f (full command line) or without (process name).
  assert.match(problemWith(['-f', 'cat']), /pattern "cat" is too broad.*full command line/);
  assert.match(problemWith(['--', 'cat']), /pattern "cat" is too broad.*process name/);
  assert.match(problemWith(['-f', '--', 'cat']), /too broad/);
  assert.match(problemWith(['-f', 'abcd']), /too broad/);
  assert.match(problemWith(['-f', '^node$']), /too broad/, 'anchors are stripped before the checks');
  assert.match(problemWith(['-f', 'NODE']), /too broad/, 'shared names are case-insensitive');
  assert.match(problemWith(['-f', '--', '-x', 'cat']), /pattern "-x" is too broad/, '-- ends options, not the breadth rules');
  assert.match(problemWith(['-f', '-9', 'cat']), /pattern "cat" is too broad/);
  assert.match(problemWith(['-f', 'my-specific-server.mjs', '-n']), /"-n" comes after the pattern/);
  // The export assumes an array, which is all check() ever passes it.
  assert.throws(() => problemWith(), TypeError);
  assert.throws(() => problemWith('pkill -f cat'), TypeError);
});

test('breadth boundaries through check: 5 chars pass, 4 fail, shared names and anchors fail', () => {
  for (const cmd of [
    'pkill -f abcde',
    'pkill -f "node server.js"',
    'pkill -x cat',
    'pkill -xf cat',
    'pkill -x -f cat',
    'pkill -TERM -f "my-specific-server.mjs"',
    'pkill -f -- "-weird-name-server"',
    'pkill -n -f "recv.py"',
    'pkill -f -n recv.py',
  ]) assert.equal(check(cmd), null, cmd);
  for (const cmd of [
    'pkill -f abcd',
    'pkill -f "^node$"',
    'pkill -f NODE',
    'pkill -f ChatGPT',
    'pkill BUN',
    'pkill python',
    'pkill -- cat',
    'pkill -f -- cat',
    'pkill -f -- -x cat',
    'pkill -',
  ]) assert.match(check(cmd) ?? '', /too broad/, cmd);
});

test('options with no pattern are allowed, and a lone -c shell has no script to scan', () => {
  for (const cmd of ['pkill', 'pkill -9', 'pkill -SIGTERM', 'bash -c', 'kill -l']) {
    assert.equal(check(cmd), null, cmd);
  }
});

test('every shell flavor and combined -c flag recurses; eval joins its arguments', () => {
  for (const cmd of [
    'sh -c "pkill -f cat"',
    'zsh -c "pkill -f cat"',
    'dash -lc "pkill -f cat"',
    'ksh -c "pkill -f cat"',
    'sudo bash -c "pkill -f cat"',
    'sudo -n bash -c "pkill -f cat"',
    'env FOO=1 bash -c "pkill -f cat"',
    'eval "eval \\"pkill -f cat\\""',
    "bash -c $'pkill -f cat'",
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
  for (const cmd of [
    'bash -c "pkill -f my-specific-server.mjs"',
    'sh -c "pkill -f my-specific-server.mjs" >/dev/null',
    'bash -c',
  ]) assert.equal(check(cmd), null, cmd);
});

test('shell/eval recursion is capped at depth 4 and fails open beyond it', () => {
  const nest = (s, n) => (n === 0 ? s : `bash -c "${nest(s, n - 1).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  for (let n = 1; n <= 4; n++) assert.match(check(nest('pkill -f cat', n)) ?? '', /Blocked pkill/, `nesting depth ${n}`);
  for (let n = 5; n <= 6; n++) assert.equal(check(nest('pkill -f cat', n)), null, `nesting depth ${n} is past MAX_DEPTH`);
  // The exported depth argument gates only shell/eval recursion, never the words themselves.
  assert.match(check('bash -c "pkill -f cat"', 3) ?? '', /Blocked pkill/);
  assert.equal(check('bash -c "pkill -f cat"', 4), null);
  assert.equal(check('bash -c "pkill -f cat"', 10), null);
  assert.match(check('pkill -f cat', 4) ?? '', /Blocked pkill/, 'a direct pkill is caught at any depth');
  assert.match(check('bash -c "pkill -f cat"', -1) ?? '', /Blocked pkill/);
});

test('a flag after a prefix word still leaves the shell as the command', () => {
  for (const cmd of [
    'env -i bash -c "pkill -f cat"',
    'env -i FOO=1 bash -c "pkill -f cat"',
    'exec -a myname sh -c "pkill -f cat"',
    'nohup -f bash -c "pkill -f cat"',
    'time -p bash -c "pkill -f cat"',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
});

test('a pattern built by command substitution is judged on what it expands to', () => {
  for (const cmd of ['pkill -f "$(printf cat)"', 'pkill -f "`printf cat`"', 'pkill -f "cat$(id -u)"']) {
    assert.match(check(cmd) ?? '', /too broad/, cmd);
  }
});

test('a value option of a prefix word does not hide a split string or the command after it', () => {
  for (const cmd of [
    'env -uSSH_AUTH_SOCK bash -c "pkill -f cat"',
    'env -uSHELL bash -c "pkill -f cat"',
    'env -uPS1 bash -c "pkill -f cat"',
    'env -uSUDO_USER bash -c "pkill -f cat"',
    'env -u FOO bash -c "pkill -f cat"',
    'env --unset FOO bash -c "pkill -f cat"',
    'sudo -u root bash -c "pkill -f cat"',
    'timeout 5 bash -c "pkill -f cat"',
    'timeout -s KILL 5 bash -c "pkill -f cat"',
    'timeout --signal=KILL 5 bash -c "pkill -f cat"',
    'timeout -k 5 10 bash -c "pkill -f cat"',
    'nice -n 5 bash -c "pkill -f cat"',
    'nice -10 bash -c "pkill -f cat"',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
});

test('env -S runs its split string, and the words after it stay single words', () => {
  for (const cmd of [
    `env -S 'bash -c "pkill -f cat"'`,
    "env -iS 'pkill -f cat'",
    "env --split-string='pkill -f cat'",
    "env -S 'bash -c' 'pkill -f cat'",
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
  assert.equal(check('env -S "node server.mjs"'), null);
});

test('bundled short flags and long options with a value still lead to the command', () => {
  for (const cmd of [
    'sudo -Eu root bash -c "pkill -f cat"',
    'env -iu FOO pkill -f cat',
    'exec -la name pkill -f cat',
    'timeout -vs KILL 5 bash -c "pkill -f cat"',
    'sudo --user root pkill -f cat',
    'sudo --user root bash -c "pkill -f cat"',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
});

test('gtimeout, caffeinate, stdbuf, xargs and builtin lead to the command they run', () => {
  for (const cmd of [
    'gtimeout 5 pkill -f cat',
    'gtimeout 5 bash -c "pkill -f cat"',
    "xargs sh -c 'pkill -f cat'",
    'caffeinate -i bash -c "pkill -f cat"',
    'builtin exec bash -c "pkill -f cat"',
    'stdbuf -oL bash -c "pkill -f cat"',
    'stdbuf -o L bash -c "pkill -f cat"',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
});

test('a pattern with expansions is judged on its literal part', () => {
  for (const cmd of [
    'pkill -f "$PATTERN"',
    'PATTERN=cat; pkill -f "$PATTERN"',
    'pkill -f "${PATTERN}"',
    'pkill -f "$((1 + 2))"',
    'pkill -x "$NAME"',
  ]) assert.match(check(cmd) ?? '', /literal part .*too broad/, cmd);
  for (const cmd of [
    'pkill -f "$HOME/Documents/GitHub/x/server.mjs"',
    'pkill -f "$(pwd)/node_modules/.bin/vite"',
  ]) assert.equal(check(cmd), null, cmd);
});

test('prefix and wrapper words still allow ordinary commands', () => {
  for (const cmd of [
    'pkill -f "/Users/nebi/.claude/nebi/reaper.mjs"',
    'pkill -U $(id -u) -f "/tmp/scratchpad/recv.py"',
    'kill 12345',
    'env FOO=1 node script.js',
    'timeout 30 npm test',
    'nice -n 5 make build',
    'sudo -n true',
    'env -S "node server.mjs"',
    'xargs -n1 echo',
    'caffeinate -i -t 300',
  ]) assert.equal(check(cmd), null, cmd);
});

test('substitutions, process substitution and subshells run; single quotes and mid-word # are data', () => {
  for (const cmd of [
    '(pkill -f cat)',
    'pkill -f cat | tee log',
    'pkill -f cat &',
    '$(echo $(pkill -f cat))',
    'cat <(pkill -f cat)',
    'true && pkill -f cat',
    'while true; do pkill -f cat; done',
    'if true; then pkill -f cat; fi',
    "'pkill' -f cat",
    'xargs pkill -f cat',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, cmd);
  for (const cmd of [
    "echo '$(pkill -f cat)'",
    'echo foo#pkill -f cat',
    'printf "%s" "pkill -f cat"',
    'echo "pkill" -f cat',
    'case x in pkill) echo pkill;; esac',
    'command -v pkill',
    'type pkill',
    'which pkill',
    'git log --grep=pkill -f cat',
    'ls | grep -c pkill',
    'echo pkill -f cat', // only the command word is a call (hooks-4)
  ]) assert.equal(check(cmd), null, cmd);
});

test('pgrep is judged only when its output feeds a kill', () => {
  for (const cmd of [
    'pgrep -f cat',
    'pgrep -lf vitest -n',
    'pgrep -f "my-specific-server.mjs" | xargs kill',
    'kill -9 $(pgrep -f "my-specific-server.mjs")',
    'kill 16212 2>/dev/null',
  ]) assert.equal(check(cmd), null, cmd);
  for (const cmd of [
    'pgrep -f cat | xargs kill',
    'kill $(pgrep cat)',
    'kill <(pgrep -f cat)',
    'xargs kill < <(pgrep -f cat)',
    'xargs -I{} kill {} < <(pgrep -f cat)',
    'echo kill $(pgrep -f cat)',
  ]) assert.match(check(cmd) ?? '', /Blocked pgrep: /, cmd);
});

test('heredoc bodies: a shell reader scans them (quoted or indented tags), a data reader keeps them data', () => {
  for (const cmd of [
    'sh <<"TAG"\npkill -f cat\nTAG',
    "sh <<'END'\npkill -f cat\nEND",
    'zsh <<EOF\npkill -f cat\nEOF',
    'bash <<-EOF\n\tpkill -f cat\n\tEOF',
    'bash <<EOF\necho hi\nEOF\npkill -f cat',
  ]) assert.match(check(cmd) ?? '', /Blocked pkill: .*too broad/, JSON.stringify(cmd));
  for (const cmd of [
    'cat <<EOF\npkill -f cat\nEOF',
    "git commit -F - <<'EOF'\npkill -f cat\nEOF",
  ]) assert.equal(check(cmd), null, JSON.stringify(cmd));
});

test('unterminated quotes, adjacent quoted parts and line continuations do not split a pattern', () => {
  assert.match(check('pkill -f "cat') ?? '', /too broad/);
  assert.match(check('pkill -f "ca"t""') ?? '', /too broad/);
  assert.match(check('pkill -f \\\ncat') ?? '', /too broad/);
});

test('hook main(): full deny payload, allow silence, and malformed stdin never blocks', () => {
  const run = (input) => spawnSync('node', [HOOK], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, NEBI_KILL_GUARD_PS: os.devNull }, // an empty process list, not this machine's
  });
  const denied = run({ tool_name: 'Bash', tool_input: { command: "sh -c 'pkill -f cat'" } });
  assert.equal(denied.status, 0);
  assert.equal(denied.stderr, '');
  const out = JSON.parse(denied.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /^Blocked pkill: /);

  for (const input of [
    { tool_name: 'Bash', tool_input: { command: 'pkill -f "my-specific-server.mjs"' } },
    { tool_name: 'Bash', tool_input: { command: 'pgrep -f cat' } }, // gate matches, check does not
    { tool_name: 'Bash', tool_input: { command: 'kill -9 1234' } }, // no pkill/pgrep word: early return
    { tool_name: 'mcp__x__Bash', tool_input: { command: 'pkill -f cat' } }, // only exact 'Bash'
    { tool_name: 'Bash' },
    { tool_name: 'Bash', tool_input: {} },
    { tool_name: 'Bash', tool_input: { command: 42 } },
    { tool_name: 'Bash', tool_input: { command: null } },
  ]) {
    const r = run(input);
    assert.equal(r.status, 0, JSON.stringify(input));
    assert.equal(r.stdout, '', JSON.stringify(input));
  }
  for (const junk of ['', 'null', '[1,2]', '{"tool_name":"Bash"', '42']) {
    const r = run(junk);
    assert.equal(r.status, 0, JSON.stringify(junk));
    assert.equal(r.stdout, '', JSON.stringify(junk));
  }
});

test('shared names hidden in wildcards, alternations or cut short are too broad (g1-2)', () => {
  for (const cmd of [
    'pkill -f "node.*"', 'pkill -f .claude', 'pkill -f chrom', 'pkill -f claud', 'pkill -if "Claude Code|node"',
    'pkill -f "vite-dev-server|node"', 'pkill -f "ab|cdefgh"', 'pkill -f "ghost"',
  ]) assert.match(check(cmd) ?? '', /too broad/, cmd);
  for (const cmd of [
    'pkill -f "kernel-a/game.*vite"', 'pkill -f "smoke-c1.mjs"', 'pkill -f "vitest run|playwright test"',
    'pkill -x code', // exact: "code" is not codex
  ]) assert.equal(check(cmd), null, cmd);
});

test('kill -1 and a kill fed by a process list filtered on a shared name are blocked (g1-2)', () => {
  for (const cmd of ['kill -9 -1', 'kill -- -1', 'kill -s KILL -1', 'sudo kill -TERM -1']) {
    assert.match(check(cmd) ?? '', /Blocked kill: "-1" as a PID signals every process you own.*Kill the exact PID/, cmd);
  }
  for (const cmd of [
    "ps aux | grep -i claude | grep -v grep | awk '{print $2}' | xargs kill -9",
    "kill $(ps -axo pid,comm | awk '/node/{print $1}')",
    "ps aux | grep '[c]laude' | awk '{print $2}' | while read p; do kill $p; done",
  ]) assert.match(check(cmd) ?? '', /Blocked kill: the process list is filtered on "(claude|node)".*Kill the exact PID/, cmd);
  for (const cmd of [
    'kill -1 1234', // HUP for one PID
    'kill -l',
    'ps aux | grep node; kill 1234', // looks at the list, then kills one literal PID
    "ps aux | grep 'wdb-k24/node_modules/vitest' | grep -v grep | awk '{print $2}' | xargs kill",
    'ps aux | grep -i claude',
    'echo kill -9 -1',
  ]) assert.equal(check(cmd), null, cmd);
});

test('killall matches whole names: a short exact name passes, a shared one or a -m pattern does not (g1-6)', () => {
  for (const cmd of ['killall Dock', 'killall Finder', 'killall -HUP mDNSResponder', 'killall -9 Dock', 'killall -u nobody -c my-specific-server']) {
    assert.equal(check(cmd), null, cmd);
  }
  assert.match(check('killall node') ?? '', /name "node" is too broad: killall kills every process named "node"/);
  assert.match(check('killall -m Doc') ?? '', /pattern "Doc" is too broad/);
  assert.match(check('killall -c node') ?? '', /name "node" is too broad/, 'the -c value is a name to match too');
  assert.match(check('killall "$APP"') ?? '', /too broad/);
});

test('interpreter code that only prints a string passes; a variable-only pattern says what to do (g1-7)', () => {
  assert.equal(check(`python3 -c 'print("pkill -f node is blocked")'`), null);
  assert.equal(check(`node -e 'console.log("pkill -f node")'`), null);
  assert.match(check('pkill -f "$SERVER_SCRIPT"') ?? '', /no literal part to judge.*Kill the PID \(kill "\$PID"\), or put the literal script path in the pattern/);
});

// 2026-12-06: `pkill -f "smoke-c1.mjs"` killed three sibling lanes whose briefs named that file.
const PROCESSES = parseProcessList([
  '    1     0 /sbin/launchd',
  '  100     1 claude --resume abc',
  '  400   100 /bin/zsh -c node smoke-c1.mjs',
  '  500   400 node /x/hooks/kill-guard.mjs',
  '  201     1 claude -p Lane hub-b: run smoke-c1.mjs after each step',
  'and report the result',
  '  202     1 claude -p Lane kernel-b: do not touch smoke-c1.mjs',
  '  203     1 /usr/local/bin/claude -p hold lane, see smoke-c1.mjs',
  '  300     1 node smoke-c1.mjs',
].join('\n'));
const lookup = () => ({ pid: 500, list: PROCESSES });

test('a -f pattern that also matches other Claude sessions is blocked, with the count (g8-4)', () => {
  assert.equal(PROCESSES.length, 8, 'a prompt\'s second line stays with its process');
  const reason = check('pkill -f "smoke-c1.mjs" ; pkill -f "kernel-a/game.*vite"', 0, lookup);
  assert.match(reason, /Blocked pkill: pattern "smoke-c1\.mjs" also matches 3 other Claude sessions \(PID 201, 202, 203\)/);
  assert.match(reason, /Kill by PID instead: `kill <pid>`/);
  assert.match(check('pgrep -f smoke-c1.mjs | xargs kill', 0, lookup), /Blocked pgrep: .*3 other Claude sessions/);
  assert.match(check('bash -c "pkill -f smoke-c1.mjs"', 0, lookup), /3 other Claude sessions/);
  assert.match(check('pkill -f "report the result"', 0, lookup), /also matches 1 other Claude session \(PID 201\)/);
  for (const cmd of [
    'pkill -f "kernel-a/game.*vite"',
    'pkill -f "claude --resume abc"', // only the caller's own session, an ancestor pkill leaves alone
    'pkill -P 400 -f smoke-c1.mjs', // already narrowed to one parent's children
    'pgrep -f smoke-c1.mjs', // looking is not killing
    'pkill -f "$DIR/smoke-c1.mjs"', // not known until the shell runs it
    'pkill -f "smoke-c1.mjs["', // a pattern JavaScript cannot read
    'pkill smoke-c1.mjs', // without -f only process names match
  ]) assert.equal(check(cmd, 0, lookup), null, cmd);
});

test('the process lookup fails open: an error, an empty list or no lookup never blocks (g8-4)', () => {
  assert.equal(check('pkill -f smoke-c1.mjs', 0, () => { throw new Error('ps failed'); }), null);
  assert.equal(check('pkill -f smoke-c1.mjs', 0, () => ({ pid: 500, list: [] })), null);
  assert.equal(check('pkill -f smoke-c1.mjs', 0, () => null), null);
  assert.equal(check('pkill -f smoke-c1.mjs'), null);
});

test('as a hook process: the process list is read, and an unreadable one never blocks (g8-4)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-kill-guard-'));
  try {
    const list = path.join(dir, 'ps.txt');
    fs.writeFileSync(list, '  201     1 claude -p Lane hub-b: run smoke-c1.mjs after each step\n  300     1 node smoke-c1.mjs\n');
    const run = (command, file) => spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...process.env, NEBI_KILL_GUARD_PS: file },
    });
    const denied = run('pkill -f "smoke-c1.mjs"', list);
    assert.equal(denied.status, 0, denied.stderr);
    assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /also matches 1 other Claude session \(PID 201\)/);
    const open = run('pkill -f "smoke-c1.mjs"', path.join(dir, 'missing.txt'));
    assert.equal(open.status, 0);
    assert.equal(open.stdout, '');
    assert.equal(run('pkill -f "node smoke-c1.mjs"', list).stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the gate lets every kill form through and skips the rest', () => {
  for (const cmd of ['pkill x', 'kill -9 -1', 'k"il"l -9 -1', 'ps aux | grep claude | xargs kill', "kill $(ps -axo pid,comm | awk '/node/{print $1}')"]) {
    assert.equal(mayKill(cmd), true, cmd);
  }
  for (const cmd of ['kill 1234', 'ls -la', 'cat SKILL.md', 'ps aux', 'node skill-usage.mjs -1']) assert.equal(mayKill(cmd), false, cmd);
});

test('a kill only counts as fed by a process list that reaches it (guard item 2)', () => {
  for (const cmd of [
    'lsof -ti:3000 | xargs kill -9; ps aux | grep node',
    'kill "$PID"; ps aux | grep node | grep -v grep',
    'ps aux | grep node && kill "$PID"',
  ]) assert.equal(check(cmd), null, cmd);
  for (const cmd of [
    "kill -9 `ps aux | grep node | awk '{print $2}'`",
    "while read p; do kill $p; done < <(ps aux | grep node | awk '{print $2}')",
    '(ps aux | grep node) | xargs kill',
  ]) assert.match(check(cmd) ?? '', /Blocked kill: the process list is filtered on "node"/, cmd);
});

test('kill -1 is gated however it ends (guard item 3)', () => {
  for (const cmd of ['kill -9 -1;', '(kill -9 -1)', 'kill -9 -1&', 'kill -9 -1||true']) {
    assert.equal(mayKill(cmd), true, cmd);
    assert.match(check(cmd) ?? '', /Blocked kill: "-1" as a PID/, cmd);
  }
  for (const cmd of ['kill 1234 -1.5', 'kill -1x', 'node skill-usage.mjs -1']) assert.equal(mayKill(cmd), false, cmd);
});

test('a pkill or killall by owner with no pattern is a mass kill (guard item 8)', () => {
  for (const cmd of ['pkill -U 501', 'pkill -u "$USER"', 'killall -u nebi', 'pkill -9 -U501', 'pgrep -U 501 | xargs kill']) {
    assert.match(check(cmd) ?? '', /with no pattern kills every process that user owns.*every Claude session.*Kill the exact PID/, cmd);
  }
  for (const cmd of ['pkill -U 501 -P 1234', 'pkill -U', 'pgrep -U 501', 'pkill -U 501 -f my-specific-server.mjs', 'killall -u nobody -c my-specific-server']) {
    assert.equal(check(cmd), null, cmd);
  }
});

test('pkill -s and pgrep -d take a value, so the pattern after it is judged as a pattern (guard item 10)', () => {
  for (const cmd of ['pkill -s 123 -f x', "pgrep -d ' ' -f x | xargs kill"]) {
    const reason = check(cmd) ?? '';
    assert.doesNotMatch(reason, /comes after the pattern/, cmd);
    assert.match(reason, /pattern "x" is too broad/, cmd);
  }
  for (const cmd of ['pkill -s 123 -f my-server.mjs', "pgrep -d ' ' -f my-server.mjs | xargs kill"]) assert.equal(check(cmd), null, cmd);
});

test('a filtered ps list kept in a variable still counts as feeding the kill', () => {
  const deny = [
    `pids=$(ps aux | grep node | awk '{print $2}'); kill $pids`,
    "PIDS=$(ps aux | grep -i claude | awk '{print $2}')\nkill -9 $PIDS",
    "export P=`ps aux | grep chrome | awk '{print $2}'`; echo \"$P\" | xargs kill -9",
    `pids=$(ps aux | grep node | awk '{print $2}'); for p in $pids; do kill "$p"; done`,
    `pids=$(ps aux | grep node | awk '{print $2}'); [ -n "$pids" ] && kill \${pids}`,
    `bash -c 'pids=$(ps aux | grep node | awk "{print \\$2}"); kill $pids'`,
  ];
  for (const cmd of deny) assert.match(check(cmd) ?? '', /filtered on "/, cmd);
  const pass = [
    `pids=$(ps aux | grep "node server.js" | awk '{print $2}'); kill $pids`,
    'n=$(ps aux | grep -c node); kill $SERVER_PID',
    'pids=$(lsof -ti:3000); kill $pids',
  ];
  for (const cmd of pass) assert.equal(check(cmd), null, cmd);
});
