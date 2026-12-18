import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activeAccount, note } from '../claude-home/hooks/artifact-account.mjs';

const HOOK = fileURLToPath(new URL('../claude-home/hooks/artifact-account.mjs', import.meta.url));
const account = { email: 'owner@example.com', org: 'Example BV', profile: 'claude-team2' };
const published = { tool_name: 'mcp__claude-artifacts__publish_files', tool_response: { url: 'https://claude.ai/artifact/AbC123', slug: 'x' } };

test('a publish names the login that owns the page', () => {
  assert.match(note(published, account), /owner@example\.com \(Example BV\), profile claude-team2.*which login to open it with/);
});

test('a publish also asks for the local file, which opens under any login', () => {
  assert.match(note(published, account), /Documents\/Claude-pages\/.*give that path first/);
});

test('other tools, failed publishes and a missing login stay silent', () => {
  assert.equal(note({ tool_name: 'Bash', tool_response: 'https://claude.ai/artifact/AbC' }, account), null);
  assert.equal(note({ tool_name: 'mcp__claude-artifacts__publish_version', tool_response: { error: 'conflict' } }, account), null);
  assert.equal(note(published, null), null);
});

test('reads the login from CLAUDE_CONFIG_DIR, then runs end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-account-'));
  const cfg = path.join(dir, '.claude-team2');
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'owner@example.com', organizationName: 'Example BV' } }));
  assert.deepEqual(activeAccount({ CLAUDE_CONFIG_DIR: cfg }), account);
  const run = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(published), env: { ...process.env, CLAUDE_CONFIG_DIR: cfg }, encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(JSON.parse(run.stdout).hookSpecificOutput.additionalContext, /owner@example\.com/);
  const quiet = spawnSync(process.execPath, [HOOK], { input: 'not json', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg }, encoding: 'utf8' });
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, '');
});
