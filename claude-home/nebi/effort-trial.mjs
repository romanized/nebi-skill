#!/usr/bin/env node
// effort-trial.mjs — before/after report for a settings trial, by default the
// one in ~/.agents/nebi/trials/effort-high-leads.json (Opus 5.5 leads moved from
// xhigh to high effort). It compares two equal windows on either side of the
// trial's start: as long as the time since the start, capped at 14 days, or
// --days N. Sources: main-session transcripts on every account (the projects
// dirs, deduplicated by realpath; sub-agents only with --subagents), the
// feedback inbox (complaints and concessions by session) and the failure log
// (dated lines). Only the chosen model's main-loop requests count (--model,
// default claude-opus-5-5). --interactive keeps only sessions Nebi typed in
// (entrypoint cli); headless `claude -p` runs (sdk-cli) are most main loops.
// Files are streamed and skipped by mtime when they end before the window, so
// it is cheap enough to run often.
// Usage: node effort-trial.mjs [--days N] [--interactive] [--subagents] [--model ID] [--trial FILE] [--json]
import { createReadStream, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { projectsDirs } from './skill-usage.mjs';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MAX_WINDOW = 14 * DAY;
const EARLY = 2 * DAY;
// A rise this large in a quality signal is worth a look; smaller moves are noise at these counts.
const WORSE = 0.25;

export const DEFAULT_TRIAL = path.join(homedir(), '.agents', 'nebi', 'trials', 'effort-high-leads.json');

// Prompts the harness writes into the user role: not turns Nebi typed.
const SYNTHETIC_PROMPT = /^(?:<task-notification|<local-command|<command-name>|<command-message|<system-reminder|\[Request interrupted|\[Image|This session is being continued)/;

/** Window edges: before = [start - length, start), after = [start, start + length). */
export function windows(start, now, days) {
  const length = days ? days * DAY : Math.min(Math.max(now - start, 0), MAX_WINDOW);
  return { start, length, before: [start - length, start], after: [start, start + length], now };
}

function side(win, t) {
  if (!Number.isFinite(t)) return null;
  if (t >= win.before[0] && t < win.before[1]) return 'before';
  if (t >= win.after[0] && t < win.after[1] && t <= win.now) return 'after';
  return null;
}

/** Main transcripts are <projects>/<project>/<session>.jsonl; sub-agents sit in <session>/subagents/. */
export function transcriptFiles(roots, since, subagents = false) {
  const files = [];
  const fresh = file => { try { return statSync(file).mtimeMs >= since; } catch { return false; } };
  for (const root of roots) {
    let projects;
    try { projects = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const project of projects.filter(entry => entry.isDirectory())) {
      const dir = path.join(root, project.name);
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && entry.name.endsWith('.jsonl') && fresh(full)) files.push(full);
        else if (subagents && entry.isDirectory()) {
          const sub = path.join(full, 'subagents');
          let agents = [];
          try { agents = readdirSync(sub).filter(name => name.endsWith('.jsonl')); } catch {}
          for (const name of agents) if (fresh(path.join(sub, name))) files.push(path.join(sub, name));
        }
      }
    }
  }
  return files;
}

function emptySide() {
  return { requests: new Map(), sessions: new Map() };
}

function session(acc, id) {
  if (!acc.sessions.has(id)) acc.sessions.set(id, { requests: 0, output: 0, input: 0, cacheRead: 0, cacheWrite: 0, turns: 0, nudges: 0, interactive: false });
  return acc.sessions.get(id);
}

function promptText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.some(part => part?.type === 'text')) {
    return content.find(part => part?.type === 'text').text ?? '';
  }
  return null;
}

/** True when a user record is a prompt someone typed, not a tool result or harness text. */
export function isTurn(record) {
  if (record.isMeta || record.isCompactSummary) return false;
  if (record.origin?.kind) return record.origin.kind === 'human';
  const text = promptText(record.message?.content);
  return typeof text === 'string' && text.trim() !== '' && !SYNTHETIC_PROMPT.test(text.trimStart());
}

const TIMESTAMP = /"timestamp":"([^"]+)"/;

/** Stream one transcript into the two sides. Records seen in an earlier file (forks, resumes) count once. */
export async function scanFile(file, win, state, options = {}) {
  const model = options.model ?? 'claude-opus-5-5';
  const lines = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    const assistant = line.includes('"type":"assistant"');
    const user = !assistant && line.includes('"type":"user"') && !line.includes('"type":"tool_result"');
    const nudge = !assistant && !user && line.includes('"hook_additional_context"') && line.includes('"hookEvent":"Stop"');
    if (!assistant && !user && !nudge) continue;
    const stamp = line.match(TIMESTAMP);
    const where = stamp && side(win, Date.parse(stamp[1]));
    if (!where) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record.sessionId || (record.isSidechain && !options.subagents)) continue;
    const acc = state[where];
    if (record.entrypoint === 'cli') session(acc, record.sessionId).interactive = true;
    if (record.type === 'assistant') {
      const message = record.message;
      if (!message?.id || typeof message.model !== 'string' || !message.model.startsWith(model)) continue;
      const output = Number(message.usage?.output_tokens) || 0;
      const seen = state.requestSide.get(message.id);
      if (seen) {
        // One request writes a record per content block; keep its largest usage figure.
        const previous = state[seen].requests.get(message.id);
        if (output > previous.output) {
          session(state[seen], previous.session).output += output - previous.output;
          previous.output = output;
        }
        continue;
      }
      state.requestSide.set(message.id, where);
      acc.requests.set(message.id, { output, session: record.sessionId, effort: record.effort ?? 'unrecorded' });
      const s = session(acc, record.sessionId);
      s.requests += 1;
      s.output += output;
      // Each billing class has its own price: an effort change moves turns, and every turn
      // re-reads the cached prefix, so output alone undercounts what a session costs.
      const usage = message.usage ?? {};
      s.input += Number(usage.input_tokens) || 0;
      s.cacheRead += Number(usage.cache_read_input_tokens) || 0;
      s.cacheWrite += Number(usage.cache_creation_input_tokens) || 0;
      continue;
    }
    if (record.uuid && state.seen.has(record.uuid)) continue;
    if (record.uuid) state.seen.add(record.uuid);
    if (record.type === 'user' && isTurn(record)) session(acc, record.sessionId).turns += 1;
    else if (record.type === 'attachment' && record.attachment?.hookEvent === 'Stop') session(acc, record.sessionId).nudges += 1;
  }
}

/** Dated failure-log lines inside each window. A date without a time on the start day goes to neither side. */
export function failureCounts(text, win) {
  const counts = { before: 0, after: 0, startDay: 0 };
  const startDay = new Date(win.start);
  const sameDay = d => d.getFullYear() === startDay.getFullYear() && d.getMonth() === startDay.getMonth() && d.getDate() === startDay.getDate();
  for (const line of String(text).split('\n')) {
    const m = line.match(/^(?:[-*]\s+|#+\s+)?(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2})?(Z)?)?/);
    if (!m) continue;
    let when;
    if (m[2]) when = new Date(`${m[1]}T${m[2]}${m[3] ? 'Z' : ''}`);
    else {
      when = new Date(`${m[1]}T12:00`);
      if (sameDay(when)) { counts.startDay += 1; continue; }
    }
    const where = side(win, when.getTime());
    if (where) counts[where] += 1;
  }
  return counts;
}

/** Inbox complaints and concessions whose session is one of the side's counted sessions. */
export function feedbackCounts(text, win, sessions) {
  const counts = { before: { complaint: 0, concession: 0 }, after: { complaint: 0, concession: 0 } };
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const where = side(win, Date.parse(entry.ts));
    if (!where || !(entry.kind in counts[where]) || !sessions[where].has(entry.session)) continue;
    counts[where][entry.kind] += 1;
  }
  return counts;
}

function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

/** Sessions that count on a side: the model answered there at least once (and, with --interactive, Nebi typed there). */
function countedSessions(acc, interactive) {
  return [...acc.sessions].filter(([, s]) => s.requests > 0 && (!interactive || s.interactive));
}

function summarize(acc, failures, feedback, days, interactive) {
  const counted = countedSessions(acc, interactive);
  const ids = new Set(counted.map(([id]) => id));
  const sessions = counted.map(([, s]) => s);
  const turns = sessions.reduce((sum, s) => sum + s.turns, 0);
  const requests = [...acc.requests.values()].filter(r => ids.has(r.session));
  const outputs = requests.map(r => r.output);
  const effort = new Map();
  for (const r of requests) effort.set(r.effort, (effort.get(r.effort) ?? 0) + 1);
  return {
    sessions: sessions.length,
    requests: outputs.length,
    effort: Object.fromEntries([...effort].sort((a, b) => b[1] - a[1]).map(([level, n]) => [level, n / requests.length])),
    outputMedian: quantile(outputs, 0.5),
    outputP90: quantile(outputs, 0.9),
    outputPerSession: quantile(sessions.map(s => s.output), 0.5),
    inputPerSession: quantile(sessions.map(s => s.input), 0.5),
    cacheReadPerSession: quantile(sessions.map(s => s.cacheRead), 0.5),
    cacheWritePerSession: quantile(sessions.map(s => s.cacheWrite), 0.5),
    turnsPerSession: sessions.length ? turns / sessions.length : null,
    interactiveSessions: sessions.filter(s => s.interactive).length,
    nudgesPer100Turns: turns ? (100 * sessions.reduce((sum, s) => sum + s.nudges, 0)) / turns : null,
    complaintsPerSession: sessions.length ? feedback.complaint / sessions.length : null,
    concessionsPerSession: sessions.length ? feedback.concession / sessions.length : null,
    failuresPerDay: days > 0 ? failures / days : null,
  };
}

/** Run the comparison. Every input can be overridden, which is how the tests feed fixtures. */
/**
 * Every captured line, triaged or not. Triage moves processed lines out of inbox.jsonl into
 * triaged-<date>.jsonl beside it, so reading the inbox alone makes the older side of a comparison
 * look complaint-free (the first report of this trial said 0.00 before, against 36 real complaints).
 */
export function feedbackText(dir) {
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort(); } catch { return ''; }
  return names.map(name => { try { return readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } }).join('\n');
}

export async function compare(options = {}) {
  const home = options.home ?? homedir();
  const trial = options.trial ?? JSON.parse(readFileSync(options.trialFile ?? DEFAULT_TRIAL, 'utf8'));
  const start = Date.parse(trial.start);
  if (!Number.isFinite(start)) throw new Error('The trial record has no readable start time.');
  const now = options.now ?? Date.now();
  const win = windows(start, now, options.days);
  const roots = options.roots ?? projectsDirs(home);
  const files = transcriptFiles(roots, win.before[0], options.subagents);
  const state = { before: emptySide(), after: emptySide(), requestSide: new Map(), seen: new Set() };
  const started = performance.now();
  let bytes = 0;
  for (const file of files) {
    try { bytes += statSync(file).size; } catch {}
    await scanFile(file, win, state, options);
  }
  const readText = file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
  const failures = failureCounts(options.failureLog ?? readText(path.join(home, '.claude', 'nebi', 'failure-log.md')), win);
  const counted = where => new Set(countedSessions(state[where], options.interactive).map(([id]) => id));
  const feedback = feedbackCounts(options.inbox ?? feedbackText(path.join(home, '.agents', 'nebi', 'feedback')), win, { before: counted('before'), after: counted('after') });
  const afterDays = Math.max(0, Math.min(now, win.after[1]) - start) / DAY;
  return {
    trial: trial.trial ?? 'trial',
    trialRecord: trial,
    model: options.model ?? 'claude-opus-5-5',
    subagents: Boolean(options.subagents),
    interactive: Boolean(options.interactive),
    window: { start: new Date(start).toISOString(), lengthDays: win.length / DAY, afterDays, before: win.before.map(t => new Date(t).toISOString()), after: win.after.map(t => new Date(t).toISOString()) },
    before: summarize(state.before, failures.before, feedback.before, win.length / DAY, options.interactive),
    after: summarize(state.after, failures.after, feedback.after, afterDays, options.interactive),
    failuresOnStartDay: failures.startDay,
    scanned: { files: files.length, bytes, ms: performance.now() - started },
  };
}

const change = (a, b) => (a && b !== null && a !== null ? (b - a) / a : null);
const pct = value => (value === null ? '' : `${value > 0 ? '+' : ''}${Math.round(value * 100)}%`);
const num = (value, digits = 0) => (value === null || value === undefined ? 'n/a' : value.toFixed(digits));
const mix = effort => Object.entries(effort).map(([level, share]) => `${level} ${Math.round(share * 100)}%`).join(', ') || 'n/a';

/** The one-line verdict. Under two days per side it only says when to look again. */
export function verdict(result) {
  const { before, after, window } = result;
  if (window.lengthDays * DAY < EARLY || window.afterDays * DAY < EARLY) {
    const ready = new Date(Date.parse(window.start) + EARLY).toISOString().slice(0, 16).replace('T', ' ');
    return `Too early: ${num(Math.min(window.lengthDays, window.afterDays) * 24, 1)} h of data per side; read again after ${ready}Z.`;
  }
  if (before.sessions < 10 || after.sessions < 10) return `Too few sessions to compare (${before.sessions} before, ${after.sessions} after).`;
  const worse = [
    ['complaints per session', before.complaintsPerSession, after.complaintsPerSession],
    ['concessions per session', before.concessionsPerSession, after.concessionsPerSession],
    ['Stop nudges per 100 turns', before.nudgesPer100Turns, after.nudgesPer100Turns],
    ['failure-log lines per day', before.failuresPerDay, after.failuresPerDay],
  ].filter(([, a, b]) => a !== null && b !== null && (a === 0 ? b > 0 : (b - a) / a > WORSE)).map(([name, a, b]) => `${name} ${num(a, 2)} -> ${num(b, 2)}`);
  const output = `output per request ${pct(change(before.outputMedian, after.outputMedian)) || 'unchanged'} (median)`;
  return worse.length ? `Watch: ${worse.join('; ')}; ${output}.` : `No quality signal rose more than ${WORSE * 100}%; ${output}.`;
}

export function render(result) {
  const { before: b, after: a, window: w, trialRecord: t } = result;
  const day = iso => iso.slice(0, 16).replace('T', ' ');
  const was = t.before?.effortLevel ?? '?';
  const now = t.after?.effortLevel ?? '?';
  const rows = [
    ['Sessions', b.sessions, a.sessions, change(b.sessions, a.sessions)],
    ['  of them interactive', b.interactiveSessions, a.interactiveSessions, change(b.interactiveSessions, a.interactiveSessions)],
    ['Requests', b.requests, a.requests, change(b.requests, a.requests)],
    ['Output tokens/request, median', num(b.outputMedian), num(a.outputMedian), change(b.outputMedian, a.outputMedian)],
    ['Output tokens/request, p90', num(b.outputP90), num(a.outputP90), change(b.outputP90, a.outputP90)],
    ['Output tokens/session, median', num(b.outputPerSession), num(a.outputPerSession), change(b.outputPerSession, a.outputPerSession)],
    ['Uncached input/session, median', num(b.inputPerSession), num(a.inputPerSession), change(b.inputPerSession, a.inputPerSession)],
    ['Cache reads/session, median', num(b.cacheReadPerSession), num(a.cacheReadPerSession), change(b.cacheReadPerSession, a.cacheReadPerSession)],
    ['Cache writes/session, median', num(b.cacheWritePerSession), num(a.cacheWritePerSession), change(b.cacheWritePerSession, a.cacheWritePerSession)],
    ['Turns/session, mean', num(b.turnsPerSession, 1), num(a.turnsPerSession, 1), change(b.turnsPerSession, a.turnsPerSession)],
    ['Stop nudges per 100 turns', num(b.nudgesPer100Turns, 1), num(a.nudgesPer100Turns, 1), change(b.nudgesPer100Turns, a.nudgesPer100Turns)],
    ['Complaints/session', num(b.complaintsPerSession, 2), num(a.complaintsPerSession, 2), change(b.complaintsPerSession, a.complaintsPerSession)],
    ['Concessions/session', num(b.concessionsPerSession, 2), num(a.concessionsPerSession, 2), change(b.concessionsPerSession, a.concessionsPerSession)],
    ['Failure-log lines/day (all sessions)', num(b.failuresPerDay, 1), num(a.failuresPerDay, 1), change(b.failuresPerDay, a.failuresPerDay)],
  ];
  const width = Math.max(...rows.map(r => r[0].length));
  const lines = [
    `Trial ${result.trial}: ${result.model} ${result.interactive ? 'interactive main loops' : 'main loops'}${result.subagents ? ' and sub-agents' : ''}, effort ${was} -> ${now} since ${day(w.start)}Z`,
    `Windows: before ${day(w.before[0])}Z..${day(w.before[1])}Z, after ${day(w.after[0])}Z..now (${num(w.lengthDays * 24, 1)} h each; after holds ${num(w.afterDays * 24, 1)} h)`,
    `${''.padEnd(width)}  ${'before'.padStart(9)}  ${'after'.padStart(9)}  change`,
    ...rows.map(([name, x, y, c]) => `${name.padEnd(width)}  ${String(x).padStart(9)}  ${String(y).padStart(9)}  ${pct(c)}`),
    `Effort recorded: before ${mix(b.effort)}; after ${mix(a.effort)}`,
  ];
  if (result.failuresOnStartDay) lines.push(`(${result.failuresOnStartDay} failure-log lines dated the start day without a time are in neither side.)`);
  lines.push(`Read: ${verdict(result)}`);
  lines.push(`Scan: ${result.scanned.files} transcripts, ${num(result.scanned.bytes / 1048576)} MB, ${num(result.scanned.ms / 1000, 1)} s.`);
  return lines.join('\n');
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  if (args.includes('--help')) {
    console.log('Usage: node effort-trial.mjs [--days N] [--interactive] [--subagents] [--model ID] [--trial FILE] [--json]');
    process.exit(0);
  }
  const days = value('--days') === undefined ? undefined : Number(value('--days'));
  if (days !== undefined && !(days > 0)) {
    console.error('--days needs a positive number.');
    process.exit(2);
  }
  try {
    const result = await compare({ days, interactive: args.includes('--interactive'), subagents: args.includes('--subagents'), model: value('--model'), trialFile: value('--trial') });
    console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : render(result));
  } catch (error) {
    console.error(`effort-trial: ${error.message}`);
    process.exit(1);
  }
}
