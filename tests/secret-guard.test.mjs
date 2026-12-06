import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PATTERNS, addedLines, loadSecrets, scan } from '../scripts/secret-guard.mjs';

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
  const result = spawnSync('git', ['commit', '-q', '-m', 'test', '-m', 'Verified: none, guard fixture'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NEBI_SECRETS_DIR: secretsDir } });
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

test('the pre-commit hook is executable', { skip: process.platform === 'win32' && 'Windows has no execute bit; git runs hooks through its own sh' }, () => {
  assert.ok(fs.statSync(path.join(hooks, 'pre-commit')).mode & 0o111, 'pre-commit hook must be executable');
});

test('verify.mjs runs the full-repo guard, so CI scans pushes from any clone', () => {
  const verify = fs.readFileSync(path.join(root, 'scripts', 'verify.mjs'), 'utf8');
  assert.ok(verify.includes("run(['scripts/secret-guard.mjs', '--all'])"), 'verify.mjs must run secret-guard --all');
});

test('the --all audit catches a secret committed with --no-verify (the CI backstop)', () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'clean.md'), `nothing secret here
`);
  git('add', '-A');
  git('commit', '-q', '-m', 'clean');
  const env = { ...process.env, NEBI_SECRETS_DIR: secretsDir };
  const guard = () => spawnSync('node', [path.join(root, 'scripts', 'secret-guard.mjs'), '--all'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(guard().status, 0);
  fs.writeFileSync(path.join(dir, 'leak.md'), `token ${FAKE_GITHUB}
`);
  git('add', '-A');
  // The hook is installed but skipped, exactly as --no-verify allows.
  assert.equal(git('commit', '-q', '-m', 'oops', '--no-verify').status, 0);
  const audited = guard();
  assert.equal(audited.status, 1);
  assert.match(audited.stderr, /leak\.md:1 {2}GitHub token/);
  assert.ok(!audited.stderr.includes(FAKE_GITHUB));
});

// --- addedLines() as a unit -------------------------------------------------

test('addedLines parses hunk headers, strips b/, skips /dev/null and counts only lines under a file', () => {
  const diff = [
    '+orphan before any file header',
    'diff --git a/a.md b/a.md',
    'index 123..456 100644',
    '--- a/a.md',
    '+++ b/a.md',
    '@@ -1,2 +1,3 @@',
    ' context',
    '-removed',
    '+added one',
    '+',
    '@@ -10 +12,2 @@ trailing context',
    '+added two',
    'diff --git a/gone.md b/gone.md',
    'deleted file mode 100644',
    '--- a/gone.md',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-gone',
    'diff --git a/lib/new.md b/lib/new.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/lib/new.md',
    '@@ -0,0 +1,2 @@',
    '+brand',
    '+new',
    '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual(addedLines(diff), [
    { file: 'a.md', line: 1, text: 'added one' },
    { file: 'a.md', line: 2, text: '' },
    { file: 'a.md', line: 12, text: 'added two' },
    { file: 'lib/new.md', line: 1, text: 'brand' },
    { file: 'lib/new.md', line: 2, text: 'new' },
  ]);
});

test('addedLines keeps CRLF content lines countable and scannable', () => {
  // git emits a clean "+++ b/f.md" header but content rows keep their \r.
  const diff = 'diff --git a/f.md b/f.md\n--- a/f.md\n+++ b/f.md\n@@ -1 +1,2 @@\n+hello\r\n+world\r\n';
  const lines = addedLines(diff);
  assert.deepEqual(lines, [
    { file: 'f.md', line: 1, text: 'hello\r' },
    { file: 'f.md', line: 2, text: 'world\r' },
  ]);
  assert.equal(scan(lines, [{ value: 'world', label: 'x' }]).length, 1);
});

test('addedLines does not misread an added "++ ..." line as a file header', () => {
  const diff = '--- a/a.md\n+++ b/a.md\n@@ -1 +1,3 @@\n+normal\n+++ counter;\n+after\n';
  assert.deepEqual(addedLines(diff), [
    { file: 'a.md', line: 1, text: 'normal' },
    { file: 'a.md', line: 2, text: '++ counter;' },
    { file: 'a.md', line: 3, text: 'after' },
  ]);
});

// --- scan() as a unit --------------------------------------------------------

test('scan reports hub values before patterns, in line order, several per line', () => {
  const secrets = loadSecrets(secretsDir);
  const lines = [
    { file: 'a.md', line: 3, text: `key ${FAKE_API_KEY} and ${FAKE_GITHUB}` },
    { file: 'a.md', line: 4, text: 'nothing here' },
    { file: 'b.md', line: 1, text: `sk-ant-${'Ab1'.repeat(8)} plus ${FAKE_GITHUB}` },
  ];
  const findings = scan(lines, secrets);
  assert.deepEqual(findings.map((f) => `${f.file}:${f.line}:${f.kind}`), [
    `a.md:3:exact value from the secrets hub: tools.env (FAKE_API_KEY)`,
    'a.md:3:GitHub token',
    'b.md:1:OpenAI/Anthropic-style sk- key',
    'b.md:1:GitHub token',
  ]);
});

test('scan lets the allow marker pass a line wherever the marker sits', () => {
  const secrets = loadSecrets(secretsDir);
  const lines = [
    { file: 'x.md', line: 1, text: `secret-guard: allow ${FAKE_GITHUB}` },
    { file: 'x.md', line: 2, text: `${FAKE_API_KEY} # secret-guard: allow` },
    { file: 'x.md', line: 3, text: FAKE_GITHUB },
  ];
  assert.deepEqual(scan(lines, secrets).map((f) => f.line), [3]);
});

test('every PATTERNS entry is reported by scan with its own kind', () => {
  const samples = {
    'private key block': '-----BEGIN RSA PRIVATE KEY-----', // secret-guard: allow (pattern sample, not a key)
    'OpenAI/Anthropic-style sk- key': `sk-proj-${'aB_'.repeat(8)}`,
    'Stripe live key': `rk_live_${'a1'.repeat(8)}`,
    'GitHub token': FAKE_GITHUB,
    'Slack token': `xoxb-${'a1-'.repeat(4)}`,
    'AWS access key id': `AKIA${'IOSFODNN7EXAMPLE'}`,
    'Google API key': `AIza${'aB-'.repeat(11)}xy`,
    'Shopify access token': `shpat_${'a1b2'.repeat(8)}`,
    'JSON web token': `eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.${'c'.repeat(10)}`,
    'long bearer token': `Authorization: Bearer ${'aB._-~+/'.repeat(5)}`,
  };
  assert.deepEqual(PATTERNS.map(([kind]) => kind), Object.keys(samples));
  for (const [kind, pattern] of PATTERNS) {
    const text = samples[kind];
    assert.ok(pattern.test(text), `sample should match ${kind}`);
    const findings = scan([{ file: 'f', line: 1, text }], []);
    assert.equal(findings.length, 1, `only ${kind} should fire on its sample`);
    assert.equal(findings[0].kind, kind);
    assert.deepEqual(Object.keys(findings[0]).sort(), ['file', 'kind', 'line']);
  }
});

// --- loadSecrets() deeper ----------------------------------------------------

test('loadSecrets keeps only the password of a URL with credentials, stripping quotes', () => {
  const dir = path.join(temp, 'url-secrets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'db.env'), [
    'DATABASE_URL=postgres://svc:S3cretPassw0rd@db.internal:5432/app',
    "QUOTED='redis://cache:hunter2hunter2@cache.internal:6379/0'",
    'PLAIN_URL=https://example.invalid/no-credentials',
  ].join('\n') + '\n');
  const byValue = new Map(loadSecrets(dir).map((e) => [e.value, e.label]));
  assert.equal(byValue.get('S3cretPassw0rd'), 'db.env (DATABASE_URL)');
  assert.equal(byValue.get('hunter2hunter2'), 'db.env (QUOTED)');
  for (const v of byValue.keys()) assert.ok(!v.includes('://') && !v.includes('.internal'), v);
});

test('loadSecrets skips short values, plain words, URLs, paths and whitespace (guardable rules)', () => {
  const dir = path.join(temp, 'guardable-secrets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'misc.env'), [
    'SHORT=abc1234',                          // 7 chars, below MIN_LENGTH
    'WORD=justletters',                       // plain word
    'SPACED=has spaces here',                 // whitespace
    'URLPASS=https://user:pass@host/db',      // password too short to guard
    'FULLURL=https://example.invalid/path',   // public URL
    'ABSPATH=/usr/local/bin/tool',            // absolute path
    'RELPATH=./etc/secrets',                  // relative path
    'TILDE=~/secrets',                        // home path
    'REAL=9f8e7d6c5b4a3210',
  ].join('\n') + '\n');
  assert.deepEqual(loadSecrets(dir).map((e) => e.value), ['9f8e7d6c5b4a3210']);
});

test('loadSecrets skips node_modules, depth>3, oversized, broken-json and unknown-extension files; keeps .txt/.token whole files', () => {
  const dir = path.join(temp, 'walk-secrets');
  const deep = path.join(dir, 'a', 'b', 'c', 'd'); // file would sit at depth 4
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'deep.env'), `DEEP=${FAKE_API_KEY}deep\n`);
  fs.mkdirSync(path.join(dir, 'a', 'b', 'c'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'b', 'c', 'ok.env'), `OK=${FAKE_API_KEY}ok\n`); // depth 3: kept
  const nm = path.join(dir, 'node_modules', 'pkg');
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(nm, 'leak.env'), `NM=${FAKE_API_KEY}nm\n`);
  fs.writeFileSync(path.join(dir, 'big.env'), `PAD=${'x'.repeat(256 * 1024)}\nBIG=${FAKE_API_KEY}big\n`);
  fs.writeFileSync(path.join(dir, 'notes.md'), `md ${FAKE_API_KEY}md\n`);
  fs.writeFileSync(path.join(dir, 'broken.json'), `{ not json ${FAKE_API_KEY} `);
  fs.writeFileSync(path.join(dir, 'ci.token'), `${FAKE_API_KEY}ci\n`);
  fs.writeFileSync(path.join(dir, 'note.txt'), `${FAKE_API_KEY}txt\n`);
  fs.writeFileSync(path.join(dir, 'multi.txt'), `two\nwords ${FAKE_API_KEY}multi\n`);
  const entries = loadSecrets(dir);
  const values = entries.map((e) => e.value);
  for (const kept of [`${FAKE_API_KEY}ok`, `${FAKE_API_KEY}ci`, `${FAKE_API_KEY}txt`]) assert.ok(values.includes(kept), kept);
  for (const skipped of [`${FAKE_API_KEY}deep`, `${FAKE_API_KEY}nm`, `${FAKE_API_KEY}big`, `${FAKE_API_KEY}md`]) assert.ok(!values.includes(skipped), skipped);
  assert.equal(entries.find((e) => e.value === `${FAKE_API_KEY}ci`).label, 'ci.token');
  assert.equal(entries.find((e) => e.value === `${FAKE_API_KEY}ok`).label, path.join('a', 'b', 'c', 'ok.env') + ' (OK)');
});

test('loadSecrets reads NEBI_SECRETS_DIR when no directory is passed', () => {
  process.env.NEBI_SECRETS_DIR = secretsDir;
  try {
    assert.ok(loadSecrets().some((e) => e.value === FAKE_API_KEY));
  } finally {
    delete process.env.NEBI_SECRETS_DIR;
  }
});

// --- CLI entry points --------------------------------------------------------

const script = path.join(root, 'scripts', 'secret-guard.mjs');
const runGuard = (args, cwd) => spawnSync(process.execPath, [script, ...args], {
  cwd,
  encoding: 'utf8',
  env: { ...process.env, NEBI_SECRETS_DIR: secretsDir },
});
const commitNoVerify = (git, dir) => {
  const r = spawnSync('git', ['commit', '-q', '--no-verify', '-m', 'setup'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, NEBI_SECRETS_DIR: secretsDir },
  });
  assert.equal(r.status, 0, r.stderr);
};

test('CLI --all blocks a tracked secret, says "found", and never prints the value', () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'leak.md'), `token ${FAKE_GITHUB}\n`);
  git('add', '-A');
  const r = runGuard(['--all'], dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /secret-guard: found 1 possible secret\(s\)/);
  assert.match(r.stderr, /leak\.md:1 {2}GitHub token/);
  assert.ok(!r.stderr.includes(FAKE_GITHUB), 'value must not appear on stderr');
});

test('CLI --all exits 0 silently on a clean repo and skips binary tracked files', () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'ok.md'), 'fine\n');
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.concat([Buffer.from([0x00]), Buffer.from(FAKE_GITHUB)]));
  git('add', '-A');
  const r = runGuard(['--all'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '');
});

test('CLI staged mode (no --all) blocks with the commit hint and exit 1', () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'ok.md'), 'fine\n');
  git('add', '-A');
  assert.equal(runGuard(['--all'], dir).status, 0);
  fs.writeFileSync(path.join(dir, 'staged.md'), `key ${FAKE_API_KEY}\n`);
  git('add', 'staged.md');
  const r = runGuard([], dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /secret-guard: blocked this commit: 1 possible secret\(s\)/);
  assert.match(r.stderr, /staged\.md:1 {2}exact value from the secrets hub: tools\.env \(FAKE_API_KEY\)/);
  assert.match(r.stderr, /secret-guard: allow/); // remediation hint only in commit mode
  assert.ok(!r.stderr.includes(FAKE_API_KEY));
});

test('CLI staged mode passes when only a secret-bearing file is deleted (diff-filter ACMR)', () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'old.md'), `was ${FAKE_GITHUB}\n`);
  git('add', '-A');
  commitNoVerify(git, dir);
  git('rm', '-q', 'old.md');
  const r = runGuard([], dir);
  assert.equal(r.status, 0, r.stderr);
});

test('CLI staged mode blocks a rename-plus-edit under the new path', () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'old.md'), 'plain text\n'.repeat(6));
  git('add', '-A');
  commitNoVerify(git, dir);
  git('mv', 'old.md', 'renamed.md');
  fs.appendFileSync(path.join(dir, 'renamed.md'), `hub ${FAKE_API_KEY}\n`);
  git('add', '-A');
  const raw = git('diff', '--cached', '--no-color', '--no-ext-diff', '-U0', '--diff-filter=ACMR').stdout;
  assert.match(raw, /rename from old\.md/); // proves the R branch is exercised
  const r = runGuard([], dir);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /renamed\.md:7 {2}exact value from the secrets hub/);
  assert.ok(!r.stderr.includes(FAKE_API_KEY));
});

test('CLI outside a git repo exits non-zero with the git error instead of scanning', () => {
  const dir = path.join(temp, 'not-a-repo');
  fs.mkdirSync(dir);
  const r = runGuard([], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /git diff failed/);
});
