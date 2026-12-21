import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sameModel, scriptExpectation } from '../claude-home/hooks/model-receipt.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECEIPT = path.join(root, 'claude-home', 'hooks', 'model-receipt.mjs');
const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'nebi-model-receipt-'));
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

let sessions = 0;
/** A fake home with one lead session: its transcript path and subagents folder. */
function session() {
  sessions += 1;
  const home = path.join(fixtureRoot, `home-${sessions}`);
  const sid = `sess-${sessions}`;
  const transcript = path.join(home, '.claude', 'projects', '-work', `${sid}.jsonl`);
  const subagents = path.join(home, '.claude', 'projects', '-work', sid, 'subagents');
  mkdirSync(subagents, { recursive: true });
  return { home, sid, transcript, subagents };
}

/** A sub-agent transcript whose first reply ran `model`, behind a long prompt line. */
function writeTranscript(dir, id, model, meta = {}) {
  mkdirSync(dir, { recursive: true });
  const prompt = { type: 'user', message: { role: 'user', content: 'x'.repeat(100_000) } };
  const reply = { type: 'assistant', message: { model, role: 'assistant', content: [{ type: 'text', text: 'on it' }] } };
  writeFileSync(path.join(dir, `agent-${id}.jsonl`), `${JSON.stringify(prompt)}\n${JSON.stringify(reply)}\n`);
  writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
}

// Same bootstrap as tests/feedback-capture.test.mjs: fake os.homedir() before runtime.mjs loads.
function bootstrap(home) {
  return [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    'process.exit = (code = 0) => { process.exitCode = code; };',
    `process.argv[1] = ${JSON.stringify(RECEIPT)};`, // the hook runs main() only as the entry script
    `await import(${JSON.stringify(pathToFileURL(RECEIPT).href)});`,
  ].join('\n');
}

function runHook(s, input, env = {}) {
  const { NEBI_EVAL, TE_SIDECALL, NEBI_MODEL_RECEIPT, CLAUDE_CODE_SUBAGENT_MODEL, CLAUDE_CODE_ENTRYPOINT, ...base } = process.env;
  const payload = typeof input === 'string' ? input : JSON.stringify({ session_id: s.sid, transcript_path: s.transcript, ...input });
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap(s.home)], {
    input: payload,
    encoding: 'utf8',
    env: { ...base, CLAUDE_CODE_SUBAGENT_MODEL: 'opus', CLAUDE_CODE_ENTRYPOINT: 'cli', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
}

const agentCall = (model, agentId, extra = {}) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Agent',
  tool_input: { description: 'V1 voice pack', subagent_type: 'nebi-builder', prompt: 'go', ...(model ? { model } : {}) },
  tool_response: { isAsync: true, status: 'async_launched', agentId, ...extra },
});
const prompt = { hook_event_name: 'UserPromptSubmit', prompt: 'status?' };
const stop = { hook_event_name: 'Stop', stop_hook_active: false };

test('a background agent that ran another model is reported once, at the first event after it answers', () => {
  const s = session();
  assert.equal(runHook(s, agentCall('fable', 'a1', { resolvedModel: 'claude-fable-5-2' })), null, 'nothing has run yet');
  assert.equal(runHook(s, prompt), null, 'still no first reply');
  writeTranscript(s.subagents, 'a1', 'claude-opus-5-5', { agentType: 'nebi-builder' });
  const out = runHook(s, prompt);
  assert.equal(out.hookEventName, 'UserPromptSubmit');
  assert.equal(out.additionalContext,
    'Model receipt: agent "V1 voice pack" was dispatched with model fable but ran claude-opus-5-5. Tell Nebi which model ran.');
  assert.equal(runHook(s, stop), null, 'the same mismatch is not reported twice');
  assert.equal(runHook(s, prompt), null);
});

test('a launch whose resolved model differs is reported at once, and not again from the transcript', () => {
  const s = session();
  const out = runHook(s, agentCall('opus', 'a2', { resolvedModel: 'claude-fable-5-2' }));
  assert.equal(out.hookEventName, 'PostToolUse');
  assert.match(out.additionalContext, /dispatched with model opus but runs claude-fable-5-2\./);
  writeTranscript(s.subagents, 'a2', 'claude-fable-5-2');
  assert.equal(runHook(s, stop), null);
});

test('matching models stay silent: an alias, a full id, and no model under the default builder', () => {
  const s = session();
  for (const [model, id] of [['opus', 'b1'], ['claude-mythos-5-2', 'b2'], [null, 'b3']]) {
    assert.equal(runHook(s, agentCall(model, id, { resolvedModel: model === 'claude-mythos-5-2' ? model : 'claude-opus-5-5' })), null);
  }
  writeTranscript(s.subagents, 'b1', 'claude-opus-5-5');
  writeTranscript(s.subagents, 'b2', 'claude-mythos-5-2');
  writeTranscript(s.subagents, 'b3', 'claude-opus-5-5', { agentType: 'general-purpose', isBuiltIn: true });
  assert.equal(runHook(s, stop), null);
  assert.equal(runHook(s, prompt), null);
});

test('no model and no default builder, a fork, or a built-in helper type carry no expectation', () => {
  const s = session();
  runHook(s, agentCall(null, 'c1'), { CLAUDE_CODE_SUBAGENT_MODEL: '' });
  runHook(s, { ...agentCall(null, 'c2'), tool_input: { subagent_type: 'fork', prompt: 'go' } });
  runHook(s, { ...agentCall(null, 'c3'), tool_input: { subagent_type: 'web-fetch', description: 'fetch', prompt: 'go' } });
  writeTranscript(s.subagents, 'c1', 'claude-fable-5-2');
  writeTranscript(s.subagents, 'c2', 'claude-fable-5-2');
  writeTranscript(s.subagents, 'c3', 'claude-haiku-5-5', { agentType: 'web-fetch', isBuiltIn: true });
  assert.equal(runHook(s, stop), null);
});

test('workflow agents that ran another model than the script names are reported once per run', () => {
  const s = session();
  const runDir = path.join(s.subagents, 'workflows', 'wf_mythos-1');
  const script = [
    "export const meta = { name: 'night-sweep' }",
    "const a = await agent('audit A', { label: 'audit-a', model: 'claude-mythos-5-2', agentType: 'nebi-checker', effort: 'high' })",
    "const b = await agent('audit B', { label: 'audit-b', model: 'claude-mythos-5-2', agentType: 'nebi-checker', effort: 'high' })",
  ].join('\n');
  const launch = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Workflow',
    tool_input: { script },
    tool_response: { status: 'async_launched', runId: 'wf_mythos-1', workflowName: 'night-sweep', transcriptDir: runDir },
  };
  assert.equal(runHook(s, launch), null);
  writeTranscript(runDir, 'w1', 'claude-opus-5-5', { description: 'audit-a' });
  writeTranscript(runDir, 'w2', 'claude-opus-5-5', { description: 'audit-b' });
  const out = runHook(s, stop);
  assert.equal(out.hookEventName, 'Stop');
  assert.equal(out.additionalContext,
    'Model receipt: workflow night-sweep (wf_mythos-1): 2 agents ran claude-opus-5-5 (audit-a, audit-b), but its script asks for claude-mythos-5-2. Tell Nebi which model ran.');
  assert.equal(runHook(s, stop), null);

  // A matching run, read from the saved script file the launch result names, stays silent.
  const okDir = path.join(s.subagents, 'workflows', 'wf_opus-2');
  const scriptPath = path.join(s.home, 'lanes.js');
  writeFileSync(scriptPath, "await agent('build', { model: 'opus', agentType: 'nebi-builder', effort: 'medium' })");
  runHook(s, { ...launch, tool_input: { name: 'lanes' }, tool_response: { runId: 'wf_opus-2', scriptPath } });
  writeTranscript(okDir, 'w3', 'claude-opus-5-5', { description: 'build' });
  assert.equal(runHook(s, prompt), null);
});

test('a workflow run is reported once, however many of its agents answer at later events', () => {
  const s = session();
  const runDir = path.join(s.subagents, 'workflows', 'wf_fan-4');
  const script = "await Promise.all(ITEMS.map((x) => agent('refute', { label: `refute:${x}`, model: 'opus', agentType: 'nebi-checker', effort: 'high' })))";
  runHook(s, { hook_event_name: 'PostToolUse', tool_name: 'Workflow', tool_input: { script },
    tool_response: { runId: 'wf_fan-4', workflowName: 'fan', transcriptDir: runDir } });
  writeTranscript(runDir, 'f1', 'claude-fable-5-2', { description: 'refute:A' });
  assert.match(runHook(s, stop).additionalContext, /workflow fan \(wf_fan-4\): 1 agent ran claude-fable-5-2/);
  writeTranscript(runDir, 'f2', 'claude-fable-5-2', { description: 'refute:B' });
  writeTranscript(runDir, 'f3', 'claude-fable-5-2', { description: 'refute:C' });
  assert.equal(runHook(s, stop), null, 'the same run and mismatch is no news');
  assert.equal(runHook(s, prompt), null);
  // Another model in the same run is news.
  writeTranscript(runDir, 'f4', 'claude-sonnet-5-5', { description: 'refute:D' });
  assert.match(runHook(s, prompt).additionalContext, /1 agent ran claude-sonnet-5-5 \(refute:D\)/);
});

test('at Stop a receipt never extends a stop twice, and a headless run is told to keep its answer', () => {
  const s = session();
  runHook(s, agentCall(null, 'g1'));
  writeTranscript(s.subagents, 'g1', 'claude-sonnet-5-5', { agentType: 'nebi-builder' });
  assert.equal(runHook(s, { ...stop, stop_hook_active: true }), null, 'a stop a hook already extended ends');
  const headless = runHook(s, stop, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  assert.match(headless.additionalContext, /^Model receipt: agent "V1 voice pack" was dispatched with no model \(default opus\) but ran claude-sonnet-5-5\. Tell Nebi which model ran\. This is a headless run: its caller receives only your last message, so end with the full final reply, not an addendum\.$/);

  // Mid-run events and interactive stops carry the line alone.
  const t = session();
  runHook(t, agentCall(null, 'g2'));
  writeTranscript(t.subagents, 'g2', 'claude-sonnet-5-5', { agentType: 'nebi-builder' });
  assert.doesNotMatch(runHook(t, prompt, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).additionalContext, /headless/);
  const u = session();
  runHook(u, agentCall(null, 'g3'));
  writeTranscript(u.subagents, 'g3', 'claude-sonnet-5-5', { agentType: 'nebi-builder' });
  assert.doesNotMatch(runHook(u, stop).additionalContext, /headless/);
});

test('in a script that mixes models, each agent is held to the call its label names', () => {
  const s = session();
  const runDir = path.join(s.subagents, 'workflows', 'wf_mixed-3');
  const script = [
    "const reads = await Promise.all(SLICES.map((x) => agent('read', { label: `read:${x.id}`, model: 'opus' })))",
    "const plan = await agent('plan', { label: 'plan', model: 'claude-opus-5-5' })",
    "const critique = await agent('critique', { label: 'critique', model: 'claude-fable-5-2' })",
  ].join('\n');
  runHook(s, { hook_event_name: 'PostToolUse', tool_name: 'Workflow', tool_input: { script },
    tool_response: { runId: 'wf_mixed-3', workflowName: 'build-plan', transcriptDir: runDir } });
  writeTranscript(runDir, 'm1', 'claude-fable-5-2', { description: 'read:R1 LAST LIGHT' });
  writeTranscript(runDir, 'm2', 'claude-fable-5-2', { description: 'plan' });
  writeTranscript(runDir, 'm3', 'claude-fable-5-2', { description: 'critique' });
  const lines = runHook(s, stop).additionalContext.split('\n');
  assert.equal(lines.length, 2, 'the Fable critique asked for Fable and is not reported');
  assert.match(lines.find((line) => line.includes('(read:R1')), /1 agent ran claude-fable-5-2 \(read:R1 LAST LIGHT\), but its script asks for opus\./);
  assert.match(lines.find((line) => line.includes('(plan)')), /1 agent ran claude-fable-5-2 \(plan\), but its script asks for claude-opus-5-5\./);
});

test('a sub-agent\'s own calls are recorded but only the lead is told', () => {
  const s = session();
  writeTranscript(s.subagents, 'd1', 'claude-sonnet-5-5');
  assert.equal(runHook(s, { ...agentCall('opus', 'd1'), agent_id: 'lead-child' }), null);
  assert.match(runHook(s, stop).additionalContext, /dispatched with model opus but ran claude-sonnet-5-5/);
});

test('malformed input and the kill switches stay silent and write nothing', () => {
  const s = session();
  writeTranscript(s.subagents, 'e1', 'claude-sonnet-5-5');
  for (const input of ['not json', '', 'null', '[]', JSON.stringify({ hook_event_name: 'Stop' }),
    JSON.stringify({ hook_event_name: 'PostToolUse', session_id: s.sid, tool_name: 'Agent', tool_input: null, tool_response: 'x' })]) {
    assert.equal(runHook(s, input), null, `silent for ${input}`);
  }
  for (const env of [{ NEBI_EVAL: '1' }, { TE_SIDECALL: '1' }, { NEBI_MODEL_RECEIPT: 'off' }]) {
    assert.equal(runHook(s, agentCall('opus', 'e1', { resolvedModel: 'claude-sonnet-5-5' }), env), null);
  }
  assert.equal(existsSync(path.join(s.home, '.claude', 'nebi', 'receipts')), false);
});

test('sameModel maps aliases to families and leaves unknown asks without an expectation', () => {
  assert.equal(sameModel('opus', 'claude-opus-5-5'), true);
  assert.equal(sameModel('fable', 'claude-opus-5-5'), false);
  assert.equal(sameModel('claude-mythos-5-2', 'claude-mythos-5-2'), true);
  assert.equal(sameModel('claude-mythos-5-2', 'claude-opus-5-5'), false);
  assert.equal(sameModel('claude-opus-5-5[1m]', 'claude-opus-5-5'), true);
  assert.equal(sameModel('claude-opus-5', 'claude-opus-5-6'), false);
  assert.equal(sameModel('claude-haiku-4-5', 'claude-haiku-4-5-20251001'), true);
  assert.equal(sameModel('inherit', 'claude-opus-5-5'), null);
  assert.equal(sameModel(undefined, 'claude-opus-5-5'), null);
  assert.deepEqual(scriptExpectation("agent('x', { model: 'fable' }); agent('y', {})", 'opus'), ['fable', 'opus']);
  assert.equal(scriptExpectation("agent('y', opts)", null), null, 'an unnamed model with no default cannot be judged');
});
