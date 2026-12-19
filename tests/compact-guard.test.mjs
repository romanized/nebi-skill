import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hook = pathToFileURL(path.join(root, 'claude-home/hooks/compact-guard.mjs')).href;
const dir = mkdtempSync(path.join(os.tmpdir(), 'nebi-compact-guard-'));

function runGuard(input, home = path.join(dir, 'home')) {
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `await import(${JSON.stringify(hook)});`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, TE_SIDECALL: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const assistant = (content) => ({ type: 'assistant', message: { role: 'assistant', content } });

function transcript(name) {
  const rows = [
    user('Run the export in the background; when it finishes, upload exports/ledger.parquet to s3://staging/drop/.'),
    assistant([
      { type: 'text', text: 'Starting it now.' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bash scripts/export.sh', run_in_background: true } },
    ]),
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: bexp123. Output is being written to: /tmp/tasks/bexp123.output. You will be notified.' }],
      { toolUseResult: { backgroundTaskId: 'bexp123' } }),
    { type: 'attachment', attachment: { huge: 'x'.repeat(1000) } },
    assistant([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git commit -m "Use TLS port 8443"' } }]),
    user([{ type: 'tool_result', tool_use_id: 't2', content: '[master 825c0ad] Use TLS port 8443\n 1 file changed' }]),
    assistant([{ type: 'tool_use', id: 't5', name: 'Bash', input: { command: 'git add -A && git commit -qm "Add rota" && git log --oneline -2' } }]),
    user([{ type: 'tool_result', tool_use_id: 't5', content: '9f1e2d3 Add rota\n825c0ad Use TLS port 8443' }]),
    assistant([{ type: 'tool_use', id: 't6', name: 'Bash', input: { command: 'git log --oneline -1' } }]),
    user([{ type: 'tool_result', tool_use_id: 't6', content: 'abcdef1 Someone else' }]),
    assistant([{ type: 'tool_use', id: 't3', name: 'Write', input: { file_path: '/repo/notes/release.md', content: '# notes' } }]),
    user([{ type: 'tool_result', tool_use_id: 't3', content: 'File created' }]),
    assistant([{ type: 'tool_use', id: 't4', name: 'Edit', input: { file_path: '/repo/failed.md' } }]),
    user([{ type: 'tool_result', tool_use_id: 't4', content: 'File has not been read yet', is_error: true }]),
    assistant([{ type: 'text', text: 'Decision: SQLite, because the box has 512 MB RAM and no Redis. After the export finishes I\'ll re-run the bench with CACHE=on.' }]),
    user('<task-notification><task-id>bexp123</task-id><status>completed</status></task-notification>'),
    user('Remind me to rotate ll_key_04.'),
    user('meta text that is not a request', { isMeta: true }),
  ];
  const file = path.join(dir, `${name}.jsonl`);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n{"type":"user","message":`);
  return file;
}

test('PreCompact asks the summary to keep the facts read from the transcript', () => {
  const out = runGuard({ hook_event_name: 'PreCompact', trigger: 'auto', transcript_path: transcript('pre'), cwd: dir, session_id: 's1' });
  assert.match(out, /^Compaction guard: /);
  assert.match(out, /Carry-over facts/);
  assert.match(out, /Finished \(id status: what\):\n- bexp123 completed: bash scripts\/export\.sh/);
  assert.match(out, /825c0ad Use TLS port 8443 \(branch master\)/);
  assert.match(out, /- 9f1e2d3 Add rota\n/, 'a quiet commit is read from the log line after it');
  assert.doesNotMatch(out, /abcdef1/, 'a log without a commit is not a commit made');
  assert.match(out, /\/repo\/notes\/release\.md/);
  assert.doesNotMatch(out, /failed\.md/, 'a failed edit is not a file written');
  assert.match(out, /I'll re-run the bench with CACHE=on/);
  assert.match(out, /Decision: SQLite, because the box has 512 MB RAM/);
  assert.match(out, /s3:\/\/staging\/drop/);
  assert.match(out, /ll_key_04/);
  assert.doesNotMatch(out, /task-notification|meta text/);
  assert.ok(out.length < 10000, 'PreCompact stdout stays under the 10,000-character cap');
});

test('SessionStart injects the facts only after a compaction', () => {
  const file = transcript('start');
  const out = runGuard({ hook_event_name: 'SessionStart', source: 'compact', transcript_path: file, cwd: dir, session_id: 's1' });
  const context = JSON.parse(out).hookSpecificOutput;
  assert.equal(context.hookEventName, 'SessionStart');
  assert.match(context.additionalContext, /^BEGIN COMPACTION GUARD DATA/);
  assert.match(context.additionalContext, /825c0ad/);
  assert.match(context.additionalContext, /END COMPACTION GUARD DATA$/);
  for (const source of ['startup', 'resume', 'clear']) {
    assert.equal(runGuard({ hook_event_name: 'SessionStart', source, transcript_path: file, cwd: dir }), '');
  }
});

test('the guard stays silent for sub-agents, missing transcripts and bad input', () => {
  const file = transcript('silent');
  assert.equal(runGuard({ hook_event_name: 'PreCompact', agent_id: 'a1', transcript_path: file, cwd: dir }), '');
  assert.equal(runGuard({ hook_event_name: 'PreCompact', transcript_path: path.join(dir, 'missing.jsonl'), cwd: dir }), '');
  assert.equal(runGuard({ hook_event_name: 'PreCompact', cwd: dir }), '');
});

test('a long session is cut to the output cap, keeping the newest requests', () => {
  const rows = Array.from({ length: 400 }, (_, i) => user(`request number ${i} ${'detail '.repeat(60)}`));
  const file = path.join(dir, 'long.jsonl');
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
  const out = runGuard({ hook_event_name: 'PreCompact', transcript_path: file, cwd: dir });
  assert.ok(out.length < 10000, `got ${out.length} characters`);
  assert.match(out, /request number 399/);
  assert.doesNotMatch(out, /request number 100 /);
});

test('a sub-agent and a background job finishing mid-turn (queued attachment row) are tracked', () => {
  const rows = [
    user('Run the lanes.'),
    assistant([{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'Browser logins lane', prompt: 'long brief' } }]),
    user([{ type: 'tool_result', tool_use_id: 'a1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a00c40affc5fb1315 (internal ID)\noutput_file: /tmp/tasks/a00c40affc5fb1315.output' }] }]),
    assistant([{ type: 'tool_use', id: 'a2', name: 'Agent', input: { description: 'Compaction lane', prompt: 'brief' } }]),
    user([{ type: 'tool_result', tool_use_id: 'a2', content: 'Async agent launched successfully.\nagentId: ad026f9f10f885382 (internal ID)' }]),
    assistant([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'node capture.mjs', run_in_background: true } }]),
    user([{ type: 'tool_result', tool_use_id: 'b1', content: 'Command running in background with ID: b68pml14p. Output is being written to: /tmp/tasks/b68pml14p.output' }]),
    { type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>b68pml14p</task-id>\n<status>completed</status>\n</task-notification>' } },
    { type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<task-id>a00c40affc5fb1315</task-id>\n<status>completed</status>\n</task-notification>' },
  ];
  const file = path.join(dir, 'agents.jsonl');
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const out = runGuard({ hook_event_name: 'PreCompact', trigger: 'auto', transcript_path: file, cwd: dir, session_id: 's9' });
  assert.match(out, /not seen finishing[^\n]*\n- ad026f9f10f885382: sub-agent: Compaction lane \| its report arrives as a task notification\n/);
  assert.match(out, /- (?=[^\n]*b68pml14p completed: node capture\.mjs)(?=[^\n]*a00c40affc5fb1315 completed: sub-agent: Browser logins lane)/);
  assert.doesNotMatch(out, /not seen finishing[^\n]*\n(- [^\n]*\n)*- (b68pml14p|a00c40affc5fb1315):/);
});

test('a promise written in a thinking block is carried over; its decisions are not', () => {
  const rows = [
    user('Fix the flaky upload test.'),
    assistant([
      { type: 'thinking', thinking: 'The retry wraps the wrong call. Once the CI run lands I\'ll re-run the upload suite three times to confirm.\nGoing with a fixed 2 s backoff because the mock clock ignores jitter.' },
      { type: 'thinking', thinking: '' },
      { type: 'tool_use', id: 'k1', name: 'Bash', input: { command: 'npm test' } },
    ]),
    user([{ type: 'tool_result', tool_use_id: 'k1', content: 'ok' }]),
  ];
  const file = path.join(dir, 'thinking.jsonl');
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const out = runGuard({ hook_event_name: 'PreCompact', trigger: 'auto', transcript_path: file, cwd: dir, session_id: 's2' });
  assert.match(out, /I'll re-run the upload suite three times/);
  assert.doesNotMatch(out, /fixed 2 s backoff/, 'reasoning in a thinking block stays out of the decisions list');
});


test('after a compaction the selected checkpoint comes back with its state, notes and done-check', () => {
  const home = path.join(dir, 'home-checkpoint');
  const cwd = mkdtempSync(path.join(dir, 'work-'));
  const context = pathToFileURL(path.join(root, 'claude-home/nebi/context.mjs')).href;
  const save = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `const { save } = await import(${JSON.stringify(context)});`,
    `save({ cwd: ${JSON.stringify(cwd)}, session: 's-cp' }, { expectedRevision: null, goal: 'Ship the export', lastState: 'Steps 1-3 done (proof: run 812)', nextStep: 'Step 4 upload', notes: 'Ask 2 verbatim: keep the old bucket', acceptance: 'diff of ledger.parquet is empty' });`,
  ].join('\n');
  const saved = spawnSync(process.execPath, ['--input-type=module', '--eval', save], { encoding: 'utf8', env: { ...process.env, CLAUDE_SESSION_ID: '' } });
  assert.equal(saved.status, 0, saved.stderr);
  const out = runGuard({ hook_event_name: 'SessionStart', source: 'compact', transcript_path: transcript('checkpoint'), cwd, session_id: 's-cp' }, home);
  const text = JSON.parse(out).hookSpecificOutput.additionalContext;
  for (const want of ['Goal: Ship the export', 'State (what is done): Steps 1-3 done (proof: run 812)', 'Next step: Step 4 upload',
    'Notes (asks, failed approaches, proof): Ask 2 verbatim: keep the old bucket', 'Done-check and quality bar: diff of ledger.parquet is empty']) {
    assert.ok(text.includes(want), `missing: ${want}`);
  }
  assert.match(text, /825c0ad/, 'the transcript facts still come back beside the checkpoint');
});

// A live session record as Claude Code writes it in <config>/sessions/<pid>.json. pid 1 always
// answers a signal-0 probe (EPERM counts as alive) and is never the hook's parent.
function liveSession(home, folder, file, record) {
  const sessions = path.join(home, folder, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const socket = path.join(sessions, `${file}.sock`);
  writeFileSync(socket, '');
  writeFileSync(path.join(sessions, `${file}.json`), JSON.stringify({ pid: 1, messagingSocketPath: socket, ...record }));
}

test('after a compaction, workflow runs not seen finishing, the workflow habit and the session identity come back', () => {
  const home = path.join(dir, 'home-workflows');
  const cwd = path.join(dir, 'GitHub', 'shop');
  mkdirSync(cwd, { recursive: true });
  liveSession(home, '.claude', 'self', { sessionId: 's-wf', cwd, name: 'auto name', status: 'busy' });
  liveSession(home, '.claude', 'peer', { sessionId: 'p1', cwd, name: 'lane-checkout', status: 'idle' });
  liveSession(home, '.claude-team', 'tree', { sessionId: 'p2', cwd: path.join(dir, 'GitHub', '.worktrees', 'shop', 'fix-cart'), name: 'cart-fix', status: 'busy' });
  liveSession(home, '.claude-team', 'away', { sessionId: 'p3', cwd: path.join(dir, 'GitHub', 'blog'), name: 'blog-writer', status: 'busy' });
  const stages = (run) => path.join(home, '.claude', 'projects', 'p', 's-wf', 'subagents', 'workflows', run);
  const launched = (id, run, summary) => `Workflow launched in background. Task ID: ${id}\nSummary: ${summary}\nTranscript dir: ${stages(run)}\nScript file: /x/${run}.js`;
  const rows = [
    { type: 'custom-title', customTitle: 'old-title', sessionId: 's-wf' },
    { type: 'agent-name', agentName: 'shop-lead', sessionId: 's-wf' },
    user('Run the checkout fleet.'),
    assistant([{ type: 'tool_use', id: 'w1', name: 'Workflow', input: { script: 'export default async () => {}' } }]),
    user([{ type: 'tool_result', tool_use_id: 'w1', content: launched('wdone0001', 'wf_aaa', 'Audit the cart') }],
      { toolUseResult: { status: 'async_launched', taskId: 'wdone0001', taskType: 'local_workflow', workflowName: 'cart-audit', runId: 'wf_aaa', summary: 'Audit the cart', transcriptDir: stages('wf_aaa') } }),
    assistant([{ type: 'tool_use', id: 'w2', name: 'Workflow', input: { scriptPath: '/x/build.js', args: {} } }]),
    user([{ type: 'tool_result', tool_use_id: 'w2', content: [{ type: 'text', text: launched('wrun00002', 'wf_bbb', 'Build slices 2 and 3, each checked fresh') }] }],
      { toolUseResult: { status: 'async_launched', taskId: 'wrun00002', taskType: 'local_workflow', workflowName: 'slices-2-3', runId: 'wf_bbb', summary: 'Build slices 2 and 3, each checked fresh', transcriptDir: stages('wf_bbb') } }),
    // A resumed transcript can lose toolUseResult: the id, summary and stage folder come from the text.
    assistant([{ type: 'tool_use', id: 'w3', name: 'Workflow', input: { scriptPath: '/x/review.js', resumeFromRunId: 'wf_ccc' } }]),
    user([{ type: 'tool_result', tool_use_id: 'w3', content: launched('wtext0003', 'wf_ccc', 'Review the diff') }]),
    assistant([{ type: 'tool_use', id: 'w4', name: 'Workflow', input: { script: 'bad(' } }]),
    user([{ type: 'tool_result', tool_use_id: 'w4', content: '<tool_use_error>Invalid workflow script: Script parse error: Unexpected token (1:4)</tool_use_error>', is_error: true }]),
    { type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<task-id>wdone0001</task-id>\n<tool-use-id>w1</tool-use-id>\n<output-file>/tmp/t/wdone0001.output</output-file>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>' },
  ];
  const file = path.join(dir, 'workflows.jsonl');
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const out = runGuard({ hook_event_name: 'SessionStart', source: 'compact', transcript_path: file, cwd, session_id: 's-wf' }, home);
  const text = JSON.parse(out).hookSpecificOutput.additionalContext;
  const open = text.match(/Workflow runs not seen finishing[^\n]*\n((?:- [^\n]*\n)*)/)[1].replaceAll('\\', '/');
  assert.match(open, /^- wrun00002: workflow slices-2-3: Build slices 2 and 3, each checked fresh \| stage transcripts: ~\/\.claude\/projects\/p\/s-wf\/subagents\/workflows\/wf_bbb$/m);
  assert.doesNotMatch(text, /Background jobs and sub-agents not seen finishing/, 'workflows stay out of the jobs section');
  assert.match(open, /^- wtext0003: workflow: Review the diff \| stage transcripts: ~\/[^\n]*wf_ccc$/m);
  assert.doesNotMatch(open, /wdone0001/, 'a workflow whose notification arrived is not open');
  assert.match(text, /wdone0001 completed: workflow cart-audit: Audit the cart/);
  assert.doesNotMatch(text, /Unexpected token/, 'a launch that failed is no run');
  assert.ok(text.includes('Fleets: this session started 3 Workflow runs. Keep dispatching fleets with the Workflow tool, not plain Agent calls'));
  const identity = text.split('\n').find((line) => line.startsWith('Identity:'));
  // Windows has no pid 1, so the peers written above read as dead there.
  const peers = process.platform === 'win32' ? 'no other live session in this project' : 'other live sessions in this project: "cart-fix" (busy), "lane-checkout" (idle)';
  assert.equal(identity, `Identity: this session is "shop-lead"; ${peers}. Their SendMessage addresses: node ~/.claude/nebi/peers.mjs.`);
  assert.ok(identity.length + text.split('\n').find((line) => line.startsWith('Fleets:')).length < 600, 'the two added lines stay small');
});

test('a session with no workflow and no name or peers gets neither added line', () => {
  const out = runGuard({ hook_event_name: 'PreCompact', trigger: 'auto', transcript_path: transcript('plain'), cwd: dir, session_id: 's1' }, path.join(dir, 'home-empty'));
  assert.doesNotMatch(out, /^(Identity|Fleets):/m);
});
