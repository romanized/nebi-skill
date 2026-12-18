import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare, failureCounts, feedbackCounts, feedbackText, isTurn, verdict, windows } from '../claude-home/nebi/effort-trial.mjs';

// Bare failure-log dates are read in local time; pin the zone so the start-day rule is stable.
process.env.TZ = 'Europe/Amsterdam';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-06T17:22:55Z');
const NOW = START + 3 * DAY;
const at = offset => new Date(START + offset).toISOString();
const TRIAL = { trial: 'fixture-trial', start: new Date(START).toISOString(), before: { effortLevel: 'xhigh' }, after: { effortLevel: 'high' } };

const assistant = (session, id, offset, output, { model = 'claude-opus-5-5', effort = 'xhigh', entrypoint = 'cli', sidechain = false } = {}) => JSON.stringify({
  type: 'assistant', sessionId: session, timestamp: at(offset), isSidechain: sidechain, effort, entrypoint, uuid: `${id}-${offset}`,
  message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'x' }], usage: { output_tokens: output } },
});
const user = (session, uuid, offset, content, extra = {}) => JSON.stringify({ type: 'user', sessionId: session, uuid, timestamp: at(offset), entrypoint: 'cli', message: { role: 'user', content }, ...extra });
const nudge = (session, uuid, offset) => JSON.stringify({ type: 'attachment', sessionId: session, uuid, timestamp: at(offset), attachment: { type: 'hook_additional_context', hookName: 'Stop', hookEvent: 'Stop', content: ['Soft check'] } });

/** A home with one projects dir, a second account symlinked to it, and transcripts on both sides of the start. */
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-effort-trial-'));
  const repo = path.join(home, '.claude', 'projects', '-repo');
  fs.mkdirSync(path.join(repo, 'b1', 'subagents'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-team2'), { recursive: true });
  fs.symlinkSync(path.join(home, '.claude', 'projects'), path.join(home, '.claude-team2', 'projects'));
  const write = (name, lines) => fs.writeFileSync(path.join(repo, name), lines.join('\n') + '\n');
  // Before: an interactive lead at xhigh. Request m1 writes two records (thinking, then text); its larger usage counts once.
  write('b1.jsonl', [
    user('b1', 'u1', -10 * HOUR, 'fix the thing', { origin: { kind: 'human' } }),
    assistant('b1', 'm1', -10 * HOUR + 1000, 100),
    assistant('b1', 'm1', -10 * HOUR + 2000, 600),
    user('b1', 'u2', -10 * HOUR + 3000, [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]),
    assistant('b1', 'm2', -10 * HOUR + 4000, 500),
    user('b1', 'u3', -9 * HOUR, '<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }),
    nudge('b1', 'n1', -9 * HOUR + 1000),
    user('b1', 'u4', -8 * HOUR, 'and the other thing', { origin: { kind: 'human' } }),
    assistant('b1', 'm3', -8 * HOUR + 1000, 700),
  ]);
  // Before: a headless run (sdk-cli) with an old-style prompt that has no origin field.
  write('b2.jsonl', [
    JSON.stringify({ type: 'user', sessionId: 'b2', uuid: 'v1', timestamp: at(-5 * HOUR), entrypoint: 'sdk-cli', message: { role: 'user', content: 'You are a judge.' } }),
    assistant('b2', 'm4', -5 * HOUR + 1000, 900, { entrypoint: 'sdk-cli' }),
  ]);
  // After: an interactive lead at high, plus a Fable session that must not count.
  write('a1.jsonl', [
    user('a1', 'w1', 2 * HOUR, 'go', { origin: { kind: 'human' } }),
    assistant('a1', 'm5', 2 * HOUR + 1000, 200, { effort: 'high' }),
    assistant('a1', 'm6', 2 * HOUR + 2000, 400, { effort: 'high' }),
  ]);
  write('f1.jsonl', [user('f1', 'x1', 3 * HOUR, 'hi', { origin: { kind: 'human' } }), assistant('f1', 'm7', 3 * HOUR + 1000, 5000, { model: 'claude-fable-5-2' })]);
  // A sub-agent of b1, counted only with subagents: true.
  fs.writeFileSync(path.join(repo, 'b1', 'subagents', 'agent-1.jsonl'), assistant('b1', 'm8', -7 * HOUR, 9999, { sidechain: true }) + '\n');
  // A transcript that ended long before the window: skipped by mtime, never read.
  write('old.jsonl', [assistant('old', 'm9', -20 * DAY, 1)]);
  const old = new Date(START - 20 * DAY);
  fs.utimesSync(path.join(repo, 'old.jsonl'), old, old);
  return home;
}

test('windows: equal length on both sides, the time since the start capped at 14 days, or --days', () => {
  assert.equal(windows(START, START + 5 * HOUR).length, 5 * HOUR);
  assert.equal(windows(START, START + 30 * DAY).length, 14 * DAY);
  const w = windows(START, START + 30 * DAY, 3);
  assert.deepEqual(w.before, [START - 3 * DAY, START]);
  assert.deepEqual(w.after, [START, START + 3 * DAY]);
});

test('isTurn: typed prompts count; tool results, harness text and non-human origins do not', () => {
  assert.equal(isTurn({ message: { content: 'hello' } }), true);
  assert.equal(isTurn({ origin: { kind: 'human' }, message: { content: [{ type: 'text', text: 'hi' }, { type: 'image' }] } }), true);
  assert.equal(isTurn({ origin: { kind: 'peer' }, message: { content: 'from another session' } }), false);
  assert.equal(isTurn({ isMeta: true, message: { content: 'caveat' } }), false);
  assert.equal(isTurn({ message: { content: [{ type: 'tool_result', content: 'x' }] } }), false);
  assert.equal(isTurn({ message: { content: '<local-command-stdout></local-command-stdout>' } }), false);
  assert.equal(isTurn({ message: { content: 'This session is being continued from a previous conversation' } }), false);
});

test('compare: counts the model\'s main-loop requests once each, per side, across symlinked accounts', async () => {
  const home = fixture();
  const result = await compare({ home, trial: TRIAL, now: NOW, days: 1, failureLog: '', inbox: '' });
  const { before, after } = result;
  assert.equal(result.scanned.files, 4, 'b1, b2, a1, f1; the symlinked account and the old file add nothing');
  assert.equal(before.sessions, 2);
  assert.equal(before.interactiveSessions, 1);
  assert.equal(before.requests, 4, 'm1 counts once although it wrote two records');
  assert.equal(before.outputMedian, 600, 'outputs 600, 500, 700, 900; the first m1 record (100) is superseded');
  assert.equal(before.outputP90, 900);
  assert.equal(before.outputPerSession, 900, 'b1 1800 and b2 900');
  assert.equal(before.turnsPerSession, 1.5, 'b1 has two typed turns, b2 one prompt');
  assert.equal(before.nudgesPer100Turns, (100 * 1) / 3);
  assert.deepEqual(before.effort, { xhigh: 1 });
  assert.equal(after.sessions, 1, 'the Fable session does not count');
  assert.equal(after.requests, 2);
  assert.equal(after.outputPerSession, 600);
  assert.deepEqual(after.effort, { high: 1 });
});

test('compare: --interactive drops headless runs; --subagents adds sub-agent requests', async () => {
  const home = fixture();
  const interactive = await compare({ home, trial: TRIAL, now: NOW, days: 1, failureLog: '', inbox: '', interactive: true });
  assert.equal(interactive.before.sessions, 1);
  assert.equal(interactive.before.requests, 3);
  const withAgents = await compare({ home, trial: TRIAL, now: NOW, days: 1, failureLog: '', inbox: '', subagents: true });
  assert.equal(withAgents.scanned.files, 5);
  assert.equal(withAgents.before.requests, 5);
  assert.equal(withAgents.before.outputP90, 9999);
});

test('failureCounts: timed lines land by time; a bare date on the start day goes to neither side', () => {
  const win = windows(START, NOW, 2);
  const log = [
    '# Failure log',
    '2026-12-05T20:00Z | before, timed',
    '- 2026-12-05 | before, date only',
    '2026-12-06 | the start day, no time',
    '2026-12-06T23:30Z | after, timed',
    '## 2026-12-07 — after, a heading',
    '2026-11-01 | outside both windows',
    'not a dated line 2026-12-07',
  ].join('\n');
  assert.deepEqual(failureCounts(log, win), { before: 2, after: 2, startDay: 1 });
});

test('feedbackCounts: only complaints and concessions from counted sessions inside the window', () => {
  const win = windows(START, NOW, 1);
  const inbox = [
    { ts: at(-HOUR), session: 'b1', kind: 'complaint' },
    { ts: at(-HOUR), session: 'other', kind: 'complaint' },
    { ts: at(HOUR), session: 'a1', kind: 'concession' },
    { ts: at(HOUR), session: 'a1', kind: 'idea' },
    { ts: at(-5 * DAY), session: 'b1', kind: 'complaint' },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\nnot json\n';
  const counts = feedbackCounts(inbox, win, { before: new Set(['b1']), after: new Set(['a1']) });
  assert.deepEqual(counts, { before: { complaint: 1, concession: 0 }, after: { complaint: 0, concession: 1 } });
});

test('verdict: too early under two days, a watch line when a quality signal rises, quiet otherwise', () => {
  const side = overrides => ({ sessions: 20, outputMedian: 500, complaintsPerSession: 0.1, concessionsPerSession: 0.1, nudgesPer100Turns: 5, failuresPerDay: 4, ...overrides });
  const window = { start: new Date(START).toISOString(), lengthDays: 3, afterDays: 3 };
  assert.match(verdict({ window: { ...window, lengthDays: 0.5, afterDays: 0.5 }, before: side(), after: side() }), /^Too early: 12\.0 h of data per side; read again after 2026-12-08 17:22Z\.$/);
  assert.match(verdict({ window, before: side(), after: side({ sessions: 4 }) }), /^Too few sessions/);
  assert.equal(verdict({ window, before: side(), after: side({ outputMedian: 400 }) }), 'No quality signal rose more than 25%; output per request -20% (median).');
  assert.equal(verdict({ window, before: side(), after: side({ complaintsPerSession: 0.2, outputMedian: 400 }) }), 'Watch: complaints per session 0.10 -> 0.20; output per request -20% (median).');
});

test('CLI: prints the table and the read from a fixture home', () => {
  const home = fixture();
  const trialFile = path.join(home, 'trial.json');
  fs.writeFileSync(trialFile, JSON.stringify({ ...TRIAL, start: new Date(Date.now() - 6 * HOUR).toISOString() }));
  const result = spawnSync(process.execPath, [path.join(root, 'claude-home/nebi/effort-trial.mjs'), '--trial', trialFile], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Trial fixture-trial: claude-opus-5-5 main loops, effort xhigh -> high/m);
  assert.match(result.stdout, /^Read: Too early: 6\.0 h of data per side/m);
  const bad = spawnSync(process.execPath, [path.join(root, 'claude-home/nebi/effort-trial.mjs'), '--days', '0', '--trial', trialFile], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(bad.status, 2);
});

test('feedbackText: triaged lines count too, so a triage pass cannot empty the older side', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-'));
  fs.writeFileSync(path.join(dir, 'inbox.jsonl'), '{"kind":"complaint","id":"new"}\n');
  fs.writeFileSync(path.join(dir, 'triaged-2026-12-02.jsonl'), '{"kind":"complaint","id":"old"}\n');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'not a capture file');
  const text = feedbackText(dir);
  assert.match(text, /"id":"new"/);
  assert.match(text, /"id":"old"/);
  assert.doesNotMatch(text, /not a capture/);
  assert.equal(feedbackText(path.join(dir, 'missing')), '');
});
