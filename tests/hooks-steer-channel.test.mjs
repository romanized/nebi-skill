import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'nebi-steer-test-'));
const STEER_TARGET = path.join(root, 'claude-home', 'hooks', 'steer-channel.mjs');
// A plain folder with no .git above it, used as the child process cwd so a
// payload without `cwd` falls back to a route-less directory.
const plainCwd = path.join(fixtureRoot, 'plain');
mkdirSync(plainCwd, { recursive: true });

// Runs the hook as a child process with a fake home (bootstrap pattern from
// tests/hooks.test.mjs), but accepts RAW stdin so malformed payloads can be
// fed, and an explicit process cwd / target module for the codex copy.
function runSteer(home, rawInput, { env = {}, cwd = plainCwd, target = STEER_TARGET } = {}) {
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `await import(${JSON.stringify(pathToFileURL(target).href)});`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: rawInput,
    encoding: 'utf8',
    cwd,
    env: { ...process.env, CLAUDE_CONFIG_DIR: '', TE_SIDECALL: '', NEBI_EVAL: '', NEBI_SKILL_USAGE: '', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const nebiDir = (home) => path.join(home, '.claude', 'nebi');
const stopFile = (home) => path.join(nebiDir(home), 'AGENT_STOP');
const steerFile = (home) => path.join(nebiDir(home), 'STEER.md');
const consumedFile = (home) => path.join(nebiDir(home), 'STEER.consumed.md');
const usageLog = (home) => path.join(home, '.agents', 'nebi', 'skill-usage.jsonl');

function homeWithNebi(name) {
  const home = path.join(fixtureRoot, name);
  mkdirSync(nebiDir(home), { recursive: true });
  return home;
}

// A home whose account "a" default routes to the given browser entry, plus a
// plain (route-less-by-project) working folder.
function routeHome(name, accountEntry) {
  const home = homeWithNebi(name);
  writeFileSync(path.join(nebiDir(home), 'browsers.json'), JSON.stringify({ version: 1, accounts: { a: accountEntry } }));
  const plain = path.join(home, 'work', 'plain');
  mkdirSync(plain, { recursive: true });
  return { home, plain };
}

const CHROME = 'mcp__claude-in-chrome__';
const chromeCall = (home, tool, tool_input = {}, extra = {}, opts = {}) =>
  runSteer(home, JSON.stringify({ tool_name: `${CHROME}${tool}`, tool_input, ...extra }), opts);
const decision = (output) => JSON.parse(output).hookSpecificOutput;

test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

test('AGENT_STOP denies every tool while present, with the pause reason, and resumes after removal', () => {
  const home = homeWithNebi('stop-switch');
  const stop = stopFile(home);
  writeFileSync(stop, 'halt\n');
  const expectedReason = `Nebi halted every tool call with ${stop}. Make no more tool calls this turn; end with ❓ Need you and say the run is paused until Nebi removes that file.`;

  const calls = [
    { tool_name: 'Bash', tool_input: { command: 'ls' } },
    { tool_name: 'Skill', tool_input: { skill: 'nebi-hillclimb' }, session_id: 's-stop' },
    { tool_name: `${CHROME}navigate`, tool_input: { url: 'https://example.com' } },
    { tool_name: 'Bash', agent_id: 'sub-9' }, // the kill switch halts sub-agents too
    {},
  ];
  for (const input of calls) {
    const out = runSteer(home, JSON.stringify(input));
    assert.ok(out.endsWith('\n') && out.trim().split('\n').length === 1, 'deny is one JSON line');
    const h = decision(out);
    assert.equal(h.hookEventName, 'PreToolUse');
    assert.equal(h.permissionDecision, 'deny');
    assert.equal(h.permissionDecisionReason, expectedReason);
    assert.equal(h.additionalContext, undefined, 'a deny carries no injected context');
  }
  assert.equal(existsSync(usageLog(home)), false, 'a stopped run skips skill-usage logging');

  rmSync(stop);
  assert.equal(runSteer(home, JSON.stringify({ tool_name: 'Bash' })), '', 'removing AGENT_STOP resumes tool calls');

  // The stop switch wins over a pending steer note, and the note is not consumed.
  writeFileSync(steerFile(home), 'use staging\n');
  writeFileSync(stop, 'halt again\n');
  assert.equal(decision(runSteer(home, JSON.stringify({ tool_name: 'Bash' }))).permissionDecision, 'deny');
  assert.equal(existsSync(steerFile(home)), true, 'while stopped the note waits');
  assert.equal(existsSync(consumedFile(home)), false);
  rmSync(stop);
  const h = decision(runSteer(home, JSON.stringify({ tool_name: 'Write' })));
  assert.match(h.additionalContext, /use staging/, 'the note that waited is consumed once running again');
});

test('AGENT_STOP still denies when stdin is empty or unparseable', () => {
  const home = homeWithNebi('stop-raw');
  writeFileSync(stopFile(home), 'x');
  for (const raw of ['not json{', '', 'null']) {
    const h = decision(runSteer(home, raw));
    assert.equal(h.permissionDecision, 'deny', `raw stdin ${JSON.stringify(raw)}`);
    assert.match(h.permissionDecisionReason, /AGENT_STOP/);
  }
});

test('steer note output contract: injected once, renamed, and a re-created note re-injects', () => {
  const home = homeWithNebi('steer-once');
  const steer = steerFile(home);
  const consumed = consumedFile(home);
  writeFileSync(steer, 'use the staging database\n');

  const out1 = runSteer(home, JSON.stringify({ tool_name: 'Bash', session_id: 'lead' }));
  assert.ok(out1.endsWith('\n') && out1.trim().split('\n').length === 1, 'context is one JSON line');
  const h1 = decision(out1);
  assert.equal(h1.hookEventName, 'PreToolUse');
  assert.equal(h1.permissionDecision, undefined, 'an inject carries no permission decision');
  assert.equal(h1.additionalContext, `Operator steer note (from ${steer}, injected once):\nuse the staging database\n`);
  assert.equal(existsSync(steer), false, 'the note is renamed away');
  assert.equal(readFileSync(consumed, 'utf8'), 'use the staging database\n');

  assert.equal(runSteer(home, JSON.stringify({ tool_name: 'Bash' })), '', 'never injected twice');

  writeFileSync(steer, 'v2: rotate the keys\n');
  const h2 = decision(runSteer(home, JSON.stringify({ tool_name: 'Bash' })));
  assert.match(h2.additionalContext, /v2: rotate the keys/);
  assert.equal(readFileSync(consumed, 'utf8'), 'v2: rotate the keys\n', 'the consumed file is replaced, not appended');
});

test('a whitespace-only steer note is ignored and left in place, and a sidecall gets no note', () => {
  const home = homeWithNebi('steer-empty');
  const steer = steerFile(home);
  writeFileSync(steer, '   \n\t \n');
  assert.equal(runSteer(home, JSON.stringify({ tool_name: 'Bash' })), '');
  assert.equal(existsSync(steer), true, 'an empty note is not consumed');
  assert.equal(existsSync(consumedFile(home)), false);

  writeFileSync(steer, 'real note\n');
  assert.equal(runSteer(home, JSON.stringify({ tool_name: 'Bash' }), { env: { TE_SIDECALL: '1' } }), '',
    'a plugin sidecall gets no note');
  assert.equal(existsSync(steer), true, 'and leaves it for the lead');
  assert.equal(existsSync(consumedFile(home)), false);
});

test('a failed consume step never blocks the tool and keeps the note for retry', () => {
  const home = homeWithNebi('steer-broken-consume');
  const steer = steerFile(home);
  const consumed = consumedFile(home);
  writeFileSync(steer, 'retry me\n');
  mkdirSync(consumed); // rmSync(CONSUMED_FILE) throws ERR_FS_EISDIR before the rename
  assert.equal(runSteer(home, JSON.stringify({ tool_name: 'Bash' })), '',
    'a failed rename skips the inject instead of blocking or crashing');
  assert.equal(existsSync(steer), true, 'the note stays in place for the next tool call');

  rmSync(consumed, { recursive: true });
  const h = decision(runSteer(home, JSON.stringify({ tool_name: 'Bash' })));
  assert.match(h.additionalContext, /retry me/, 'the retry injects once the path is clear');
  assert.equal(existsSync(steer), false);
});

test('an unreadable steer note never crashes and never blocks', () => {
  const home = homeWithNebi('steer-is-dir');
  mkdirSync(steerFile(home)); // existsSync passes, readFileSync throws EISDIR
  assert.equal(runSteer(home, JSON.stringify({ tool_name: 'Bash' })), '');
  assert.equal(existsSync(consumedFile(home)), false);
});

test('malformed stdin never crashes and never blocks, and the steer note still works with no payload', () => {
  const home = homeWithNebi('steer-malformed');
  const rawInputs = [
    'garbage{', '', 'null', '42', '"a string"', '[1,2,3]',
    '{"tool_name":123,"tool_input":"nope"}',
    `{"tool_name":"${CHROME}switch_browser"}`, // no cwd, no route: passes
  ];
  for (const raw of rawInputs) {
    assert.equal(runSteer(home, raw), '', `raw stdin ${JSON.stringify(raw)}`);
  }

  writeFileSync(steerFile(home), 'no payload note\n');
  const h = decision(runSteer(home, 'garbage{'));
  assert.match(h.additionalContext, /no payload note/,
    'with no parseable payload the steer note still injects');
});

test('browser guard denies a deviceId-less select_browser and strips control characters from the reason', () => {
  const { home } = routeHome('hostile-route', { deviceId: 'unused' });
  const repo = path.join(home, 'work', 'repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, '.claude'), { recursive: true });
  writeFileSync(path.join(repo, '.claude', 'browser.json'), JSON.stringify({
    deviceId: 'dev\u0007ice-\u0001x',
    label: `L\u0002abel ${'y'.repeat(100)}`,
  }));
  const call = (tool, tool_input = {}) => chromeCall(home, tool, tool_input, { cwd: repo });

  const sel = decision(call('select_browser', {})); // no deviceId at all
  assert.equal(sel.permissionDecision, 'deny');
  const label = `Label ${'y'.repeat(58)}`; // control chars stripped, whitespace collapsed, clipped to 64
  assert.equal(sel.permissionDecisionReason,
    `This project uses ${label} (device-x). Call select_browser with deviceId device-x instead. If Nebi wants another browser, ask him in one plain sentence: his reply lets you switch.`);
  assert.ok(!/[\p{Cc}\p{Cf}]/u.test(sel.permissionDecisionReason), 'no control characters leak into the reason');

  const sw = decision(call('switch_browser', {}));
  assert.equal(sw.permissionDecision, 'deny');
  assert.equal(sw.permissionDecisionReason,
    `switch_browser pops a pairing request in every Chrome. Call select_browser with deviceId device-x (${label}) instead.`);
});

test('label-less and device-less routes shape the guard messages and can disable it', () => {
  const { home, plain } = routeHome('label-less', { deviceId: 'dddddddd' });
  assert.equal(decision(chromeCall(home, 'switch_browser', {}, { cwd: plain })).permissionDecisionReason,
    'switch_browser pops a pairing request in every Chrome. Call select_browser with deviceId dddddddd instead.',
    'no label: no parenthesised label in the switch message');
  assert.equal(decision(chromeCall(home, 'select_browser', { deviceId: 'other' }, { cwd: plain })).permissionDecisionReason,
    'This project uses dddddddd. Call select_browser with deviceId dddddddd instead. If Nebi wants another browser, ask him in one plain sentence: his reply lets you switch.',
    'no label: the select message names the bare device');

  const noDevice = routeHome('device-less', { label: 'NoDevice Chrome', chromeProfile: 'Default' });
  assert.equal(chromeCall(noDevice.home, 'switch_browser', {}, { cwd: noDevice.plain }), '',
    'a route that names no deviceId does not guard at all');
});

test('the guard finds the route from a git subdirectory, falls back to the process cwd, and stays strict on a bad transcript path', () => {
  const { home, plain } = routeHome('subdir', { deviceId: 'aaaaaaaa' });
  const repo = path.join(home, 'work', 'repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  mkdirSync(path.join(repo, '.claude'), { recursive: true });
  writeFileSync(path.join(repo, '.claude', 'browser.json'), JSON.stringify({ deviceId: 'eeeeeeee', label: 'Sub Chrome' }));
  const sub = path.join(repo, 'deep', 'deeper');
  mkdirSync(sub, { recursive: true });

  const fromSub = decision(chromeCall(home, 'select_browser', { deviceId: 'bbbb' }, { cwd: sub }));
  assert.equal(fromSub.permissionDecision, 'deny');
  assert.match(fromSub.permissionDecisionReason, /^This project uses Sub Chrome \(eeeeeeee\)\./,
    'the git root is found from a nested cwd');

  const subAgent = decision(chromeCall(home, 'switch_browser', {}, { cwd: sub, agent_id: 'sub-1' }));
  assert.equal(subAgent.permissionDecision, 'deny', 'the browser guard also applies to sub-agents');

  // No cwd in the payload: the hook uses the child process cwd (plain folder,
  // account default route here).
  const noCwd = decision(runSteer(home, JSON.stringify({ tool_name: `${CHROME}switch_browser` }), { cwd: plain }));
  assert.equal(noCwd.permissionDecision, 'deny');
  assert.match(noCwd.permissionDecisionReason, /deviceId aaaaaaaa/);

  const badTranscript = decision(chromeCall(home, 'select_browser', { deviceId: 'bbbb' }, { cwd: sub, transcript_path: 123 }));
  assert.equal(badTranscript.permissionDecision, 'deny', 'a non-string transcript_path is treated as unreadable: stay strict');
});

test('prompt allowances apply only inside the 1 MB transcript tail', () => {
  const { home, plain } = routeHome('tail', { deviceId: 'aaaaaaaa' });
  const transcript = path.join(home, 'transcript.jsonl');
  const own = (text) => JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: text } });
  const huge = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1_200_000) }] } });
  const call = () => chromeCall(home, 'switch_browser', {}, { cwd: plain, transcript_path: transcript });

  // The prompt sits in the tail; the window starts mid-line and that partial
  // line is skipped without breaking the scan.
  writeFileSync(transcript, `${huge}\n${own('pair the browser')}\n`);
  assert.equal(call(), '', 'a pairing ask within the tail still allows switch_browser');

  // The same prompt pushed out of the tail no longer counts.
  writeFileSync(transcript, `${own('pair the browser')}\n${huge}\n`);
  assert.equal(decision(call()).permissionDecision, 'deny', 'a prompt older than the 1 MB tail does not allow it');
});

test('the codex copy of the hook never applies the claude-in-chrome guard', () => {
  const { home, plain } = routeHome('codex-guard', { label: 'Main Chrome', deviceId: 'aaaaaaaa' });
  cpSync(path.join(root, 'claude-home', 'hooks'), path.join(home, '.codex', 'hooks'), { recursive: true });
  const payload = JSON.stringify({ tool_name: `${CHROME}switch_browser`, cwd: plain });

  assert.equal(decision(runSteer(home, payload, { target: STEER_TARGET })).permissionDecision, 'deny',
    'the claude harness denies it');
  assert.equal(runSteer(home, payload, { target: path.join(home, '.codex', 'hooks', 'steer-channel.mjs') }), '',
    'the codex harness (HARNESS !== claude) lets it pass even with a route');
});

test('an eval run records no skill usage while a normal run does', () => {
  const home = homeWithNebi('eval-usage');
  const skillCall = { tool_name: 'Skill', tool_input: { skill: 'nebi-eval-skill' }, session_id: 'ev', cwd: plainCwd };
  assert.equal(runSteer(home, JSON.stringify(skillCall), { env: { NEBI_EVAL: '1' } }), '');
  assert.equal(existsSync(usageLog(home)), false, 'NEBI_EVAL=1 records nothing');
  assert.equal(runSteer(home, JSON.stringify(skillCall)), '');
  assert.match(readFileSync(usageLog(home), 'utf8'), /nebi-eval-skill/, 'a normal run still logs the load');
});
