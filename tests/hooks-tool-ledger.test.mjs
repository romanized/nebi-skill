import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'nebi-tool-ledger-'));
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

const LEDGER_SCRIPT = path.join(root, 'claude-home', 'hooks', 'tool-ledger.mjs');

const ledgerDir = (home) => path.join(home, '.claude', 'nebi', 'ledgers');
const ledgerPath = (home, sessionId) => path.join(ledgerDir(home), `${sessionId}.jsonl`);

function readEntries(file) {
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

// Same bootstrap as tests/hooks.test.mjs runHook(): fake os.homedir() before the
// module imports runtime.mjs, and neutralize process.exit so the child ends 0.
function bootstrap(home) {
  const target = pathToFileURL(LEDGER_SCRIPT).href;
  return [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
}

// A string input is passed through as raw stdin (for malformed-payload tests).
function runLedger(home, input, env = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap(home)], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function assertCleanExit(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '', 'the fail-safe catch must stay silent');
  assert.equal(result.stdout, '', 'the ledger hook never prints');
}

test('a command that only started in the background leaves the previous result standing', () => {
  const home = path.join(fixtureRoot, 'background');
  const bash = { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Bash' };
  assertCleanExit(runLedger(home, { ...bash, tool_name: 'Edit', tool_response: {} }));
  // Asked for in the background, and moved there by Claude Code at the timeout.
  assertCleanExit(runLedger(home, { ...bash, tool_input: { command: 'npm test', run_in_background: true }, tool_response: { backgroundTaskId: 'b1' } }));
  assertCleanExit(runLedger(home, { ...bash, tool_input: { command: 'npm test' }, tool_response: { stdout: '', interrupted: false, backgroundTaskId: 'b2' } }));
  assert.deepEqual(readEntries(ledgerPath(home, 's')).map((entry) => entry.tool), ['Edit']);
  assertCleanExit(runLedger(home, { ...bash, tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok', interrupted: false } }));
  assert.deepEqual(readEntries(ledgerPath(home, 's')).map((entry) => [entry.tool, entry.ok]), [['Edit', true], ['Bash', true]]);
});

test('unmatched, missing or non-string tool_name writes nothing and still exits 0', () => {
  const home = path.join(fixtureRoot, 'gate');
  const unmatched = [
    { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: {} },
    { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_response: {} },
    { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'mcp__claude-in-chrome__navigate', tool_response: {} },
    { session_id: 's', hook_event_name: 'PostToolUse', tool_response: {} },
    { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 123, tool_response: {} },
    { session_id: 's', hook_event_name: 'PostToolUse', tool_name: null, tool_response: {} },
    { session_id: 's', hook_event_name: 'PostToolUse', tool_name: '', tool_response: {} },
  ];
  for (const input of unmatched) assertCleanExit(runLedger(home, input));
  assert.equal(existsSync(ledgerDir(home)), false, 'the LEDGER_TOOLS gate must not even create the ledgers dir');

  assertCleanExit(runLedger(home, { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_response: {} }));
  assert.deepEqual(readEntries(ledgerPath(home, 's')).map((e) => e.tool), ['Write']);
});

test('every matcher tool is ledgered, including apply_patch which the settings matcher omits', () => {
  const home = path.join(fixtureRoot, 'matched');
  for (const tool of ['Bash', 'Edit', 'Write', 'MultiEdit', 'apply_patch']) {
    assertCleanExit(runLedger(home, { session_id: 'm', hook_event_name: 'PostToolUse', tool_name: tool, tool_response: { note: 'x' } }));
  }
  const entries = readEntries(ledgerPath(home, 'm'));
  assert.deepEqual(entries.map((e) => e.tool), ['Bash', 'Edit', 'Write', 'MultiEdit', 'apply_patch']);
  assert.deepEqual(entries.map((e) => e.ok), [true, true, true, true, true]);
});

test('ok reflects explicit failure markers and numeric exit codes on PostToolUse', () => {
  const home = path.join(fixtureRoot, 'ok-flags');
  const cases = [
    [{ success: false }, false],
    [{ is_error: true }, false],
    [{ isError: true }, false],
    [{ interrupted: true }, false],
    [{ exit_code: 0 }, true],
    [{ exit_code: 2 }, false],
    [{ exitCode: 0 }, true],
    [{ exitCode: 1 }, false],
    [{ stdout: 'fine', stderr: '', interrupted: false }, true],
  ];
  for (const [tool_response] of cases) {
    assertCleanExit(runLedger(home, { session_id: 'f', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response }));
  }
  assert.deepEqual(readEntries(ledgerPath(home, 'f')).map((e) => e.ok), cases.map(([, ok]) => ok));
});

test('PostToolUseFailure always records ok=false even when the response looks successful', () => {
  const home = path.join(fixtureRoot, 'failure-event');
  for (const tool_response of [{ exit_code: 0 }, { success: true }, null, 'boom']) {
    assertCleanExit(runLedger(home, {
      session_id: 'x', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_response, error: 'nope',
    }));
  }
  assert.deepEqual(readEntries(ledgerPath(home, 'x')).map((e) => e.ok), [false, false, false, false]);
});

test('a non-PostToolUse event resolves ok from the response shape, else null', () => {
  const home = path.join(fixtureRoot, 'other-event');
  const cases = [
    [{ success: true }, true],
    [{ success: false }, false],
    [{ is_error: true }, false],
    [{ exit_code: 3 }, false],
    [{ exit_code: 0 }, true],
    [{}, null],
    [[1, 2], null],
    ['plain text', null],
    [null, null],
    [42, null],
  ];
  for (const [tool_response] of cases) {
    assertCleanExit(runLedger(home, { session_id: 'e', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_response }));
  }
  assert.deepEqual(readEntries(ledgerPath(home, 'e')).map((e) => e.ok), cases.map(([, ok]) => ok));
});

test('session ids are sanitized so a hostile id cannot escape the ledgers directory', () => {
  const home = path.join(fixtureRoot, 'sanitize');
  const cases = [
    ['../../evil', '.._.._evil'],
    ['..', '..'],
    ['a/b\\c d', 'a_b_c_d'],
    ['/', '_'],
    ['', 'unknown'],
    [null, 'unknown'],
    [0, 'unknown'],
    [123, '123'],
  ];
  for (const [session_id, expected] of cases) {
    assertCleanExit(runLedger(home, { session_id, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: {} }));
    const file = path.join(ledgerDir(home), `${expected}.jsonl`);
    assert.ok(existsSync(file), `expected ledger file ${file}`);
    assert.ok(path.resolve(file).startsWith(ledgerDir(home) + path.sep), `${file} stays inside the ledgers dir`);
    assert.equal(readEntries(file).at(-1).tool, 'Bash');
  }
  assertCleanExit(runLedger(home, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: {} }));
  assert.ok(existsSync(ledgerPath(home, 'unknown')), 'a missing session_id falls back to unknown');

  assert.equal(existsSync(path.join(home, '.claude', 'nebi', 'evil.jsonl')), false, 'no traversal one level up');
  assert.equal(existsSync(path.join(home, 'evil.jsonl')), false);
  assert.equal(existsSync(path.join(fixtureRoot, 'evil.jsonl')), false, 'nothing written outside the fake home');
  assert.deepEqual(readdirSync(ledgerDir(home)).sort(), [
    '.._.._evil.jsonl', '...jsonl', 'a_b_c_d.jsonl', '_.jsonl', '123.jsonl', 'unknown.jsonl',
  ].sort());
});

test('malformed or non-object stdin exits 0 and writes nothing', () => {
  const payloads = ['not json{', '', '{', 'null', '[1,2]', '"str"', '42', 'true'];
  payloads.forEach((raw, i) => {
    const home = path.join(fixtureRoot, `bad-${i}`);
    assertCleanExit(runLedger(home, raw));
    assert.equal(existsSync(ledgerDir(home)), false, `no ledger for stdin ${JSON.stringify(raw)}`);
  });
});

test('an unwritable ledger path is fail-safe: exit 0, silent, no partial state', () => {
  // <home>/.claude is a regular file -> mkdirSync(LEDGER_DIR, recursive) throws.
  const homeA = path.join(fixtureRoot, 'fs-dotclaude-file');
  mkdirSync(homeA, { recursive: true });
  writeFileSync(path.join(homeA, '.claude'), 'not a dir');
  assertCleanExit(runLedger(homeA, { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: {} }));
  assert.equal(readFileSync(path.join(homeA, '.claude'), 'utf8'), 'not a dir', 'the blocking file is untouched');

  // <home>/.claude/nebi is a regular file -> creating ledgers/ under it throws.
  const homeB = path.join(fixtureRoot, 'fs-nebi-file');
  mkdirSync(path.join(homeB, '.claude'), { recursive: true });
  writeFileSync(path.join(homeB, '.claude', 'nebi'), 'file');
  assertCleanExit(runLedger(homeB, { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_response: {} }));

  // The ledger file path itself is a directory -> appendFileSync throws EISDIR.
  const homeC = path.join(fixtureRoot, 'fs-eisdir');
  mkdirSync(ledgerPath(homeC, 's'), { recursive: true });
  assertCleanExit(runLedger(homeC, { session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_response: {} }));
  assert.deepEqual(readdirSync(ledgerPath(homeC, 's')), [], 'no partial file inside the blocking directory');
});

test('each call appends one newline-terminated {ts,tool,ok} line and never dedups', () => {
  const home = path.join(fixtureRoot, 'shape');
  const payload = { session_id: 'shape', hook_event_name: 'PostToolUse', tool_name: 'MultiEdit', tool_response: { exit_code: 0 } };
  const before = Date.now();
  assertCleanExit(runLedger(home, payload));
  assertCleanExit(runLedger(home, payload));
  const raw = readFileSync(ledgerPath(home, 'shape'), 'utf8');
  assert.ok(raw.endsWith('\n'), 'every line is newline-terminated');
  const lines = raw.trim().split('\n');
  assert.equal(lines.length, 2, 'identical payloads are both appended (append-only, no dedup)');
  for (const line of lines) {
    const entry = JSON.parse(line);
    assert.deepEqual(Object.keys(entry).sort(), ['ok', 'tool', 'ts']);
    assert.equal(entry.tool, 'MultiEdit');
    assert.equal(entry.ok, true);
    const ts = Date.parse(entry.ts);
    assert.ok(Number.isFinite(ts) && ts >= before - 1000 && ts <= Date.now() + 1000, `ts is an ISO timestamp: ${entry.ts}`);
  }
});

test('parallel hook processes append intact lines to the same session ledger', async () => {
  const home = path.join(fixtureRoot, 'concurrent');
  const count = 8;
  const payload = { session_id: 'race', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { exit_code: 0 } };
  const runs = Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', bootstrap(home)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end(JSON.stringify(payload));
  }));
  const results = await Promise.all(runs);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
  }
  const raw = readFileSync(ledgerPath(home, 'race'), 'utf8');
  assert.ok(raw.endsWith('\n'));
  const lines = raw.trim().split('\n');
  assert.equal(lines.length, count, 'every process appended exactly one line');
  for (const line of lines) {
    const entry = JSON.parse(line); // throws if two appends interleaved into one line
    assert.equal(entry.tool, 'Bash');
    assert.equal(entry.ok, true);
    assert.equal(typeof entry.ts, 'string');
  }
});

test('codex harness: apply_patch failure text is unknown and the success flag is honored', () => {
  // Deployed layout: hooks under <home>/.codex/hooks makes runtime.mjs pick
  // HARNESS=codex and LEDGER_DIR=<home>/.codex/nebi/ledgers (no homedir override).
  const home = path.join(fixtureRoot, 'codex');
  cpSync(path.join(root, 'claude-home', 'hooks'), path.join(home, '.codex', 'hooks'), { recursive: true });
  const script = path.join(home, '.codex', 'hooks', 'tool-ledger.mjs');
  const run = (input) => {
    const result = spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  };
  run({ session_id: 'c', hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_response: 'Failed. No files were updated' });
  run({ session_id: 'c', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { success: true } });
  run({ session_id: 'c', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { success: false } });
  const file = path.join(home, '.codex', 'nebi', 'ledgers', 'c.jsonl');
  assert.deepEqual(readEntries(file).map((e) => e.ok), [null, true, false]);
  assert.equal(existsSync(path.join(home, '.claude')), false, 'codex state never routes through ~/.claude');
});
