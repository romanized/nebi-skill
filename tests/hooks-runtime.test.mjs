import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRuntime = path.join(root, 'claude-home', 'hooks', 'runtime.mjs');
// The ESM loader realpaths imported module URLs, so fixtures must live under
// the real path of the temp dir for child-process imports to match.
const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nebi-hooks-runtime-')));
test.after(() => rmSync(temp, { recursive: true, force: true }));

// runtime.mjs is import-safe (no filesystem side effects), so the pure
// function and the source-location constants are imported directly.
const runtime = await import(pathToFileURL(sourceRuntime).href);
const { safeSessionId, HARNESS, HARNESS_HOME, NEBI_DIR, LEDGER_DIR } = runtime;

// Import runtime.mjs from an arbitrary deployed location in a fresh child
// process, with a fake homedir and a controlled environment. Env is read at
// module evaluation, so every assertion needs its own spawn.
function importRuntimeAt(filePath, { home = temp, env = {}, mutateEnvAfterImport = null } = {}) {
  const target = pathToFileURL(filePath).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `const m = await import(${JSON.stringify(target)});`,
    mutateEnvAfterImport ? `process.env.TE_SIDECALL = ${JSON.stringify(mutateEnvAfterImport.TE_SIDECALL)}; process.env.NEBI_EVAL = ${JSON.stringify(mutateEnvAfterImport.NEBI_EVAL)};` : '',
    'process.stdout.write(JSON.stringify({ HARNESS: m.HARNESS, HARNESS_HOME: m.HARNESS_HOME, NEBI_DIR: m.NEBI_DIR, LEDGER_DIR: m.LEDGER_DIR, PLUGIN_SIDECALL: m.PLUGIN_SIDECALL, EVAL_RUN: m.EVAL_RUN }));',
  ].join('\n');
  const childEnv = { ...process.env };
  delete childEnv.TE_SIDECALL;
  delete childEnv.NEBI_EVAL;
  Object.assign(childEnv, env);
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    encoding: 'utf8',
    env: childEnv,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// Deploy a copy of runtime.mjs into <dir>/hooks/runtime.mjs, as deploy.mjs does.
function deployFixture(name, dir) {
  const hooksDir = path.join(temp, name, dir, 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  cpSync(sourceRuntime, path.join(hooksDir, 'runtime.mjs'));
  return path.join(hooksDir, 'runtime.mjs');
}

function assertDirNesting(outer, inner) {
  const relative = path.relative(outer, inner);
  assert.ok(relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative),
    `${inner} must be strictly inside ${outer}, got relative=${JSON.stringify(relative)}`);
}

test('safeSessionId maps every falsy value to "unknown"', () => {
  for (const value of [undefined, null, '', 0, false, NaN]) {
    assert.equal(safeSessionId(value), 'unknown', `safeSessionId(${String(value)})`);
  }
});

test('safeSessionId stringifies truthy non-string input before sanitizing', () => {
  assert.equal(safeSessionId(123), '123');
  assert.equal(safeSessionId(true), 'true');
  assert.equal(safeSessionId('0'), '0', 'the string "0" is truthy and survives');
  assert.equal(safeSessionId(['a', 'b']), 'a_b', 'Array#toString joins with commas, comma is replaced');
  assert.equal(safeSessionId({}), '_object_Object_');
});

test('safeSessionId can never steer a ledger filename out of LEDGER_DIR', () => {
  const hostile = [
    '../etc/passwd', '..', '.', '../../..', 'a/b\\c', '/etc/passwd', 'C:\\Windows\\system32',
    '..\\..\\win', '....//....//x', 'a/../../b', '\0/../../etc',
  ];
  for (const id of hostile) {
    const sanitized = safeSessionId(id);
    assert.doesNotMatch(sanitized, /[/\\]/, `no path separator survives: ${JSON.stringify(id)} -> ${JSON.stringify(sanitized)}`);
    // Consumers build `${safeSessionId(sessionId)}.jsonl`; even though '.' is
    // allowed, the appended extension keeps the name a plain file in LEDGER_DIR.
    const file = path.join(LEDGER_DIR, `${sanitized}.jsonl`);
    assert.equal(path.dirname(file), LEDGER_DIR, `stays in LEDGER_DIR for ${JSON.stringify(id)}`);
    assert.notEqual(path.basename(file), '..');
    assert.notEqual(path.basename(file), '.');
  }
  assert.equal(safeSessionId('../etc/passwd'), '.._etc_passwd');
  assert.equal(safeSessionId('a/b\\c'), 'a_b_c');
});

test('safeSessionId replaces control characters and whitespace with underscores', () => {
  assert.equal(safeSessionId('\x00\x07\n\r\t '), '______');
  assert.equal(safeSessionId('a b\tc'), 'a_b_c');
  assert.equal(safeSessionId('\x1b[31mred\x1b[0m'), '__31mred__0m', 'ESC and the brackets are all replaced');
});

test('safeSessionId folds non-ASCII text to one underscore per UTF-16 code unit', () => {
  assert.equal(safeSessionId('café'), 'caf_');
  assert.equal(safeSessionId('日本語'), '___');
  assert.equal(safeSessionId('😀'), '__', 'a surrogate pair is two code units without the u flag');
});

test('safeSessionId leaves already-safe ids untouched and is idempotent', () => {
  const safe = 'abc_DEF-123.456';
  assert.equal(safeSessionId(safe), safe);
  const nasty = ['../a b😀\x00', '///', '100% sure!', 'ünïcode-id'];
  for (const id of nasty) {
    assert.equal(safeSessionId(safeSessionId(id)), safeSessionId(id), `idempotent for ${JSON.stringify(id)}`);
  }
});

test('safeSessionId never truncates or throws on very long input', () => {
  const long = `${'x'.repeat(50_000)}/${'y'.repeat(50_000)}`;
  const sanitized = safeSessionId(long);
  assert.equal(sanitized.length, long.length, 'the replacement is one underscore per disallowed code unit, no truncation');
  assert.match(sanitized, /^[A-Za-z0-9._-]+$/);
});

test('from the source tree the runtime derives the claude home from homedir()', () => {
  // claude-home/hooks/runtime.mjs sits in a directory named "claude-home", so
  // direct source execution routes state to <homedir>/.claude.
  assert.equal(HARNESS, 'claude');
  assert.equal(HARNESS_HOME, path.join(os.homedir(), '.claude'));
  assert.equal(NEBI_DIR, path.join(HARNESS_HOME, 'nebi'));
  assert.equal(LEDGER_DIR, path.join(NEBI_DIR, 'ledgers'));
  assertDirNesting(HARNESS_HOME, NEBI_DIR);
  assertDirNesting(NEBI_DIR, LEDGER_DIR);
});

test('deployed under ~/.claude/hooks the runtime uses the installed home itself', () => {
  const home = path.join(temp, 'deployed-claude');
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  const file = deployFixture('deployed-claude', '.claude');
  const m = importRuntimeAt(file, { home });
  assert.equal(m.HARNESS, 'claude');
  assert.equal(m.HARNESS_HOME, path.join(home, '.claude'), 'basename is ".claude", not "claude-home": no homedir fallback');
  assert.equal(m.NEBI_DIR, path.join(home, '.claude', 'nebi'));
  assert.equal(m.LEDGER_DIR, path.join(home, '.claude', 'nebi', 'ledgers'));
  assertDirNesting(m.HARNESS_HOME, m.NEBI_DIR);
  assertDirNesting(m.NEBI_DIR, m.LEDGER_DIR);
  assert.equal(m.PLUGIN_SIDECALL, false);
  assert.equal(m.EVAL_RUN, false);
});

test('deployed under ~/.codex/hooks the runtime switches to codex and never routes through .claude', () => {
  const home = path.join(temp, 'deployed-codex');
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  const file = deployFixture('deployed-codex', '.codex');
  const m = importRuntimeAt(file, { home });
  assert.equal(m.HARNESS, 'codex', 'a ".codex" parent directory selects the codex harness');
  assert.equal(m.HARNESS_HOME, path.join(home, '.codex'));
  assert.equal(m.NEBI_DIR, path.join(home, '.codex', 'nebi'));
  assert.equal(m.LEDGER_DIR, path.join(home, '.codex', 'nebi', 'ledgers'));
  assertDirNesting(m.HARNESS_HOME, m.NEBI_DIR);
  assertDirNesting(m.NEBI_DIR, m.LEDGER_DIR);
  assert.ok(path.relative(path.join(home, '.claude'), m.HARNESS_HOME).startsWith('..'),
    'codex state must not live under the claude home');
});

test('any directory named claude-home falls back to <homedir>/.claude (direct source execution)', () => {
  const home = path.join(temp, 'src-home');
  mkdirSync(home, { recursive: true });
  const file = deployFixture('src-checkout', path.join('checkout', 'claude-home'));
  const installedHome = path.join(temp, 'src-checkout', 'checkout', 'claude-home');
  const m = importRuntimeAt(file, { home });
  assert.equal(m.HARNESS, 'claude');
  assert.equal(m.HARNESS_HOME, path.join(home, '.claude'));
  assert.notEqual(m.HARNESS_HOME, installedHome, 'the homedir fallback wins over the checkout location');
  assert.equal(m.LEDGER_DIR, path.join(home, '.claude', 'nebi', 'ledgers'));
});

test('PLUGIN_SIDECALL and EVAL_RUN are true only for the exact value "1"', () => {
  const file = sourceRuntime;
  for (const [te, eval_, expectedSide, expectedEval] of [
    [{ TE_SIDECALL: '1' }, {}, true, false],
    [{}, { NEBI_EVAL: '1' }, false, true],
    [{ TE_SIDECALL: '1' }, { NEBI_EVAL: '1' }, true, true],
    [{ TE_SIDECALL: '0' }, {}, false, false],
    [{ TE_SIDECALL: '' }, {}, false, false],
    [{ TE_SIDECALL: 'yes' }, { NEBI_EVAL: '0' }, false, false],
    [{}, {}, false, false, ],
  ]) {
    const env = { ...te, ...eval_ };
    const m = importRuntimeAt(file, { env });
    assert.equal(m.PLUGIN_SIDECALL, expectedSide, `TE_SIDECALL=${JSON.stringify(env.TE_SIDECALL)}`);
    assert.equal(m.EVAL_RUN, expectedEval, `NEBI_EVAL=${JSON.stringify(env.NEBI_EVAL)}`);
  }
});

test('PLUGIN_SIDECALL and EVAL_RUN are import-time snapshots, not live getters', () => {
  // Import with both flags unset, then set them: the exported constants must
  // keep the values from module evaluation.
  const m = importRuntimeAt(sourceRuntime, {
    mutateEnvAfterImport: { TE_SIDECALL: '1', NEBI_EVAL: '1' },
  });
  assert.equal(m.PLUGIN_SIDECALL, false, 'changing process.env after import must not flip PLUGIN_SIDECALL');
  assert.equal(m.EVAL_RUN, false, 'changing process.env after import must not flip EVAL_RUN');
});
