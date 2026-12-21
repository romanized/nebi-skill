#!/usr/bin/env node
// model-receipt.mjs — tells the lead when a sub-agent ran on another model than it asked for.
// Wired by deploy.mjs into PostToolUse (matcher Agent|Task|Workflow), UserPromptSubmit and Stop.
// The biggest failure class in nebi/failure-log.md was a model that ran without
// being the model named (a type's default, a
// workflow agent set to Mythos running Opus), and nobody was told. This hook
// stays silent while models match and adds one line per mismatch, once:
//   Model receipt: agent "V1 voice pack" was dispatched with model opus but runs claude-fable-5-2. ...
// - PostToolUse on Agent/Workflow records what the lead asked for in
//   ~/.claude/nebi/receipts/<session_id>.jsonl. An Agent launch whose result
//   already names the resolved model is judged on the spot.
// - Every one of the three events then reads the first assistant reply of each
//   new sub-agent transcript (<session>/subagents/, workflows/<runId>/ for a
//   workflow's agents) and compares its model. A background agent that has not
//   answered yet is checked at a later event. Settled agent ids go in
//   receipts/<session_id>.seen.json, so each mismatch is reported once.
// No model passed means the default builder (CLAUDE_CODE_SUBAGENT_MODEL); with
// none set there is no expectation and no receipt. A workflow script's
// expectation is the model of the agent() call whose label matches the agent's,
// else every model name the script spells out, plus that default when some
// call names none. Only the lead is told (a sub-agent's own tool calls
// are recorded, never answered). Fail-safe: any error → exit 0, no output.
// A workflow run's mismatch is one line however many of its agents answer later; a stop a
// hook already extended is left alone; a headless run's Stop receipt carries HEADLESS_NOTE.
// Set NEBI_MODEL_RECEIPT=off to silence it; eval runs and plugin side calls skip it.
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVAL_RUN, HARNESS, HEADLESS, HEADLESS_NOTE, NEBI_DIR, PLUGIN_SIDECALL, locked, safeSessionId } from './runtime.mjs';
import { agentCalls, maskScript } from './workflow-lint.mjs';

export const RECEIPT_DIR = path.join(NEBI_DIR, 'receipts');
const EVENTS = new Set(['PostToolUse', 'UserPromptSubmit', 'Stop']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
// A dispatch is checked for a day; receipt files older than a week are removed.
const CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// The first reply follows the prompt, which can be long: read at most this much of a transcript.
const HEAD_LIMIT = 2 * 1024 * 1024;
const CHUNK = 64 * 1024;
const MAX_SCRIPT_CHARS = 512 * 1024;
const FAMILY = /^(?:opus|sonnet|haiku|fable|mythos)$/;
const MODEL_NAME = /^(?:opus|sonnet|haiku|fable|mythos|claude-(?:opus|sonnet|haiku|fable|mythos)-[\w.-]+)(?:\[\w+\])?$/i;
const DEFAULT_BUILDER = () => process.env.CLAUDE_CODE_SUBAGENT_MODEL || null;

const norm = (model) => (typeof model === 'string' ? model.trim().toLowerCase().replace(/\[[^\]]*\]$/, '') : '');
// Only an alias or a full id carries an expectation; "inherit" or an unknown alias does not.
const names = (model) => FAMILY.test(norm(model)) || norm(model).startsWith('claude-');

/**
 * Whether a model that ran is the one asked for: an alias names a family
 * ("opus" holds claude-opus-5-6), a full id names itself, with or without its date suffix
 * (claude-opus-5 is not claude-opus-5-6). Null when the ask
 * carries no expectation ("inherit", an unknown alias, nothing).
 */
export function sameModel(asked, ran) {
  const a = norm(asked);
  const r = norm(ran);
  if (!a || !r || !names(a)) return null;
  return FAMILY.test(a) ? r.includes(`claude-${a}`) : r === a || r.startsWith(`${a}-20`);
}

/** The models a workflow script expects its agents to run, or null when it cannot say. */
export function scriptExpectation(src, fallback = DEFAULT_BUILDER()) {
  const named = maskScript(src).literals.map((text) => text.trim()).filter((text) => MODEL_NAME.test(text));
  const unnamed = agentCalls(src).some((call) => !call.readable || call.spread || call.model === null);
  if (unnamed && !fallback) return null;
  const expected = [...new Set([...named, ...(unnamed ? [fallback] : [])].map(norm))];
  return expected.length ? expected : null;
}

/**
 * Per-call expectations a workflow agent's label can pick out: each labelled
 * call's label pattern with its model (the default builder when it names none),
 * or model null when its options can change the model (a spread, a computed value).
 */
export function scriptLanes(src, fallback = DEFAULT_BUILDER()) {
  return agentCalls(src).filter((call) => call.label).map((call) => {
    const unnamed = !call.keys.has('model');
    const model = call.spread || (!unnamed && call.model === null) ? null : unnamed ? fallback : call.model;
    return { label: call.label, model: model ? norm(model) : null };
  });
}

/** What one workflow agent was asked to run: its own call's model when its label names it, else the script's set. */
function laneExpectation(rec, label) {
  const lanes = (rec.lanes ?? []).filter((lane) => { try { return new RegExp(lane.label).test(label); } catch { return false; } });
  return lanes.length && lanes.every((lane) => lane.model) ? [...new Set(lanes.map((lane) => lane.model))] : rec.expected;
}

/** Model of the first real assistant reply in a transcript, or null before it exists. */
export function firstModel(file) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const chunk = Buffer.alloc(CHUNK);
    let pending = '';
    for (let pos = 0; pos < HEAD_LIMIT;) {
      const read = readSync(fd, chunk, 0, CHUNK, pos);
      if (!read) break;
      pos += read;
      pending += chunk.toString('utf8', 0, read);
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.includes('"assistant"')) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const model = entry?.message?.model;
        if (entry?.type === 'assistant' && typeof model === 'string' && model && !model.startsWith('<')) return model;
      }
    }
    return null;
  } finally { closeSync(fd); }
}

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const quote = (text, max = 60) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const TELL = 'Tell Nebi which model ran.';

function askedText(rec) {
  return rec.asked ? `model ${rec.asked}` : `no model (default ${rec.expected})`;
}

function agentLine(rec, ran, verb = 'ran') {
  const name = rec.label ? `"${quote(rec.label)}"` : rec.agentId;
  return `Model receipt: agent ${name} was dispatched with ${askedText(rec)} but ${verb} ${ran}. ${TELL}`;
}

function workflowLine(rec, ran, expected, labels) {
  const unique = [...new Set(labels)];
  const shown = unique.slice(0, 4).map((label) => quote(label, 30)).join(', ') + (unique.length > 4 ? ', …' : '');
  const count = labels.length === 1 ? '1 agent' : `${labels.length} agents`;
  return `Model receipt: workflow ${rec.name ? `${quote(rec.name, 40)} ` : ''}(${rec.runId}): ${count} ran ${ran} (${shown}), ` +
    `but its script asks for ${expected.join(' or ')}. ${TELL}`;
}

/** The session's transcript folder (<project>/<session_id>), from the lead's or a sub-agent's transcript path. */
function sessionDir(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.endsWith('.jsonl')) return null;
  const cut = transcriptPath.indexOf(`${path.sep}subagents${path.sep}`);
  return cut >= 0 ? transcriptPath.slice(0, cut) : transcriptPath.slice(0, -'.jsonl'.length);
}

/** Text of a tool result that is a string or a content array, for older result shapes. */
function resultText(response) {
  if (typeof response === 'string') return response;
  const content = Array.isArray(response) ? response : response?.content;
  return Array.isArray(content) ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n') : '';
}

/** What the lead asked of one Agent or Workflow call, or null when nothing can be checked. */
export function dispatchRecord(input) {
  const tool = input.tool_name;
  const args = input.tool_input ?? {};
  const response = input.tool_response;
  const at = Date.now();
  if (AGENT_TOOLS.has(tool)) {
    if (args.fork === true || args.subagent_type === 'fork') return null; // a fork runs its parent's model
    const asked = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null;
    const expected = asked ?? DEFAULT_BUILDER();
    const agentId = response?.agentId ?? resultText(response).match(/agentId: (\w+)/)?.[1];
    if (!names(expected) || typeof agentId !== 'string') return null;
    return {
      kind: 'agent', at, agentId, asked, expected,
      label: typeof args.description === 'string' ? args.description : '',
      resolved: typeof response?.resolvedModel === 'string' ? response.resolvedModel : null,
    };
  }
  if (tool !== 'Workflow') return null;
  const text = resultText(response);
  const runId = response?.runId ?? text.match(/\b(wf_[\w-]+)/)?.[1];
  if (typeof runId !== 'string') return null;
  const scriptFile = [response?.scriptPath, args.scriptPath].find((file) => typeof file === 'string' && file);
  let src = typeof args.script === 'string' ? args.script : null;
  if (src === null && scriptFile) src = readFileSync(scriptFile, 'utf8');
  if (!src || src.length > MAX_SCRIPT_CHARS) return null;
  const expected = scriptExpectation(src);
  if (!expected) return null;
  const transcriptDir = typeof response?.transcriptDir === 'string' ? response.transcriptDir : null;
  const name = response?.workflowName ?? args.name ?? src.match(/\bname:\s*(['"`])([\w .:-]+)\1/)?.[2] ?? '';
  return { kind: 'workflow', at, runId, expected, lanes: scriptLanes(src), transcriptDir, name };
}

/** Lines for sub-agents that answered since the last check; marks each settled one in `seen`. */
export function settle(records, dir, seen, now = Date.now()) {
  const lines = [];
  for (const rec of records) {
    if (!rec || now - rec.at > CHECK_WINDOW_MS) continue;
    if (rec.kind === 'agent') {
      if (seen[rec.agentId]) continue;
      const file = path.join(dir, 'subagents', `agent-${rec.agentId}.jsonl`);
      const ran = firstModel(file);
      if (!ran) continue;
      seen[rec.agentId] = 1;
      // A built-in helper type (web-fetch) picks its own model when none is passed.
      const meta = rec.asked ? null : readJson(file.replace(/\.jsonl$/, '.meta.json'));
      if (meta?.isBuiltIn && meta.agentType !== 'general-purpose') continue;
      if (sameModel(rec.expected, ran) === false) lines.push(agentLine(rec, ran));
    } else if (rec.kind === 'workflow') {
      const runDir = rec.transcriptDir ?? path.join(dir, 'subagents', 'workflows', rec.runId);
      let files;
      try { files = readdirSync(runDir); } catch { continue; }
      const off = new Map(); // "ran|expected" → the agents that ran a model their call did not ask for
      for (const file of files) {
        const id = file.match(/^agent-(\w+)\.jsonl$/)?.[1];
        if (!id || seen[id]) continue;
        const ran = firstModel(path.join(runDir, file));
        if (!ran) continue;
        seen[id] = 1;
        const label = readJson(path.join(runDir, `agent-${id}.meta.json`))?.description || id;
        const expected = laneExpectation(rec, label);
        if (expected.some((model) => sameModel(model, ran) !== false)) continue;
        const key = `${ran}|${expected.join(' or ')}`;
        off.set(key, { ran, expected, labels: [...(off.get(key)?.labels ?? []), label] });
      }
      for (const [key, { ran, expected, labels }] of off) {
        // One line per run and mismatch: agents that answer later repeat it, they are no news.
        const told = `${rec.runId}|${key}`;
        if (seen[told]) continue;
        seen[told] = 1;
        lines.push(workflowLine(rec, ran, expected, labels));
      }
    }
  }
  return lines;
}

function readRecords(file) {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
}

function prune() {
  const now = Date.now();
  for (const name of readdirSync(RECEIPT_DIR)) {
    const file = path.join(RECEIPT_DIR, name);
    try { if (now - statSync(file).mtimeMs > KEEP_MS) rmSync(file, { force: true }); } catch { /* raced */ }
  }
}

function main() {
  if (HARNESS !== 'claude' || EVAL_RUN || PLUGIN_SIDECALL || process.env.NEBI_MODEL_RECEIPT === 'off') return;
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  const event = input?.hook_event_name;
  if (!EVENTS.has(event) || typeof input.session_id !== 'string' || !input.session_id) return;
  const sid = safeSessionId(input.session_id);
  const recordsFile = path.join(RECEIPT_DIR, `${sid}.jsonl`);
  const seenFile = path.join(RECEIPT_DIR, `${sid}.seen.json`);

  const fresh = event === 'PostToolUse' ? dispatchRecord(input) : null;
  if (fresh) {
    const first = !existsSync(recordsFile);
    mkdirSync(RECEIPT_DIR, { recursive: true });
    appendFileSync(recordsFile, JSON.stringify(fresh) + '\n', 'utf8');
    if (first) prune();
  }
  if (input.agent_id || !existsSync(recordsFile)) return; // only the lead is told
  // A stop that a hook already extended ends here: a receipt never keeps a turn open twice.
  // What is unsettled is told at the next prompt, launch or stop.
  if (event === 'Stop' && input.stop_hook_active === true) return;
  const dir = sessionDir(input.transcript_path);
  if (!dir) return;

  const lines = locked(seenFile, () => {
    const seen = readJson(seenFile) ?? {};
    const before = JSON.stringify(seen);
    const out = [];
    // A launch result that already names another model is reported now, not when the agent first answers.
    if (fresh?.kind === 'agent' && fresh.asked && fresh.resolved && sameModel(fresh.asked, fresh.resolved) === false) {
      seen[fresh.agentId] = 1;
      out.push(agentLine(fresh, fresh.resolved, 'runs'));
    }
    out.push(...settle(readRecords(recordsFile), dir, seen));
    if (JSON.stringify(seen) !== before) writeFileSync(seenFile, JSON.stringify(seen), 'utf8');
    return out;
  });
  if (!lines.length) return;
  // At Stop the lead answers with a new last message; a headless caller must still get its answer.
  const context = lines.join('\n') + (event === 'Stop' && HEADLESS ? HEADLESS_NOTE : '');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) + '\n');
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try { main(); } catch { /* fail-safe: a receipt must never block a tool, a prompt or a stop */ }
  process.exit(0);
}
