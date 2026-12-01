import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSecrets } from '../scripts/secret-guard.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hooks = path.join(root, '.githooks');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-secret-guard-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// Fake secrets are assembled at run time so this file never trips the guard itself.
const FAKE_GITHUB = 'gh' + 'p_' + 'Z9'.repeat(18);
const FAKE_API_KEY = 'fake' + '-hub-key-' + '7Qx2'.repeat(5);
const FAKE_CLIENT_SECRET = 'fake' + 'Client' + 'Secret' + '42'.repeat(6);
const FAKE_EMAIL = 'someone' + '@' + 'example.invalid';

const secretsDir = path.join(temp, 'secrets');
fs.mkdirSync(path.join(secretsDir, 'app'), { recursive: true });
fs.writeFileSync(path.join(secretsDir, 'tools.env'), `# comment\nFAKE_API_KEY="${FAKE_API_KEY}"\nDATABASE_URL=postgres://postgres:postgres@localhost:5432/db\nMODE=production\n`);
fs.writeFileSync(path.join(secretsDir, 'app', '.env.local'), `export NESTED_TOKEN=${FAKE_API_KEY}x\n`);
fs.writeFileSync(path.join(secretsDir, 'shop.json'), JSON.stringify({ retailer: { client_secret: FAKE_CLIENT_SECRET, issuer: 'https://auth.example.invalid' } }));
fs.writeFileSync(path.join(secretsDir, 'vault.json'), JSON.stringify({ logins: { portal: { username: FAKE_EMAIL, notes: 'kept in the Keychain', twoFactor: 'totp-in-keychain' } } }));

let count = 0;
function repo() {
  const dir = path.join(temp, `r${count++}`);
  fs.mkdirSync(dir);
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'guard@example.invalid');
  git('config', 'user.name', 'guard');
  git('config', 'core.hooksPath', hooks);
  return { dir, git };
}

function commit(files) {
  const { dir, git } = repo();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git('add', '-A');
  const started = Date.now();
  const result = spawnSync('git', ['commit', '-q', '-m', 'test'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NEBI_SECRETS_DIR: secretsDir } });
  return { ...result, ms: Date.now() - started };
}

test('a clean diff commits', () => {
  const r = commit({ 'docs/keys.md': 'Keys live in ~/.agents/nebi/secrets/tools.env as FAKE_API_KEY.\nToken: Bearer ${TOKEN}\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.ms < 5000, `commit took ${r.ms} ms`);
});

test('a pattern-shaped token is blocked without printing it', () => {
  const r = commit({ 'notes/setup.md': `ok line\nexport GH=${FAKE_GITHUB}\n` });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /notes\/setup\.md:2 {2}GitHub token/);
  assert.ok(!r.stderr.includes(FAKE_GITHUB));
});

test('an exact hub value is blocked by file and key name, never by value', () => {
  const r = commit({ 'a.md': `key: ${FAKE_API_KEY}\n`, 'b/c.json': JSON.stringify({ s: FAKE_CLIENT_SECRET }), 'd.md': `login ${FAKE_EMAIL}\n` });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a\.md:1 {2}exact value from the secrets hub: tools\.env \(FAKE_API_KEY\)/);
  assert.match(r.stderr, /b\/c\.json:1 {2}exact value from the secrets hub: shop\.json \(client_secret\)/);
  assert.match(r.stderr, /d\.md:1 {2}exact value from the secrets hub: vault\.json \(username\)/);
  for (const value of [FAKE_API_KEY, FAKE_CLIENT_SECRET, FAKE_EMAIL]) assert.ok(!r.stderr.includes(value));
});

test('the allow marker passes a deliberate pattern-shaped line', () => {
  const r = commit({ 'x.md': `${FAKE_GITHUB} <!-- secret-guard: allow -->\n` });
  assert.equal(r.status, 0, r.stderr);
});

test('the hub loader keeps real values and skips words, URLs and vault notes', () => {
  const values = loadSecrets(secretsDir).map((s) => s.value);
  assert.ok(values.includes(FAKE_API_KEY) && values.includes(`${FAKE_API_KEY}x`) && values.includes(FAKE_CLIENT_SECRET) && values.includes(FAKE_EMAIL));
  for (const skipped of ['postgres', 'production', 'https://auth.example.invalid', 'kept in the Keychain', 'totp-in-keychain']) assert.ok(!values.includes(skipped), skipped);
});

test('the pre-commit hook is executable', () => {
  assert.ok(fs.statSync(path.join(hooks, 'pre-commit')).mode & 0o111, 'pre-commit hook must be executable');
});
