import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// hookc skips a hook when none of its triggers match, so a broken entry silently turns a guard off.
const toml = fs.readFileSync(new URL('../claude-home/hookc.toml', import.meta.url), 'utf8');

function sections(text) {
  const out = {};
  let current = null;
  for (const line of text.split('\n')) {
    const header = line.match(/^\[([^\]]+)\]\s*$/);
    if (header) out[(current = header[1])] = [];
    else if (current && line.trim() && !line.trim().startsWith('#')) out[current].push(line.trim());
  }
  return out;
}

test('hookc.toml gates exactly the three PreToolUse hooks deploy.mjs wraps', () => {
  assert.deepEqual(Object.keys(sections(toml)).sort(), ['actions-guard', 'kill-guard', 'steer-channel']);
});

test('no hookc entry has an empty tool list or no trigger', () => {
  for (const [name, lines] of Object.entries(sections(toml))) {
    const tools = lines.find((l) => l.startsWith('tools'));
    assert.ok(tools && !/tools\s*=\s*\[\s*\]/.test(tools), `${name}: tools = [] passes hookc validation but skips every call`);
    assert.ok(lines.some((l) => /^(regex|contains)\s*=\s*\[\s*\S/.test(l)), `${name}: no trigger`);
    assert.ok(lines.some((l) => l === 'event = "PreToolUse"'), `${name}: wrong event`);
  }
});

test('the Bash guards gate on the command field', () => {
  const s = sections(toml);
  for (const name of ['kill-guard', 'actions-guard']) {
    assert.ok(s[name].includes('field = "command"'), name);
    assert.ok(s[name].includes('tools = ["Bash"]'), name);
  }
});
