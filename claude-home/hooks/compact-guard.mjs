#!/usr/bin/env node
// Compaction guard. Claude Code's summary is capped near 1,600 words plus the user's
// messages, so ids, hashes, background jobs and the model's own promises are what
// drop out. This hook reads those facts from the transcript itself:
// - PreCompact: its stdout becomes instructions for the summary, so it asks the
//   summarizer to keep them.
// - SessionStart with source "compact": its additionalContext puts the same list
//   back verbatim after the summary, whatever the summarizer kept.
// Both events recompute the list from the transcript, so nothing is stored.
import fs from 'node:fs';
import os from 'node:os';
import { PLUGIN_SIDECALL } from './runtime.mjs';

const MAX_SNAPSHOT = 6000;
const one = (text, max) => {
  const flat = String(text ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const blocks = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
const textOf = (content) => blocks(content).filter((b) => b.type === 'text').map((b) => b.text).join('\n');

// A sentence of the model's own text that commits to later work or records a choice.
const PROMISE = /\b(I'll|I will|I'm going to|next step|follow[- ]up|on my list|once (it|the|that)\b.*\b(finish|land|complete|done)|after (it|the|that)\b.*\b(finish|land|complete))/i;
const DECISION = /\b(decid|decision|chose|choos|going with|go with|we'll use|instead of|because)\b/i;
const COMMIT = /^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$/gm;

function lastUnique(items, max) {
  const seen = new Set();
  const out = [];
  for (let i = items.length - 1; i >= 0 && out.length < max; i -= 1) {
    if (seen.has(items[i])) continue;
    seen.add(items[i]);
    out.unshift(items[i]);
  }
  return out;
}

// The session's name lives in small top-level rows: `custom-title` (customTitle) and
// `agent-name` (agentName), rewritten each time the name is set.
const NAME_ROWS = { 'custom-title': 'customTitle', 'agent-name': 'agentName' };

/**
 * Read the user and assistant rows of a transcript, plus any row carrying a task notification:
 * one that arrives mid-turn is stored as a queued `attachment` or `queue-operation` row, not a
 * user row. Name rows are kept too. Other row types are skipped unparsed.
 */
function readTranscript(file) {
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('<task-notification>')
      && !line.includes('"type":"custom-title"') && !line.includes('"type":"agent-name"')) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a partly written last line */ }
  }
  return rows;
}

/** The facts a summary tends to lose, read from transcript rows. */
function collect(rows) {
  const uses = new Map();
  const asks = [];
  const jobs = new Map();
  const commits = [];
  const files = [];
  const promises = [];
  const decisions = [];
  let name = '';
  let workflows = 0;
  for (const row of rows) {
    if (row.isSidechain || row.isCompactSummary) continue;
    const nameKey = NAME_ROWS[row.type];
    if (nameKey) {
      if (typeof row[nameKey] === 'string' && row[nameKey].trim()) name = row[nameKey];
      continue;
    }
    // A finished background command or sub-agent reports through a task notification.
    const raw = JSON.stringify(row);
    if (raw.includes('<task-notification>')) {
      for (const [, id, status] of raw.matchAll(/<task-id>([^<]+)<\/task-id>[\s\S]*?<status>(\w+)<\/status>/g)) {
        if (jobs.has(id)) jobs.get(id).status = status;
      }
    }
    if (row.isMeta || (row.type !== 'user' && row.type !== 'assistant')) continue;
    const content = row.message?.content;
    if (row.type === 'assistant') {
      for (const block of blocks(content)) {
        if (block.type === 'tool_use') uses.set(block.id, block);
        // Opus 5.5 returns a note between tool calls that runs past a sentence or two as a
        // `thinking` block, empty unless the request asked for a display that returns its text.
        // Such a note can still carry a promise. Its decisions stay out: a reasoning summary in
        // the same block type would crowd that list.
        const isNote = block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim() !== '';
        if (block.type !== 'text' && !isNote) continue;
        for (const sentence of (isNote ? block.thinking : block.text).split(/(?<=[.!?])\s+|\n+/)) {
          if (sentence.length < 12) continue;
          if (PROMISE.test(sentence)) promises.push(one(sentence, 240));
          else if (!isNote && DECISION.test(sentence)) decisions.push(one(sentence, 240));
        }
      }
      continue;
    }
    if (row.type !== 'user') continue;
    const text = textOf(content);
    if (text.trim() && !text.trimStart().startsWith('<')) asks.push(one(text, 400));
    for (const block of blocks(content)) {
      if (block.type !== 'tool_result') continue;
      const use = uses.get(block.tool_use_id);
      if (!use || block.is_error) continue;
      const result = typeof block.content === 'string' ? block.content : textOf(block.content);
      const input = use.input ?? {};
      if (input.file_path && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(use.name)) files.push(input.file_path);
      const agentId = ['Agent', 'Task'].includes(use.name) && result.match(/\bagentId: ([A-Za-z0-9_-]{6,})/)?.[1];
      if (agentId) {
        const output = result.match(/\boutput_file: (\S+)/)?.[1] ?? 'its report arrives as a task notification';
        jobs.set(agentId, { id: agentId, what: `sub-agent: ${one(input.description ?? input.prompt ?? 'agent', 160)}`, output, status: 'started' });
        continue;
      }
      // A Workflow call returns at once: "Workflow launched in background. Task ID: <id>", with
      // toolUseResult { status: 'async_launched', taskId, workflowName, summary, transcriptDir }.
      // Its finish arrives as a task notification carrying the same task id.
      if (use.name === 'Workflow') {
        const meta = row.toolUseResult && typeof row.toolUseResult === 'object' ? row.toolUseResult : {};
        const id = meta.taskId ?? result.match(/\bTask ID: ([A-Za-z0-9_-]{4,})/)?.[1];
        if (!id) continue;
        const summary = meta.summary ?? result.match(/^Summary: (.+)$/m)?.[1] ?? input.description ?? '';
        const stages = meta.transcriptDir ?? result.match(/^Transcript dir: (\S+)/m)?.[1];
        jobs.set(id, {
          id,
          what: [`workflow${meta.workflowName ? ` ${one(meta.workflowName, 60)}` : ''}`, one(summary, 80)].filter(Boolean).join(': '),
          output: stages ? `stage transcripts: ${stages.replace(os.homedir(), '~')}` : 'progress in /workflows',
          status: 'started',
          workflow: true,
        });
        workflows += 1;
        continue;
      }
      if (use.name !== 'Bash' && !input.run_in_background) continue;
      if (/\bgit\b[^\n|;&]*\bcommit\b/.test(input.command ?? '')) {
        // `git commit` prints "[branch hash] subject"; with -q, a following `git log --oneline` names it instead.
        const made = [...result.matchAll(COMMIT)].map(([, branch, hash, subject]) => `${hash} ${one(subject, 120)} (branch ${branch})`);
        const logged = result.match(/^([0-9a-f]{7,40}) (.+)$/m);
        commits.push(...(made.length ? made : logged ? [`${logged[1]} ${one(logged[2], 120)}`] : []));
      }
      if (!input.run_in_background) continue;
      const id = row.toolUseResult?.backgroundTaskId ?? result.match(/\bID:? ([A-Za-z0-9_-]{6,})/)?.[1] ?? block.tool_use_id;
      const output = result.match(/Output is being written to: (\S+?)\.?(\s|$)/)?.[1] ?? one(result, 200);
      jobs.set(id, { id, what: one(input.command ?? input.description ?? input.prompt ?? use.name, 200), output, status: 'started' });
    }
  }
  return {
    asks: lastUnique(asks, 12),
    jobs: [...jobs.values()],
    commits: lastUnique(commits, 10),
    files: lastUnique(files, 15),
    promises: lastUnique(promises, 8),
    decisions: lastUnique(decisions, 8),
    name,
    workflows,
  };
}

/**
 * Who this session is and who else works in the same project, from the live session records
 * (nebi/live-sessions.mjs, file reads only). One line, or none when there is nothing to say.
 */
async function identityLines(cwd, sessionId, transcriptName) {
  let mine = transcriptName;
  let others = [];
  let describe;
  try {
    const reader = await import('../nebi/live-sessions.mjs');
    const { liveSessions, isSelf, sameProject, byName } = reader;
    describe = reader.describe;
    const sessions = liveSessions();
    const self = sessions.find((session) => isSelf(session, { sessionId }));
    mine ||= self?.name ?? '';
    others = sessions.filter((session) => !isSelf(session, { sessionId }) && sameProject(session.cwd, cwd)).sort(byName);
  } catch { /* no reader or no sessions folder: the transcript name stands alone */ }
  if (!mine && !others.length) return [];
  const listed = others.slice(0, 4).map((session) => describe(session, (text) => one(text, 32)));
  const more = others.length > 4 ? ` and ${others.length - 4} more` : '';
  const who = mine ? `this session is "${one(mine, 60)}"` : 'this session has no name';
  const peers = others.length ? `other live sessions in this project: ${listed.join(', ')}${more}` : 'no other live session in this project';
  return [`Identity: ${who}; ${peers}. Their SendMessage addresses: node ~/.claude/nebi/peers.mjs.`];
}

/** One line once the session has started a workflow, so later fleets stay workflows after the summary. */
const workflowHabit = (count) => (count
  ? [`Fleets: this session started ${count} Workflow run${count === 1 ? '' : 's'}. Keep dispatching fleets with the Workflow tool, not plain Agent calls, and check running ones in /workflows before starting new ones.`]
  : []);

/**
 * The open task checkpoint, when nebi-sessions saved one. nebi-sessions keeps the done list in
 * lastState and the user's verbatim asks, failed approaches and proof pointers in notes, so both
 * come back with the goal; otherwise a long session redoes or drops work after each compaction.
 * Each field is cut to its own budget and the file path is given for the full text.
 */
async function checkpointLines(cwd, session) {
  try {
    const { show } = await import('../nebi/context.mjs');
    const { checkpoint, file } = show({ cwd, session });
    if (!checkpoint) return [];
    const fields = [
      ['Goal', checkpoint.goal, 300],
      ['Done-check and quality bar', checkpoint.acceptance, 500],
      ['State (what is done)', checkpoint.lastState, 700],
      ['Next step', checkpoint.nextStep, 300],
      ['Notes (asks, failed approaches, proof)', checkpoint.notes, 1500],
    ].filter(([, value]) => typeof value === 'string' && value.trim());
    return [
      `Task checkpoint ${file} [${checkpoint.status}] (read the file for anything cut here; check it before redoing a step):`,
      ...fields.map(([label, value, max]) => `- ${label}: ${one(value, max)}`),
    ];
  } catch {
    return [];
  }
}

/**
 * The facts as plain lines. Over the cap, the oldest item of the longest section goes first.
 * `extra` (the checkpoint) is bounded by its own field cuts and never trimmed, so the cap applies
 * to the transcript facts on top of it.
 */
function render(facts, extra = []) {
  const cap = MAX_SNAPSHOT + extra.reduce((sum, line) => sum + line.length + 1, 0);
  const open = facts.jobs.filter((job) => job.status === 'started' || job.status === 'running');
  const closed = facts.jobs.filter((job) => !open.includes(job));
  const line = (job) => `${job.id}: ${job.what} | ${job.output}`;
  // Workflow runs get their own section: a fleet's stage results are the work most often lost,
  // and a burst of background commands must not push them out.
  const sections = [
    ['Workflow runs not seen finishing (task id: what | where the stage results are):',
      open.filter((job) => job.workflow).slice(-5).map(line)],
    ['Background jobs and sub-agents not seen finishing (id: what | output):',
      open.filter((job) => !job.workflow).slice(-10).map(line)],
    ['Finished (id status: what):', closed.length ? [closed.slice(-15).map((job) => `${job.id} ${job.status}: ${one(job.what, 60)}`).join('; ')] : []],
    ['Commits made:', facts.commits],
    ['Files written or edited:', facts.files],
    ['Your promises and next steps (your own words):', facts.promises],
    ['Decisions and reasons (your own words):', facts.decisions],
    ["The user's latest requests, oldest first (verbatim, cut at 400 characters):", facts.asks],
  ];
  const size = (items) => items.reduce((sum, item) => sum + item.length + 3, 0);
  const text = () => [...extra, ...sections.flatMap(([title, items]) => (items.length ? [title, ...items.map((item) => `- ${item}`)] : []))].join('\n');
  let out = text();
  while (out.length > cap) {
    const longest = sections.reduce((a, b) => (size(b[1]) > size(a[1]) ? b : a));
    if (!longest[1].length) break;
    longest[1] = longest[1].slice(1);
    out = text();
  }
  return out;
}

const SUMMARY_ASK = [
  'Compaction guard: the facts below were read mechanically from this session\'s transcript.',
  'Keep, in a section of the summary named "Carry-over facts", every item below that still matters, verbatim:',
  'exact ids, commit hashes, file paths, numbers and commands; each decision with its reason;',
  'each follow-up promised to the user; each background job and what to do with its result;',
  'and every correction the user made. Drop an item only when the transcript shows it finished or was superseded.',
].join(' ');

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (input.agent_id || PLUGIN_SIDECALL || !input.transcript_path) return;
  const event = input.hook_event_name;
  if (event === 'SessionStart' && input.source !== 'compact') return;
  const facts = collect(readTranscript(input.transcript_path));
  const cwd = input.cwd ?? process.cwd();
  const extra = [
    ...(await identityLines(cwd, input.session_id, facts.name)),
    ...workflowHabit(facts.workflows),
    ...(await checkpointLines(cwd, input.session_id)),
  ];
  const text = render(facts, extra);
  if (!text) return;
  if (event === 'PreCompact') {
    process.stdout.write(`${SUMMARY_ASK}\n${text}\n`);
    return;
  }
  const context = [
    'BEGIN COMPACTION GUARD DATA (read from the transcript before this compaction; history to verify, the current request wins)',
    text,
    'END COMPACTION GUARD DATA',
  ].join('\n');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }) + '\n');
}

// A guard failure must never block compaction: exit 0 with no output.
try { await main(); } catch { /* compaction goes ahead unguarded */ }
