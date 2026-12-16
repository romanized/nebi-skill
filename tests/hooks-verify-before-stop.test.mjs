import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'nebi-vbs-test-'));

const HOOK = 'claude-home/hooks/verify-before-stop.mjs';
// Keep every child away from real account state and the real feedback inbox.
const BASE_ENV = { CLAUDE_CONFIG_DIR: '', NEBI_FEEDBACK_CAPTURE: 'off', CLAUDE_CODE_ENTRYPOINT: 'cli' };

function runHookRaw(home, input, env = {}) {
  const target = pathToFileURL(path.join(root, HOOK)).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, ...BASE_ENV, ...env },
  });
}

function runHook(home, input, env = {}) {
  const result = runHookRaw(home, input, env);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function ledgerPath(home, sessionId) {
  return path.join(home, '.claude', 'nebi', 'ledgers', `${sessionId}.jsonl`);
}

function appendLedger(home, sessionId, entries) {
  const file = ledgerPath(home, sessionId);
  mkdirSync(path.dirname(file), { recursive: true });
  const lines = entries.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)));
  writeFileSync(file, `${lines.join('\n')}\n`);
}

function beaconPath(home, sessionId) {
  return path.join(home, '.claude', 'nebi', 'beacons', `${sessionId}.json`);
}

const EARLY = /ends without ✅ Done or ❓ Need you/;
const PROOF = /command-order heuristic/;
const BARE = /leans on context the user may not have seen/;
const RUNNING = /background task(s)? still running/;
const CONSENT = /^Soft check \(§3b\): you inferred consent \(".*taking this as your yes.*"\)\. Quote the words where the user said yes, or ask\.$/;

// The reply from 2026-12-06 that answered an objection with a sign-up.
const LIZENZERO = "Agreed, we won't split: Lizenzero for both. I'm taking this as your yes and starting the Lizenzero sign-up now.";
const CAPTURE = { NEBI_FEEDBACK_CAPTURE: '' };

function writeTranscript(home, name, entries) {
  mkdirSync(home, { recursive: true });
  const file = path.join(home, `${name}.jsonl`);
  writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  return file;
}
const prompt = (text) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: text } });
const said = (text, ...blocks) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }, ...blocks] } });
const openPage = { type: 'tool_use', id: 'p1', name: 'mcp__chrome-devtools__new_page', input: {} };
const pageOpened = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'ok' }] } };
const stopRan = { type: 'system', subtype: 'stop_hook_summary' };

function consentLines(home) {
  const file = path.join(home, '.agents', 'nebi', 'feedback', 'inbox.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.kind === 'consent');
}

test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

test('a headless run is not nudged for a missing status line, and an early ⏳ is told to finish in full', () => {
  const home = path.join(fixtureRoot, 'headless');
  const stop = (message) => runHook(home, { session_id: 'h1', last_assistant_message: message, background_tasks: [] }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  assert.equal(stop('{"ok":true}'), '', 'a status-line-only follow-up would replace the answer the caller parses');
  const early = stop('Migrated two endpoints.\n\n⏳ Working — tests next');
  assert.match(early, /nothing is running or scheduled/);
  assert.match(early, /caller receives only your last message/);
  assert.doesNotMatch(early, /only the missing status line/);
});

test('the Lizenzero reply gets one consent nudge and one consent inbox line; a plain reply gets neither', () => {
  const home = path.join(fixtureRoot, 'consent-final');
  const result = runHookRaw(home, { session_id: 'liz', cwd: '/work/shop', last_assistant_message: LIZENZERO }, CAPTURE);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1, 'one nudge');
  const output = JSON.parse(lines[0]);
  assert.equal(output.decision, undefined, 'never a block');
  assert.match(output.hookSpecificOutput.additionalContext, CONSENT);
  assert.equal(runHook(home, { session_id: 'liz', cwd: '/work/shop', last_assistant_message: LIZENZERO, stop_hook_active: true }, CAPTURE), '',
    'the stop after the nudge neither nudges nor logs again');
  assert.deepEqual(consentLines(home).map((entry) => [entry.session, entry.text]),
    [['liz', "I'm taking this as your yes and starting the Lizenzero sign-up now."]], 'the hit is logged once');

  const plain = 'Lizenzero costs €299 per country, so about €600 a year for both.\n\n✅ Done — compared both';
  assert.equal(runHook(home, { session_id: 'liz', cwd: '/work/shop', last_assistant_message: plain }, CAPTURE), '', 'a plain reply is not nudged');
  assert.equal(consentLines(home).length, 1, 'and logs nothing');
  assert.match(JSON.parse(runHook(home, { session_id: 'liz2', last_assistant_message: LIZENZERO, transcript_path: path.join(home, 'missing.jsonl') }))
    .hookSpecificOutput.additionalContext, CONSENT, 'an unreadable transcript falls back to the last message');
});

test('a consent inference earlier in the turn is caught when the final reply is plain, and never at a later stop', () => {
  const home = path.join(fixtureRoot, 'consent-turn');
  const objection = 'that doesnt make sense tho, why would we take the risk of splitting';
  const final = 'The Lizenzero sign-up page is open in the agent browser.\n\n✅ Done — page open';
  const stop = (name, entries) => runHook(home, { session_id: name, transcript_path: writeTranscript(home, name, entries), last_assistant_message: final });

  const output = stop('turn', [prompt(objection), said(LIZENZERO, openPage), pageOpened, said(final)]);
  assert.match(JSON.parse(output).hookSpecificOutput.additionalContext, CONSENT, 'the sentence before the tool call counts');
  assert.equal(stop('after-stop', [prompt(objection), said(LIZENZERO), stopRan, said(final)]), '',
    'text before the last Stop hook run was already checked at that stop');
  assert.equal(stop('next-turn', [prompt(objection), said(LIZENZERO), prompt('compare the prices first'), said(final)]), '',
    "an earlier turn's text is not checked again");
});

test('a headless run is never nudged or logged for consent, and its early-⏳ check still runs', () => {
  const home = path.join(fixtureRoot, 'consent-headless');
  const transcript = writeTranscript(home, 'h', [prompt('compare the two'), said(LIZENZERO)]);
  const input = { session_id: 'hc', transcript_path: transcript, last_assistant_message: LIZENZERO };
  assert.match(runHook(path.join(fixtureRoot, 'consent-interactive'), input), /inferred consent/, 'the same stop nudges interactively');
  assert.equal(runHook(home, input, { ...CAPTURE, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), '');
  assert.deepEqual(consentLines(home), []);
  const early = runHook(home, { ...input, last_assistant_message: `${LIZENZERO}\n\n⏳ Working`, background_tasks: [] }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' });
  assert.match(early, /nothing is running or scheduled/);
  assert.doesNotMatch(early, /inferred consent/);
});

test('malformed stdin never blocks the stop: exit 0 and no output', () => {
  const home = path.join(fixtureRoot, 'malformed');
  for (const input of ['not json{{', '', 'null', '123', '[1,2]', '"just a string"']) {
    const result = runHookRaw(home, input);
    assert.equal(result.status, 0, `input ${JSON.stringify(input)}: ${result.stderr}`);
    assert.equal(result.stdout, '', `input ${JSON.stringify(input)} must stay silent`);
  }
});

test('the reply is read from lastAssistantMessage or an object text field', () => {
  const home = path.join(fixtureRoot, 'alt-message');
  appendLedger(home, 'altmsg', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  const stop = (input) => runHook(home, { session_id: 'altmsg', ...input });

  assert.match(stop({ lastAssistantMessage: 'Done' }), PROOF, 'camelCase fallback field');
  assert.match(stop({ last_assistant_message: { text: 'Everything verified' } }), PROOF, 'object payload takes .text');
  assert.equal(stop({ last_assistant_message: 42 }), '', 'a non-string reply without text is empty, hence silent');
});

test('stop_hook_active suppresses every nudge kind, not just the early-stop one', () => {
  const home = path.join(fixtureRoot, 'loop-guard');
  appendLedger(home, 'loop', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  const running = [{ id: 't1', type: 'shell', status: 'running', description: 'build' }];
  const stop = (message, extra = {}) => runHook(home, {
    session_id: 'loop', last_assistant_message: message, stop_hook_active: true, ...extra,
  });

  assert.equal(stop('✅ Done — shipped'), '', 'loop guard beats the §6 proof nudge');
  assert.equal(stop('⏳ Working — updating tests next', { background_tasks: [] }), '', 'loop guard beats the §3 early stop');
  assert.equal(stop('✅ Done — build started', { background_tasks: running }), '', 'loop guard beats the background-task nudge');
  assert.equal(stop('❓ Need you — say go to deploy the Karpet24 app'), '', 'loop guard beats the bare-ask nudge');
});

test('background_tasks as an object map (2.1.145+ shape) counts running work and skips watchers', () => {
  const home = path.join(fixtureRoot, 'object-tasks');
  const stop = (message, background_tasks) => runHook(home, {
    session_id: 'obj', last_assistant_message: message, background_tasks,
  });

  const map = {
    t1: { id: 't1', type: 'shell', status: 'running', description: 'build' },
    t2: { id: 't2', type: 'shell', status: 'running', description: 'tests' },
    m1: { id: 'm1', type: 'monitor', status: 'running', description: 'live updates for artifact https://claude.ai/code/artifact/abc' },
  };
  assert.match(stop('✅ Done — all green', map), /2 background tasks still running — wait for them and use their results/,
    'object map values count, watchers are filtered, plural wording');
  const watchersOnly = { m1: map.m1, m2: { id: 'm2', type: 'monitor', status: 'running', description: 'presence on artifact https://x' } };
  assert.match(stop('⏳ Working — wiring next', watchersOnly), EARLY, 'watcher-only object map shrinks to zero tasks');
  assert.equal(stop('✅ Done', watchersOnly), '', 'watcher-only map with a done-claim and no ledger stays silent');

  assert.match(stop('✅ Done', ['junk', null, { status: 'RUNNING', description: 'build' }]),
    /1 background task still running — wait for it and use its result/, 'junk entries are ignored, status is case-insensitive');
  assert.equal(stop('⏳ Working — next', 'oops'), '', 'a non-array non-object field is unknown task state, stays silent');
});

test('a done-claim without any ledger file stays silent', () => {
  const home = path.join(fixtureRoot, 'no-ledger');
  assert.equal(runHook(home, {
    session_id: 'ghost', last_assistant_message: '✅ Done — shipped and verified', background_tasks: [],
  }), '', 'empty task list + done status reaches the ledger check, finds no file, stays silent');
  assert.equal(runHook(home, { session_id: 'ghost2', last_assistant_message: '✅ Done' }), '',
    'unknown task state also stays silent without a ledger');
});

test('read-only sessions stay silent even when the reply claims done', () => {
  const home = path.join(fixtureRoot, 'read-only');
  const stop = (sessionId) => runHook(home, {
    session_id: sessionId, last_assistant_message: '✅ Done — verified it all', background_tasks: [],
  });

  appendLedger(home, 'bash-only', [{ tool: 'Bash', ok: false }, { tool: 'Bash', ok: true }]);
  assert.equal(stop('bash-only'), '', 'commands but no edit: nothing to prove');

  appendLedger(home, 'failed-edit', [{ tool: 'Write', ok: false }, { tool: 'Bash', ok: false }]);
  assert.equal(stop('failed-edit'), '', 'a failed edit (ok:false) is not an edit');

  appendLedger(home, 'corrupt-only', ['garbage{{', '{"tool":"Bash"', '']);
  assert.equal(stop('corrupt-only'), '', 'a ledger of only corrupt lines parses to zero entries: read-only silence');
});

test('corrupt ledger lines are skipped while valid entries around them still count', () => {
  const home = path.join(fixtureRoot, 'corrupt-mixed');
  appendLedger(home, 'mixed', [
    { tool: 'Write', ok: true },
    'not json{',
    { tool: 'Bash', ok: false },
  ]);
  assert.match(runHook(home, {
    session_id: 'mixed', last_assistant_message: '✅ Done', background_tasks: [],
  }), PROOF, 'the corrupt line is skipped and the later failed Bash is the latest command');
});

test('a done-claim after an edit needs a tracked Bash success after that edit', () => {
  const home = path.join(fixtureRoot, 'proof-order');
  const stop = (sessionId, message, extra = {}) => runHook(home, {
    session_id: sessionId, last_assistant_message: message, ...extra,
  });

  appendLedger(home, 'no-command', [{ tool: 'Write', ok: true }]);
  assert.match(stop('no-command', '✅ Done', { background_tasks: [] }), PROOF,
    'an edit with no Bash after it has no known-successful latest command');

  appendLedger(home, 'command-before-edit', [{ tool: 'Bash', ok: true }, { tool: 'Write', ok: true }]);
  assert.match(stop('command-before-edit', '✅ Done', { background_tasks: [] }), PROOF,
    'a success before the edit cannot prove the claim');

  appendLedger(home, 'unproven', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  assert.equal(stop('unproven', 'Refactored the parser; more to come.'), '',
    'no done-claim and no ✅ in the reply: the failed command alone does not nag');
  assert.match(stop('unproven', 'All tests passes now'), PROOF,
    '"passes" is a done-claim word even without a status line (unknown task state reaches the ledger)');
});

test('each stop emits at most one soft additionalContext and never decision block', () => {
  const home = path.join(fixtureRoot, 'contract');
  appendLedger(home, 'contract', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  const running = [{ id: 't1', type: 'shell', status: 'running', description: 'build' }];
  const scenarios = [
    { session_id: 'contract', last_assistant_message: '⏳ Working — next', background_tasks: [] },
    { session_id: 'contract', last_assistant_message: '✅ Done — build started', background_tasks: running },
    { session_id: 'contract', last_assistant_message: '❓ Need you — say go to deploy the Karpet24 app' },
    { session_id: 'contract', last_assistant_message: '✅ Done', background_tasks: [] },
    // Consent comes first, even while the work it started is running.
    { session_id: 'contract', last_assistant_message: `${LIZENZERO}\n\n⏳ Working — sign-up next`, background_tasks: running },
  ];
  const expected = [EARLY, RUNNING, BARE, PROOF, CONSENT];
  scenarios.forEach((input, i) => {
    const result = runHookRaw(home, input);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `scenario ${i} must emit exactly one line`);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.decision, undefined, 'a Stop nudge never blocks');
    assert.equal(parsed.permissionDecision, undefined);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'Stop');
    assert.equal(typeof parsed.hookSpecificOutput.additionalContext, 'string');
    assert.match(parsed.hookSpecificOutput.additionalContext, expected[i]);
  });
});

test('the ledger path sanitizes the session id and the beacon guard denies it', () => {
  const home = path.join(fixtureRoot, 'sanitize');
  appendLedger(home, 'we_ird_id', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  assert.match(runHook(home, {
    session_id: 'we/ird id', last_assistant_message: '✅ Done', background_tasks: [],
  }), PROOF, 'session ids with unsafe characters read the sanitized ledger file');
  assert.equal(existsSync(path.join(home, '.claude', 'nebi', 'beacons')), false,
    'a session id that does not round-trip through safeSessionId writes no beacon');
});

test('the early-stop check runs before the ledger, so it wins over the proof nudge', () => {
  const home = path.join(fixtureRoot, 'precedence');
  appendLedger(home, 'prec', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  const output = runHook(home, {
    session_id: 'prec', last_assistant_message: '⏳ Working — updating the tests next', background_tasks: [],
  });
  assert.match(output, EARLY);
  assert.doesNotMatch(output, PROOF, 'one stop, one nudge: the §6 check never runs after the §3 one');
  // Only an array counts as scheduled; a malformed session_crons field is not scheduled.
  assert.match(runHook(home, {
    session_id: 'prec', last_assistant_message: '⏳ Working — next', background_tasks: [], session_crons: { id: 'c1' },
  }), EARLY, 'a non-array session_crons is not "scheduled"');
  assert.match(runHook(home, {
    session_id: 'prec', last_assistant_message: '⏳ Working — next', background_tasks: [], session_crons: [],
  }), EARLY, 'an empty cron array is not scheduled either');
});

test('an empty or missing reply is always silent', () => {
  const home = path.join(fixtureRoot, 'empty-msg');
  appendLedger(home, 'empty', [{ tool: 'Write', ok: true }, { tool: 'Bash', ok: false }]);
  const running = [{ id: 't1', type: 'shell', status: 'running', description: 'build' }];
  for (const input of [
    { session_id: 'empty' },
    { session_id: 'empty', last_assistant_message: '', background_tasks: [] },
    { session_id: 'empty', last_assistant_message: '', background_tasks: running },
    { session_id: 'empty', last_assistant_message: 42, background_tasks: [] },
  ]) {
    assert.equal(runHook(home, input), '', JSON.stringify(input));
  }
});

test('hook beacon text is cleaned and truncated at 300 code points', () => {
  const home = path.join(fixtureRoot, 'beacon-trunc');
  const cwd = path.join(fixtureRoot, 'beacon-project');
  mkdirSync(cwd, { recursive: true });
  const message = `Shipped it.\n\n✅ Done — \x1b[31m${'y'.repeat(400)}`;
  const output = runHook(home, {
    session_id: 'trunc', cwd, last_assistant_message: message, background_tasks: [],
  });
  assert.equal(output, '');
  const beacon = JSON.parse(readFileSync(beaconPath(home, 'trunc'), 'utf8'));
  assert.equal(beacon.writer, 'hook');
  assert.equal(beacon.kind, 'done');
  assert.ok(!beacon.text.includes('\x1b'), 'escape sequences are stripped');
  assert.equal([...beacon.text].length, 300, 'truncated to 299 code points plus the ellipsis');
  assert.ok(beacon.text.endsWith('…'));
  assert.ok(beacon.text.startsWith('y'), 'the "Done —" status label is stripped from the text');
});

const OPEN_ASK = /unanswered question from earlier \(\\?"answers on OSS VAT/;
const running = { b1: { type: 'local_bash', status: 'running', description: 'upload' } };

test('an open ask in the mod beacon turns a ⏳ or ✅ reply into one ❓ nudge; a ❓ reply passes', () => {
  const home = path.join(fixtureRoot, 'open-ask-mod');
  const file = beaconPath(home, 'amazon');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    version: 2, writer: 'mod', sessionId: 'amazon', kind: 'need', heartbeatAt: Date.now(),
    ask: { what: 'answers on OSS VAT registration, an eBay.de test and Austria' }, askedAt: Date.now() - 900_000,
  }));
  const working = runHook(home, { session_id: 'amazon', last_assistant_message: 'Plan ready.\n\n⏳ Working — upload still running', background_tasks: running });
  assert.match(working, OPEN_ASK);
  assert.match(working, /ends on ⏳/);
  const done = runHook(home, { session_id: 'amazon', last_assistant_message: 'All set.\n\n✅ Done — plan is ready', background_tasks: {} });
  assert.match(done, OPEN_ASK);
  const asking = runHook(home, {
    session_id: 'amazon',
    last_assistant_message: 'Upload still running. Should I register for OSS VAT, the eBay.de test and Austria? I recommend yes.\n\n❓ Need you — yes or no on OSS VAT, eBay.de and Austria',
    background_tasks: running,
  });
  assert.doesNotMatch(asking, OPEN_ASK);
  assert.equal(runHook(home, { session_id: 'amazon', stop_hook_active: true, last_assistant_message: '⏳ Working — upload' }), '');
});

test('the hook beacon carries an ask through a background-task turn and nudges; a turn Nebi typed clears it', () => {
  const home = path.join(fixtureRoot, 'open-ask-hook');
  const asked = writeTranscript(home, 'asked', [prompt('plan the ads'), said('x')]);
  runHook(home, { session_id: 'hk', transcript_path: asked, last_assistant_message: 'Three calls for you.\n\n❓ Need you — answers on OSS VAT registration, eBay.de and Austria', background_tasks: {} });
  const notified = writeTranscript(home, 'notified', [
    { type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>done</task-notification>' } },
    said('y'),
  ]);
  const out = runHook(home, { session_id: 'hk', transcript_path: notified, last_assistant_message: 'Agent finished.\n\n⏳ Working — upload still running', background_tasks: running });
  assert.match(out, OPEN_ASK);
  const typed = writeTranscript(home, 'typed', [prompt('yes to all'), said('z')]);
  const after = runHook(home, { session_id: 'hk', transcript_path: typed, last_assistant_message: 'Registering now.\n\n⏳ Working — OSS form', background_tasks: running });
  assert.doesNotMatch(after, OPEN_ASK);
});
