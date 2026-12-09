import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentCalls, lintLine } from '../claude-home/hooks/workflow-lint.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINT = path.join(root, 'claude-home', 'hooks', 'workflow-lint.mjs');
const dir = mkdtempSync(path.join(os.tmpdir(), 'nebi-workflow-lint-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function runLint(input, env = {}) {
  const { NEBI_EVAL, TE_SIDECALL, NEBI_WORKFLOW_LINT, ...base } = process.env;
  return spawnSync(process.execPath, [LINT], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...base, ...env },
  });
}

const contextOf = (result) => JSON.parse(result.stdout).hookSpecificOutput.additionalContext;

// Two of three calls set no agentType, one sets no effort.
const SLOPPY = `
const a = await agent('review the diff', { label: 'check', agentType: 'nebi-checker', effort: 'high' })
const b = await agent(\`build \${a.file}\`, { label: 'build', model: 'opus', effort: 'medium' })
const c = await agent('scan the folder')
return { a, b, c }
`;

// Every readable call names both. Prompt text, comments and a spread call must not count.
const CLEAN = `
// agent('a commented-out call') has no options at all
const note = "call agent( with no effort here"
const opts = { agentType: 'nebi-scout', effort: 'medium' }
const a = await agent(\`say agent(x) and effort \${note}\`, { 'agentType': 'nebi-builder', "effort": 'xhigh', model: 'opus' })
const b = await agent('lane', { label: 'lane', ...opts })
const c = await agent('lane', opts)
const d = ctx.agent('a method, not the workflow API')
return [a, b, c, d]
`;

test('counts agent() calls that set no agentType or no effort, and stays silent on a clean script', () => {
  const result = runLint({ tool_name: 'Workflow', tool_input: { script: SLOPPY } });
  assert.equal(result.status, 0);
  const context = contextOf(result);
  assert.match(context, /^Workflow lint: of 3 agent\(\) calls, 2 set no agentType and 1 set no effort\. /);
  assert.match(context, /Advisory only/);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, undefined, 'it never decides permission');

  const clean = runLint({ tool_name: 'Workflow', tool_input: { script: CLEAN } });
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout, '');
});

test('names only the missing option when the other is set everywhere', () => {
  const line = lintLine("await agent('x', { agentType: 'nebi-builder' })");
  assert.match(line, /of 1 agent\(\) call, 1 set no effort\./);
  assert.doesNotMatch(line, /agentType\./);
});

test('nebi-scout and nebi-checker set their own effort, so a call to them without one is not counted (g2-13)', () => {
  assert.equal(lintLine("await agent('review', { agentType: 'nebi-checker', model: 'opus' })"), null);
  assert.equal(lintLine("await agent('look', { agentType: \"nebi-scout\" })"), null);
  assert.match(lintLine("await agent('x', { agentType: 'nebi-builder' })"), /1 set no effort/, 'nebi-builder sets no effort of its own');
  assert.match(lintLine("await agent('x', { agentType: pick() })"), /1 set no effort/, 'a computed agentType is not trusted');
});

test('reads a scriptPath file and skips a saved workflow run by name', () => {
  const file = path.join(dir, 'lanes.js');
  writeFileSync(file, SLOPPY);
  assert.match(contextOf(runLint({ tool_name: 'Workflow', tool_input: { scriptPath: file } })), /2 set no agentType/);
  assert.equal(runLint({ tool_name: 'Workflow', tool_input: { name: 'nightly-sweep' } }).stdout, '');
});

test('malformed input, other tools, sub-agent calls and the kill switches stay silent', () => {
  for (const input of ['not json', '', '{"tool_name":"Workflow","tool_input":null}',
    { tool_name: 'Bash', tool_input: { script: SLOPPY } },
    { tool_name: 'Workflow', agent_id: 'a1', tool_input: { script: SLOPPY } },
    { tool_name: 'Workflow', tool_input: { scriptPath: path.join(dir, 'missing.js') } }]) {
    const result = runLint(input);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '', `silent for ${JSON.stringify(input)}`);
  }
  for (const env of [{ NEBI_EVAL: '1' }, { TE_SIDECALL: '1' }, { NEBI_WORKFLOW_LINT: 'off' }]) {
    assert.equal(runLint({ tool_name: 'Workflow', tool_input: { script: SLOPPY } }, env).stdout, '');
  }
});

test('agentCalls reads each call\'s model and marks options it cannot read', () => {
  const calls = agentCalls(CLEAN);
  assert.equal(calls.length, 3, 'the commented call, the string and ctx.agent are not calls');
  assert.equal(calls[0].model, 'opus');
  assert.equal(calls[0].agentType, 'nebi-builder', 'a quoted key still yields its value');
  assert.deepEqual([...calls[0].keys].sort(), ['agentType', 'effort', 'model']);
  assert.equal(calls[1].spread, true);
  assert.equal(calls[2].readable, false);
  assert.equal(agentCalls("agent('x', { model: pick(), effort: 'low' })")[0].model, null, 'a computed model is not a name');
});
