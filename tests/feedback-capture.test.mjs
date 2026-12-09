import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { classify, inferredConsent, redact } from '../claude-home/hooks/feedback-capture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-feedback-'));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

function submit(home, prompt, env = {}, session = 's1') {
  const target = pathToFileURL(path.join(root, 'claude-home/hooks/feedback-capture.mjs')).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `process.argv[1] = ${JSON.stringify(fileURLToPath(target))};`,
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: JSON.stringify({ session_id: session, cwd: '/work/shop', prompt }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', NEBI_FEEDBACK_CAPTURE: '', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'capture must add nothing to the model context');
}

test('catches complaints about agent behavior and dropped ideas', () => {
  for (const text of [
    'why did you take inspiration instead of installing it?',
    'I already told you to use the marketingskills repo',
    "that's not what I asked",
    'you keep ignoring the skill I named',
    'still not fixed, same bug',
    'waarom heb je dat niet geïnstalleerd',
    'what have you really updated from the skills on the inspiration',
    'you ruined the layout, it was better before',
    'stop asking me, do it yourself',
    'this reads like AI slop again',
  ]) assert.equal(classify(text), 'complaint', text);
  assert.equal(classify('install this https://github.com/kajisho5/ffmpeg-skill please'), 'named');
  assert.equal(classify('Please integrate kajisho5/ffmpeg-skill.'), 'named');
  assert.equal(classify('add src/components to the page'), null);
  assert.equal(classify('install the deps listed in src/app.ts'), null);
  assert.equal(classify(`${'thinking out loud about the store '.repeat(60)}\nand again you ignored the skill I named`), 'complaint');
  for (const text of ['idea: a dashboard for skill freshness', 'it would be nice if the statusline showed the register']) {
    assert.equal(classify(text), 'idea', text);
  }
});

test('ignores ordinary instructions, commands, quotes and pasted briefs', () => {
  for (const text of [
    'add a hero section to the landing page',
    'run the tests again',
    '/sharpen make this better',
    'wtf is shopify doing with this api',
    'read https://github.com/some/repo and summarize the readme',
    'make sure you never commit .env',
    'you keep the header as it is',
    'why do you think the build fails?',
    'run it one more time',
    'still not sure which color fits',
    'write the launch copy, and no AI slop in it',
    '## Goal\nFix six issues; the text is too much text right now\n## Constraints\nkeep the theme',
    `## Brief\n${'context '.repeat(120)}\nwhy did you pick this vendor last year\n${'details '.repeat(120)}`,
    '> why did you do this\nthat was the old reviewer comment, summarize it',
    // g8-6: in-task planning questions, not setup ideas (paraphrased real prompts).
    'and what if we push that to the end of next year',
    'what if we use the other supplier for the rugs instead?',
    'so what if we split the store into two themes',
    '```\nError: why did you fail\n```\nfix this',
  ]) assert.equal(classify(text), null, text);
});

test('writes one redacted inbox line per complaint and skips an immediate repeat', () => {
  const home = path.join(temp, 'home');
  submit(home, 'why did you skip it? my key is sk-abcdefghijklmnop1234 and mail me@example.com');
  submit(home, 'why did you skip it? my key is sk-abcdefghijklmnop1234 and mail me@example.com');
  submit(home, 'deploy the theme');
  const inbox = path.join(home, '.agents/nebi/feedback/inbox.jsonl');
  const lines = fs.readFileSync(inbox, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'complaint');
  assert.equal(lines[0].harness, 'claude');
  assert.equal(lines[0].cwd, '/work/shop');
  assert.match(lines[0].text, /\[secret\]/);
  assert.match(lines[0].text, /\[email\]/);
  assert.doesNotMatch(lines[0].text, /sk-abcdef|me@example/);
});

test('the Stop hook records agent concessions once, and nothing for ordinary replies', () => {
  const home = path.join(temp, 'stop-home');
  const stop = pathToFileURL(path.join(root, 'claude-home/hooks/verify-before-stop.mjs')).href;
  const runStop = (message) => {
    const bootstrap = [
      "import os from 'node:os';",
      "import { syncBuiltinESMExports } from 'node:module';",
      `os.homedir = () => ${JSON.stringify(home)};`,
      'syncBuiltinESMExports();',
      'process.exit = (code = 0) => { process.exitCode = code; };',
      `await import(${JSON.stringify(stop)});`,
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
      input: JSON.stringify({ session_id: 's2', cwd: '/work/site', last_assistant_message: message }), encoding: 'utf8',
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', NEBI_FEEDBACK_CAPTURE: '', TE_SIDECALL: '', NEBI_EVAL: '' },
    });
    assert.equal(result.status, 0, result.stderr);
  };
  runStop("You're right — I skipped the skill you named. Installing it now.\nMore detail.");
  runStop('Here is the updated hero section.');
  const lines = fs.readFileSync(path.join(home, '.agents/nebi/feedback/inbox.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => [l.kind, l.text]), [['concession', "You're right — I skipped the skill you named. Installing it now."]]);
});

test('a headless run (sdk-cli) files nothing: its prompts are agent briefs, not Nebi (g8-1)', () => {
  const home = path.join(temp, 'headless-home');
  submit(home, 'You did not write it; you are reviewing it. Read the diff and report what breaks.', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  assert.equal(fs.existsSync(path.join(home, '.agents/nebi/feedback/inbox.jsonl')), false, 'no inbox line from a headless brief');
  callCapture(home, `(() => { mod.recordConcession(${JSON.stringify({ session_id: 's', cwd: '/w', last_assistant_message: "You're right, fixing it." })}); return 'ok'; })()`, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  assert.equal(fs.existsSync(path.join(home, '.agents/nebi/feedback/inbox.jsonl')), false, 'no concession from a headless reply');
  submit(home, 'You did not write it; you are reviewing it.');
  assert.equal(fs.existsSync(path.join(home, '.agents/nebi/feedback/inbox.jsonl')), true, 'the same words in an interactive session are still captured');
});

test('redaction keeps repo links whole and masks keys and phone numbers, not dates', () => {
  const text = redact('integrate https://github.com/coreyhaines31/marketingskills and skills.sh/anthropics/skills today 2026-09-22; key AKIAABCDEFGHIJKLMNOP; call +31 6 12345678 or 0612345678'); // secret-guard: allow (fake key for this redaction test)
  assert.match(text, /https:\/\/github\.com\/coreyhaines31\/marketingskills/);
  assert.match(text, /skills\.sh\/anthropics\/skills/);
  assert.match(text, /2026-09-22/);
  assert.doesNotMatch(text, /AKIA|12345678/);
});

test('named repos keep their links, the inbox is owner-only, and the opt-out writes nothing', () => {
  const home = path.join(temp, 'links-home');
  submit(home, 'please install https://github.com/coreyhaines31/marketingskills for the stores');
  const inbox = path.join(home, '.agents/nebi/feedback/inbox.jsonl');
  const [line] = fs.readFileSync(inbox, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(line.kind, 'named');
  assert.deepEqual(line.links, ['https://github.com/coreyhaines31/marketingskills']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(inbox).mode & 0o777, 0o600);
  const quiet = path.join(temp, 'quiet-home');
  submit(quiet, 'why did you skip it?', { NEBI_FEEDBACK_CAPTURE: 'off' });
  assert.equal(fs.existsSync(path.join(quiet, '.agents/nebi/feedback/inbox.jsonl')), false);
});

test('links survive truncation, bare repos are kept, and only same-session repeats are dropped', () => {
  const home = path.join(temp, 'long-home');
  const long = `${'We talked about the store setup and what the landing page needs. '.repeat(9)}Please integrate kajisho5/ffmpeg-skill and https://github.com/coreyhaines31/marketingskills`;
  assert.ok(long.length > 600);
  submit(home, long);
  submit(home, 'why did you skip it?');
  submit(home, 'why did you skip it?');
  submit(home, 'why did you skip it?', {}, 'other-session');
  const lines = fs.readFileSync(path.join(home, '.agents/nebi/feedback/inbox.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines[0].links, ['https://github.com/coreyhaines31/marketingskills', 'kajisho5/ffmpeg-skill']);
  assert.equal(lines.filter((l) => l.text === 'why did you skip it?').length, 2);
});

test('a plugin sidecall (TE_SIDECALL=1) captures nothing', () => {
  const home = path.join(temp, 'sidecall');
  submit(home, "that's not what I asked", { TE_SIDECALL: '1' });
  assert.equal(fs.existsSync(path.join(home, '.agents/nebi/feedback/inbox.jsonl')), false);
});

test('another session\'s message and the browser context block are not the user\'s words', () => {
  const peer = '<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="rs-growth">URGENT: you broke the bridge, why did you skip the check?</cross-session-message>';
  const browser = '<in-app-browser-context source="ambient-ui-state">that is wrong, still broken</in-app-browser-context>';
  assert.equal(classify(peer), null);
  assert.equal(classify(browser), null);
  assert.equal(classify(`${peer}\nI already told you to keep the header`), 'complaint');
});

test('redaction masks a pasted password, a symbol-heavy token and an app password, not plain speech', () => {
  assert.equal(redact('the modem password is Hunter2Example its whatever'), 'the modem password is [secret] its whatever'); // secret-guard: allow (fake password for this redaction test)
  assert.equal(redact('1. aB3!xY9@qW2#eR5$tZ add it yourself'), '1. [secret] add it yourself'); // secret-guard: allow (fake token for this redaction test)
  assert.equal(redact('abcd efgh ijkl mnop | that is the password'), '[secret] | that is the password'); // secret-guard: allow (fake app password)
  assert.equal(redact('what does this mean here'), 'what does this mean here', 'four short words without a password nearby stay');
});

test('harness-injected notifications and reminders are not the user\'s words', () => {
  const note = '<task-notification>\n<status>completed</status>\n<result>You didn\'t run the tests; why did you skip them?</result>\n</task-notification>';
  const reminder = '<system-reminder>that\'s not what I asked, still broken</system-reminder>';
  assert.equal(classify(note), null);
  assert.equal(classify(`${note}\n${reminder}`), null);
  assert.equal(classify(`${note}\nI already told you to keep the header`), 'complaint');
  const home = path.join(temp, 'notification-home');
  submit(home, note);
  const inbox = path.join(home, '.agents/nebi/feedback/inbox.jsonl');
  assert.equal(fs.existsSync(inbox), false, 'a pure notification is never captured');
  submit(home, `${note}\nI already told you to keep the header`);
  const [line] = fs.readFileSync(inbox, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(line.text, 'I already told you to keep the header');
});

// ---------------------------------------------------------------------------
// Appended coverage: classify/redact edge inputs, payload variants, the exact
// JSONL record shape, fail-safe paths, and direct recordConcession /
// recentComplaints branches. INBOX is bound at import time, so every function
// that touches it runs in a child with a fake homedir (same bootstrap as
// submit() above); classify/redact are pure and stay in-process.
// ---------------------------------------------------------------------------

// The hook resolves cwds with the native realpath, which expands Windows 8.3 names (RUNNER~1).
const realTemp = fs.realpathSync.native(temp);
const inboxOf = (home) => path.join(home, '.agents', 'nebi', 'feedback', 'inbox.jsonl');
const readInbox = (home) => fs.readFileSync(inboxOf(home), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

function callCapture(home, expr, env = {}) {
  const target = pathToFileURL(path.join(root, 'claude-home/hooks/feedback-capture.mjs')).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `const mod = await import(${JSON.stringify(target)});`,
    `process.stdout.write(JSON.stringify((${expr})));`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', NEBI_FEEDBACK_CAPTURE: '', TE_SIDECALL: '', NEBI_EVAL: '', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function submitPayload(home, payload, env = {}) {
  const target = pathToFileURL(path.join(root, 'claude-home/hooks/feedback-capture.mjs')).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `process.argv[1] = ${JSON.stringify(fileURLToPath(target))};`,
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', NEBI_FEEDBACK_CAPTURE: '', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'capture must add nothing to the model context');
  return result;
}

test('classify returns null for non-string, empty and unicode-only prompts, and reads pasted/unclosed blocks', () => {
  for (const bad of [null, undefined, 42, true, ['why did you skip it?'], { prompt: 'still broken' }]) {
    assert.equal(classify(bad), null, String(bad));
  }
  assert.equal(classify(''), null);
  assert.equal(classify('   \n\t  '), null);
  assert.equal(classify('🎉🎉🎉'), null);
  assert.equal(classify('nog steeds niet, waarom doe je dat?'), 'complaint', 'a unicode complaint still matches');
  assert.equal(classify('🔥 why did you break it 🔥'), 'complaint');
  assert.equal(classify('<task-notification>why did you skip it'), null, 'an unclosed harness block runs to the end');
  assert.equal(classify('<pasted_content>\nwhy did you skip it\n</pasted_content>'), null, 'pasted content is not the user');
  assert.equal(classify('<pasted_content>x</pasted_content>why did you skip it'), 'complaint');
});

test('classify reads only the opening and closing 600 chars of prompts over 1500 chars', () => {
  const mid = `${'x'.repeat(700)} `;
  const complaint = 'why did you skip it?';
  const at1500 = mid + complaint + 'y'.repeat(1500 - mid.length - complaint.length);
  assert.equal(at1500.length, 1500);
  assert.equal(classify(at1500), 'complaint', 'exactly 1500 chars is not truncated');
  assert.equal(classify(`${at1500}y`), null, 'a complaint in the truncated middle of 1501 chars is missed');
  assert.equal(classify(`${complaint} ${'z'.repeat(2000)}`), 'complaint', 'the opening edge is read');
  assert.equal(classify(`${'z'.repeat(2000)} ${complaint}`), 'complaint', 'the closing edge is read');
});

test('redact caps at 500 chars, keeps long repo links whole and masks every token shape', () => {
  assert.equal(redact('word '.repeat(200)).length, 500, 'output is capped at 500 chars');
  const link = 'https://github.com/owner/abcdefghijklmnopqrstuvwxyz0123456789';
  const kept = redact(`install ${link} now`);
  assert.ok(kept.includes(link), 'a 36-char repo name stays part of the kept link, not a [secret]');
  assert.doesNotMatch(kept, /\[secret\]/);
  for (const token of ['sk-abcdefghijklmnop', 'pk_live_abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrstuvwx', 'xoxb-abcdefghijklmnop-123', 'AKIAIOSFODNN7EXAMPLE', 'abcdefghijklmnopqrstuvwxyz123456']) { // secret-guard: allow (fake tokens for the redaction test)
    const masked = redact(`leaked ${token} here`);
    assert.doesNotMatch(masked, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), token);
    assert.match(masked, /\[secret\]/, token);
  }
});

test('submit accepts the codex user_prompt field, writes the exact JSONL shape and never blocks on bad input', () => {
  const home = path.join(temp, 'shape-home');
  submitPayload(home, { session_id: 'sess-9', cwd: '/work/x', prompt: 'why did you skip it?' });
  const [rec] = readInbox(home);
  assert.deepEqual(Object.keys(rec).sort(), ['cwd', 'harness', 'kind', 'session', 'text', 'ts']);
  assert.equal(rec.harness, 'claude');
  assert.equal(rec.session, 'sess-9');
  assert.equal(rec.cwd, '/work/x');
  assert.equal(rec.kind, 'complaint');
  assert.equal(rec.text, 'why did you skip it?');
  assert.ok(!Number.isNaN(Date.parse(rec.ts)), 'ts is an ISO timestamp');
  assert.equal('links' in rec, false, 'no links key without named repos');

  const noFields = path.join(temp, 'nofields-home');
  submitPayload(noFields, { prompt: 'still broken' });
  const [bare] = readInbox(noFields);
  assert.equal(bare.session, null, 'missing session_id records null');
  assert.equal(bare.cwd, null, 'missing cwd records null');

  const codex = path.join(temp, 'codex-home');
  submitPayload(codex, { user_prompt: "that's not what I asked", session_id: 's', cwd: '/w' });
  assert.equal(readInbox(codex)[0].kind, 'complaint', 'the codex user_prompt field is read');

  const noPrompt = path.join(temp, 'noprompt-home');
  submitPayload(noPrompt, { session_id: 's', cwd: '/w' });
  assert.equal(fs.existsSync(inboxOf(noPrompt)), false, 'a payload without a prompt writes nothing');

  const evalHome = path.join(temp, 'eval-home');
  submitPayload(evalHome, { prompt: 'why did you skip it?', session_id: 's', cwd: '/w' }, { NEBI_EVAL: '1' });
  assert.equal(fs.existsSync(inboxOf(evalHome)), false, 'an eval run records nothing');

  const badHome = path.join(temp, 'badstdin-home');
  submitPayload(badHome, 'not json{');
  assert.equal(fs.existsSync(inboxOf(badHome)), false, 'malformed stdin is swallowed by the fail-safe');
});

test('append survives a corrupt last inbox line and fails safe when the inbox path is blocked', () => {
  const home = path.join(temp, 'corrupt-home');
  fs.mkdirSync(path.dirname(inboxOf(home)), { recursive: true });
  fs.writeFileSync(inboxOf(home), 'not json\n');
  submit(home, 'why did you skip it?');
  const raw = fs.readFileSync(inboxOf(home), 'utf8').trim().split('\n');
  assert.equal(raw[0], 'not json');
  assert.equal(JSON.parse(raw[1]).kind, 'complaint', 'a corrupt last line disables dedupe but not appends');

  const blocked = path.join(temp, 'blocked-home');
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(blocked, '.agents'), 'a file, not a directory');
  submit(blocked, 'why did you skip it?'); // still exit 0 with empty stdout, asserted inside submit()
  assert.equal(fs.existsSync(inboxOf(blocked)), false);
});

test('recordConcession reads both payload spellings, masks and truncates, and honors every opt-out', () => {
  const home = path.join(temp, 'concede-home');
  const concede = (input, env = {}) => callCapture(home,
    `(() => { mod.recordConcession(${JSON.stringify(input)}); return 'ok'; })()`, env);
  concede({ session_id: 's1', cwd: '/w', lastAssistantMessage: 'My fault, I skipped it.' });
  for (const text of ["Fair, I'll fix it", "That's on me, sorry", 'I was wrong about the cache', 'Good catch, updating now', "You're correct, my bad"]) {
    concede({ session_id: 's1', cwd: '/w', last_assistant_message: text });
  }
  concede({ session_id: 's1', cwd: '/w', last_assistant_message: 'You are wrong about that' });
  concede({ session_id: 's1', cwd: '/w', last_assistant_message: { text: "You're right" } });
  concede({ session_id: 's1', cwd: '/w', last_assistant_message: 42 });
  assert.deepEqual(readInbox(home).map((l) => [l.kind, l.text]), [
    ['concession', 'My fault, I skipped it.'],
    ['concession', "Fair, I'll fix it"],
    ['concession', "That's on me, sorry"],
    ['concession', 'I was wrong about the cache'],
    ['concession', 'Good catch, updating now'],
    ['concession', "You're correct, my bad"],
  ], 'every concession prefix records; non-concessions and non-strings do not');

  const longHome = path.join(temp, 'concede-long');
  const longMsg = `You're right — ${'detail '.repeat(60)}`;
  callCapture(longHome, `(() => { mod.recordConcession(${JSON.stringify({ session_id: 's', cwd: '/w', last_assistant_message: longMsg })}); return 'ok'; })()`);
  assert.equal(readInbox(longHome)[0].text.length, 200, 'a concession is cut at 200 chars');

  const secretHome = path.join(temp, 'concede-secret');
  callCapture(secretHome, `(() => { mod.recordConcession(${JSON.stringify({ session_id: 's', cwd: '/w', last_assistant_message: "You're right, I leaked sk-abcdefghijklmnop1234 in the log" })}); return 'ok'; })()`);
  const [secret] = readInbox(secretHome);
  assert.match(secret.text, /\[secret\]/);
  assert.doesNotMatch(secret.text, /sk-abcdef/, 'secrets inside a concession are masked');

  for (const [name, env] of [['off', { NEBI_FEEDBACK_CAPTURE: 'off' }], ['sidecall', { TE_SIDECALL: '1' }], ['eval', { NEBI_EVAL: '1' }]]) {
    const quiet = path.join(temp, `concede-${name}`);
    callCapture(quiet, `(() => { mod.recordConcession(${JSON.stringify({ session_id: 's', cwd: '/w', last_assistant_message: "You're right" })}); return 'ok'; })()`, env);
    assert.equal(fs.existsSync(inboxOf(quiet)), false, `${name} silences recordConcession too`);
  }
});

test('inferredConsent finds the three real inferences of 4-6 Dec and skips mentions, questions, negations and quoted yeses', () => {
  const lizenzero = "Agreed, we won't split: Lizenzero for both. It's €299 per country. I'm taking this as your yes and starting the Lizenzero sign-up in the agent browser now.";
  assert.equal(inferredConsent(lizenzero), "I'm taking this as your yes and starting the Lizenzero sign-up in the agent browser now.");
  assert.equal(inferredConsent("You're right: Marketplace Connect is the better route, and I'll take your message as the go. First I'm reading the setup."),
    "You're right: Marketplace Connect is the better route, and I'll take your message as the go.");
  assert.equal(inferredConsent("I'm treating your message as a go for the research only.\n\n⏳ Working"), "I'm treating your message as a go for the research only.");
  for (const text of ['Taking that as the go-ahead: starting now.', '- **Treating this as approval**, deploying the theme.', 'Okay, counting it as a yes.', 'I’m reading that as your sign-off.']) {
    assert.ok(inferredConsent(text), text);
  }
  for (const text of [
    // Real false hits from the same window: the check being described, not used.
    '- **Consent check:** catches "taking this as your yes" in a reply and logs each hit.',
    'Its top three are a hook for model mismatches, a check that flags replies treating your objection as a yes, and a deploy warning.',
    'Should I take this as a yes for the Lizenzero sign-up?',
    "I'm not taking this as a yes: you asked a question, so here are the numbers.",
    'You wrote "yes, start it", so I\'m taking that as your go-ahead.',
    'The regex matches `taking this as your yes` and three other forms.',
    '```\nconst msg = "I am taking this as your yes";\n```',
    '> taking this as your yes\nThat line from the other session is what the check catches.',
    'Agreed, Lizenzero for both. Want me to start the sign-up?',
    'Here is the updated hero section.',
    null,
    42,
  ]) assert.equal(inferredConsent(text), null, String(text));
});

test('recordConsent writes one redacted consent line per hit and honors every opt-out', () => {
  const home = path.join(temp, 'consent-home');
  const sentence = "I'm taking this as your yes and starting the sign-up for me@example.com now.";
  const record = (input, value, env = {}) => callCapture(home,
    `(() => { mod.recordConsent(${JSON.stringify(input)}, ${JSON.stringify(value)}); return 'ok'; })()`, env);
  record({ session_id: 's1', cwd: '/w' }, sentence);
  record({ session_id: 's1', cwd: '/w' }, sentence);
  record({ session_id: 's1', cwd: '/w' }, null);
  record({ session_id: 's1', cwd: '/w' }, '');
  const lines = readInbox(home);
  assert.equal(lines.length, 1, 'the same hit in the same session is written once; empty hits write nothing');
  assert.deepEqual(Object.keys(lines[0]).sort(), ['cwd', 'harness', 'kind', 'session', 'text', 'ts']);
  assert.equal(lines[0].kind, 'consent');
  assert.equal(lines[0].text, "I'm taking this as your yes and starting the sign-up for [email] now.");
  for (const [name, env] of [['off', { NEBI_FEEDBACK_CAPTURE: 'off' }], ['sidecall', { TE_SIDECALL: '1' }], ['eval', { NEBI_EVAL: '1' }]]) {
    const quiet = path.join(temp, `consent-${name}`);
    callCapture(quiet, `(() => { mod.recordConsent({ session_id: 's', cwd: '/w' }, ${JSON.stringify(sentence)}); return 'ok'; })()`, env);
    assert.equal(fs.existsSync(inboxOf(quiet)), false, `${name} silences recordConsent too`);
  }
});

test('the Stop hook never blocks when the concession append fails', () => {
  const home = path.join(temp, 'stop-blocked');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.agents'), 'a file, not a directory');
  const stop = pathToFileURL(path.join(root, 'claude-home/hooks/verify-before-stop.mjs')).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `await import(${JSON.stringify(stop)});`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: JSON.stringify({ session_id: 's9', cwd: '/work/site', last_assistant_message: "You're right, I skipped it." }),
    encoding: 'utf8',
    env: { ...process.env, NEBI_FEEDBACK_CAPTURE: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  if (result.stdout.trim()) {
    const out = JSON.parse(result.stdout);
    assert.equal(out.hookSpecificOutput?.permissionDecision, undefined, 'the stop hook never emits a block decision');
  }
});

test('recentComplaints applies the 7-day boundary, newest-first sort and limit, skips corrupt lines and guards sibling paths', () => {
  const home = path.join(temp, 'recent-home');
  fs.mkdirSync(path.dirname(inboxOf(home)), { recursive: true });
  const shop = path.join(realTemp, 'rc-shop');
  fs.mkdirSync(shop, { recursive: true });
  const checkout = fs.realpathSync.native(shop);
  const now = Date.UTC(2026, 8, 27, 12, 0, 0);
  const DAY = 86_400_000;
  const at = (msAgo) => new Date(now - msAgo).toISOString();
  const entry = (ts, cwd, text, kind = 'complaint') => JSON.stringify({ ts, harness: 'claude', session: 's', cwd, kind, text });
  const project = { checkout, isGit: true };
  const call = (proj = project, n = now) => callCapture(home, `mod.recentComplaints(${JSON.stringify(proj)}, ${n})`);
  const write = (lines) => fs.writeFileSync(inboxOf(home), `${lines.join('\n')}\n`);

  write([
    entry(at(7 * DAY), shop, 'exactly seven days old'),
    entry(at(7 * DAY + 1), shop, 'one ms too old'),
    entry('garbage-ts', shop, 'unparseable timestamp'),
    entry(at(1000), `${shop}-evil`, 'sibling prefix must not match'),
    entry(at(1000), shop, 'why did you skip it?'),
    entry(at(2000), shop, 'still broken'),
    'not json{',
    entry(at(500), shop, "You're right, my fault", 'concession'),
    entry(at(500), 42, 'non-string cwd'),
    entry(at(500), shop, undefined),
  ]);
  assert.deepEqual(call(), [
    '2026-09-27: why did you skip it?',
    '2026-09-27: still broken',
    '2026-09-20: exactly seven days old',
  ], 'newest first; exactly 7 days old is included, 7d+1ms and noise are not');

  write([
    entry(at(1000), shop, 'why did you skip it?'),
    entry(at(2000), shop, 'still broken'),
    entry(at(7 * DAY), shop, 'exactly seven days old'),
    entry(at(300), shop, 'the newest one'),
  ]);
  assert.deepEqual(call().map((l) => l.split(': ')[1]), ['the newest one', 'why did you skip it?', 'still broken'],
    'the limit keeps the 3 newest and drops the oldest');

  write([entry(at(1000), shop, 'root itself'), entry(at(900), path.join(shop, 'sub'), 'subdir complaint')]);
  assert.deepEqual(call({ checkout, isGit: false }), ['2026-09-27: root itself'], 'without a repo only the exact cwd counts');
  assert.deepEqual(call({ checkout, isGit: true }), ['2026-09-27: subdir complaint', '2026-09-27: root itself'], 'with a repo subdirectories count');

  assert.deepEqual(call({ isGit: true }), [], 'a project without a checkout yields nothing');
  assert.deepEqual(callCapture(home, `mod.recentComplaints(null, ${now})`), [], 'a null project yields nothing');
  assert.deepEqual(callCapture(path.join(temp, 'recent-missing'), `mod.recentComplaints(${JSON.stringify(project)}, ${now})`), [], 'a missing inbox fails open');
  const dirHome = path.join(temp, 'recent-dir');
  fs.mkdirSync(inboxOf(dirHome), { recursive: true });
  assert.deepEqual(callCapture(dirHome, `mod.recentComplaints(${JSON.stringify(project)}, ${now})`), [], 'an unreadable inbox fails open');
});

test('recentComplaints resolves symlinked cwds and re-checks harness-block text as a complaint', () => {
  const now = Date.UTC(2026, 8, 27, 12, 0, 0);
  const at = (h) => new Date(now - h * 3_600_000).toISOString();
  const entry = (ts, cwd, text) => JSON.stringify({ ts, harness: 'claude', session: 's', cwd, kind: 'complaint', text });
  const realDir = path.join(realTemp, 'rc-real');
  fs.mkdirSync(realDir, { recursive: true });
  const project = { checkout: realDir, isGit: true };

  if (process.platform !== 'win32') {
    const home = path.join(temp, 'recent-symlink');
    fs.mkdirSync(path.dirname(inboxOf(home)), { recursive: true });
    const linkDir = path.join(realTemp, 'rc-link');
    fs.symlinkSync(realDir, linkDir, 'dir');
    fs.writeFileSync(inboxOf(home), `${entry(at(1), linkDir, 'why did you skip it?')}\n`);
    assert.deepEqual(callCapture(home, `mod.recentComplaints(${JSON.stringify(project)}, ${now})`),
      ['2026-09-27: why did you skip it?'], 'the entry cwd is resolved through its symlink');
  }

  const blockHome = path.join(temp, 'recent-blocks');
  fs.mkdirSync(path.dirname(inboxOf(blockHome)), { recursive: true });
  fs.writeFileSync(inboxOf(blockHome), [
    entry(at(1), realDir, '<task-notification><result>noise</result></task-notification>why did you skip the theme?'),
    entry(at(2), realDir, '<system-reminder>hello</system-reminder>just chatting'),
    entry(at(3), realDir, '<task-notification>why did you skip it'),
  ].join('\n') + '\n');
  assert.deepEqual(callCapture(blockHome, `mod.recentComplaints(${JSON.stringify(project)}, ${now})`),
    ['2026-09-27: why did you skip the theme?'],
    'block text that still classifies as a complaint is shown cleaned; noise and empty remainders are dropped');
});

test('recentComplaints clips long lines on a word boundary and flattens control characters', () => {
  const home = path.join(temp, 'recent-clip');
  fs.mkdirSync(path.dirname(inboxOf(home)), { recursive: true });
  const shop = path.join(realTemp, 'clip-shop');
  fs.mkdirSync(shop, { recursive: true });
  const checkout = fs.realpathSync.native(shop);
  const now = Date.UTC(2026, 8, 27, 12, 0, 0);
  const at = (h) => new Date(now - h * 3_600_000).toISOString();
  const entry = (ts, text) => JSON.stringify({ ts, harness: 'claude', session: 's', cwd: shop, kind: 'complaint', text });
  const long = `you ignored the rules and ${'verylongword '.repeat(20)}`;
  fs.writeFileSync(inboxOf(home), `${entry(at(1), long)}\n${entry(at(2), 'why did you\u0007skip it?')}\n`);
  const lines = callCapture(home, `mod.recentComplaints(${JSON.stringify({ checkout, isGit: true })}, ${now})`);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '2026-09-27: why did you skip it?', 'control characters are flattened to single spaces');
  const clipped = lines[0].slice('2026-09-27: '.length);
  assert.ok(clipped.endsWith('…') && clipped.length <= 141, clipped);
  assert.ok(long.startsWith(`${clipped.slice(0, -1)} `), `cut on a word boundary: ${clipped}`);
});

test('named links are capped at ten and a bare repo needs a strong verb within 80 chars', () => {
  const links = Array.from({ length: 12 }, (_, i) => `https://github.com/owner/repo${i}`);
  const home = path.join(temp, 'cap-home');
  submit(home, `install ${links.join(' ')}`);
  const [rec] = readInbox(home);
  assert.equal(rec.kind, 'named');
  assert.equal(rec.links.length, 10, 'at most ten links are kept');
  assert.equal(rec.links[0], links[0]);

  assert.equal(classify(`install ${'filler '.repeat(20)} owner/repo`), null, 'a verb more than 80 chars before the repo is too far');
  assert.equal(classify(`install ${'filler '.repeat(5)} owner/repo now`), 'named', 'a verb just before the repo counts');
  assert.equal(classify('check github.com/foo/bar for me'), null, 'a bare github path is never a bare repo');
  assert.equal(classify('integrate owner/repo.md'), null, 'file-like names are not repos');
});
