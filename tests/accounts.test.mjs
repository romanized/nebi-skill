import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNTS = path.join(root, 'claude-home', 'nebi', 'accounts.mjs');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-accounts-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// Mirror of SHARED in accounts.mjs: what every extra profile symlinks to ~/.claude.
const SHARED = ['CLAUDE.md', 'agents', 'commands', 'file-history', 'handoffs', 'history.jsonl',
  'hooks', 'mcp-servers', 'nebi', 'output-styles', 'paste-cache', 'plugins', 'projects', 'rules',
  'settings.json', 'settings.local.json', 'shared', 'skills', 'skills-project-packs'];
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SYMLINKS = { skip: process.platform === 'win32' };

let n = 0;
// A fresh fake home with .agents/nebi and the main .claude folder.
function home() {
  const dir = path.join(temp, `h${n++}`);
  fs.mkdirSync(path.join(dir, '.agents', 'nebi'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  return dir;
}
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const registry = (dir, accounts) => write(path.join(dir, '.agents', 'nebi', 'accounts.json'), { version: 1, accounts });
const mainConfig = (dir, cfg) => write(path.join(dir, '.claude.json'), cfg);
const cfgIn = (dir, folder, cfg) => write(path.join(dir, folder, '.claude.json'), cfg);
// Symlink every SHARED entry of an account folder to <home>/.claude/<name>, except `except`.
function linkAll(dir, folder, except = []) {
  const at = path.join(dir, folder);
  fs.mkdirSync(at, { recursive: true });
  for (const name of SHARED) {
    if (except.includes(name)) continue;
    fs.symlinkSync(path.join(dir, '.claude', name), path.join(at, name));
  }
}

const oauth = (email, orgName, orgUuid) => ({ oauthAccount: { emailAddress: email, organizationName: orgName, organizationUuid: orgUuid } });
const cfgOk = (email = 'nebi@example.com', orgName = 'Nebi Org', orgUuid = 'org-nebi') => ({ ...oauth(email, orgName, orgUuid), mcpServers: {} });
const MAIN_ENTRY = { label: 'Nebi', launcher: 'claude-main', plan: 'max 20x', email: 'nebi@example.com', orgId: 'org-nebi', org: 'Nebi Org' };
const B_ENTRY = { label: 'Omer', configDir: '~/.claude-b', launcher: 'claude-b', plan: 'pro', email: 'omer@example.com', orgId: 'org-omer', org: 'Omer Org' };

// accounts.mjs reads os.homedir() at import, so run it through a bootstrap that points
// homedir at the fake home and argv at the requested subcommand. process.exit stays real,
// so die() and the per-command exit codes are observable.
function run(homeDir, args = [], { input, env = {}, bin } = {}) {
  const target = pathToFileURL(ACCOUNTS).href;
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(homeDir)};`,
    'syncBuiltinESMExports();',
    `process.argv = [process.argv[0], 'accounts.mjs', ...${JSON.stringify(args)}];`,
    `await import(${JSON.stringify(target)});`,
  ].join('\n');
  const full = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ...env };
  delete full.CLAUDE_CONFIG_DIR;
  delete full.CLAUDE_CODE_PROJECT_DIR_NAME;
  if (bin) full.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    input, encoding: 'utf8', cwd: temp, env: full,
  });
}

// A stub `claude` on PATH: records argv, CLAUDE_CONFIG_DIR and (opt-in) stdin to a log,
// answers --version, and fails on demand via NEBI_STUB_FAIL=1.
function stubBin(tag) {
  const bin = path.join(temp, `bin-${tag}-${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(temp, `stub-${tag}-${n}.log`);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env sh
{
  echo "call: $*"
  echo "config: \${CLAUDE_CONFIG_DIR:-<unset>}"
  if [ "\${NEBI_STUB_STDIN:-0}" = "1" ]; then echo "stdin: $(cat)"; fi
} >> "\${NEBI_STUB_LOG:-/dev/null}"
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
if [ "\${NEBI_STUB_FAIL:-0}" = "1" ]; then echo "boom: stub refused" >&2; exit 1; fi
echo "ok: $*"
exit 0
`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  return { bin, log };
}

// A stub launcher for `probe`: prints a fixed /context report, or fails.
function stubLauncher(bin, name, report) {
  fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env sh\nprintf '%s\\n' ${JSON.stringify(JSON.stringify(report))}\nexit 0\n`);
  fs.chmodSync(path.join(bin, name), 0o755);
}
function stubLauncherFail(bin, name, message) {
  fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env sh\nprintf '%s\\n' ${JSON.stringify(message)} >&2\nexit 1\n`);
  fs.chmodSync(path.join(bin, name), 0o755);
}

// A home where main owns alpha+clash(a), b owns clash(b) only and is missing one SHARED link.
function syncFixture() {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, { ...oauth('nebi@example.com', 'Nebi Org', 'org-nebi'), mcpServers: { alpha: { url: 'https://alpha.example/mcp' }, clash: { url: 'https://a' } } });
  cfgIn(dir, '.claude-b', { ...oauth('omer@example.com', 'Omer Org', 'org-omer'), mcpServers: { clash: { url: 'https://b' } } });
  linkAll(dir, '.claude-b', ['skills']);
  return dir;
}

test('missing, corrupt, account-less or unreadable registry dies with exit 2 and "cannot read"', () => {
  const regOf = (dir) => path.join(dir, '.agents', 'nebi', 'accounts.json');
  const bare = home();
  for (const args of [[], ['diff'], ['sync'], ['mcp', 'remove', 'x']]) {
    const r = run(bare, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.ok(r.stderr.includes(`claude-accounts: cannot read ${regOf(bare)}\n`), r.stderr);
  }
  const corrupt = home();
  write(regOf(corrupt), '{not json');
  assert.equal(run(corrupt, ['status']).status, 2);
  assert.match(run(corrupt, ['status']).stderr, /cannot read/);
  const empty = home();
  write(regOf(empty), { version: 1 });
  const r = run(empty, ['status']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot read/);
  // chmod 000 does not block reads on Windows, and root reads anything.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = home();
    write(regOf(locked), JSON.stringify({ accounts: {} }));
    fs.chmodSync(regOf(locked), 0o000);
    const denied = run(locked, ['status']);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /cannot read/);
  }
});

test('a configDir with a leading ~ expands to the fake home', () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, cfgOk());
  // Only reachable if ~/.claude-b expands to <fakeHome>/.claude-b.
  cfgIn(dir, '.claude-b', { ...oauth('omer@elsewhere.example', 'Elsewhere', 'org-omer'), mcpServers: { solo: { url: 'https://solo.example/mcp' } } });
  const r = run(dir, ['diff']);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stdout.includes('login: WRONG: omer@elsewhere.example · Elsewhere, expected omer@example.com · Omer Org'), r.stdout);
  assert.match(r.stdout, /MCP solo: missing at user scope \(sync copies it from b\)/);
});

test('diff reports not-signed-in, unconfirmed and WRONG logins per account', () => {
  const dir = home();
  registry(dir, {
    main: MAIN_ENTRY,
    noauth: { label: 'NoAuth', configDir: '~/.claude-noauth', launcher: 'claude-noauth' },
    unconf: { label: 'Unconf', configDir: '~/.claude-unconf', launcher: 'claude-unconf' },
    wrongorg: { label: 'WrongOrg', configDir: '~/.claude-wrongorg', launcher: 'claude-wrongorg', email: 'w@example.com', orgId: 'org-correct', org: 'W Org' },
    wrongmail: { label: 'WrongMail', configDir: '~/.claude-wrongmail', launcher: 'claude-wrongmail', email: 'right@example.com', orgId: 'org-w', org: 'W' },
  });
  mainConfig(dir, cfgOk());
  cfgIn(dir, '.claude-noauth', { mcpServers: {} });
  cfgIn(dir, '.claude-unconf', { ...oauth('u@example.com', 'U Org', 'org-u'), mcpServers: {} });
  cfgIn(dir, '.claude-wrongorg', { ...oauth('w@example.com', 'WOrg', 'org-x'), mcpServers: {} });
  cfgIn(dir, '.claude-wrongmail', { ...oauth('other@example.com', 'W', 'org-w'), mcpServers: {} });
  for (const folder of ['.claude-noauth', '.claude-unconf', '.claude-wrongorg', '.claude-wrongmail']) linkAll(dir, folder);
  const r = run(dir, ['diff']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^ {2}- login: not signed in$/m);
  assert.match(r.stdout, /login: u@example\.com · U Org \(unconfirmed\)/);
  assert.match(r.stdout, /login: WRONG: w@example\.com · WOrg, expected w@example\.com · W Org/);
  assert.match(r.stdout, /login: WRONG: other@example\.com · W, expected right@example\.com · W/);
  assert.match(r.stdout, /^main claude-main: no drift$/m);
});

test('diff classifies link drift: missing is fixable, own copy and mispointed symlink are not', SYMLINKS, () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, cfgOk());
  cfgIn(dir, '.claude-b', cfgOk('omer@example.com', 'Omer Org', 'org-omer'));
  const bdir = path.join(dir, '.claude-b');
  linkAll(dir, '.claude-b', ['skills', 'settings.json', 'plugins']);
  write(path.join(bdir, 'settings.json'), '{}');
  fs.symlinkSync(path.join(dir, '.claude-other', 'plugins'), path.join(bdir, 'plugins'));
  const r = run(dir, ['diff']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /link skills: missing \(sync links it\)/);
  assert.match(r.stdout, /link settings\.json: own copy, not shared \(fix by hand\)/);
  assert.match(r.stdout, new RegExp(`link plugins: points to ${escapeRegExp(path.join(dir, '.claude-other', 'plugins'))} \\(fix by hand\\)`));
  assert.match(r.stdout, /^main claude-main: no drift$/m);
});

test('diff shows the server union, conflicts and mcpSkip exclusions, and exits 1 on drift', () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: { ...B_ENTRY, mcpSkip: ['alpha'] } });
  mainConfig(dir, { ...oauth('nebi@example.com', 'Nebi Org', 'org-nebi'), mcpServers: { alpha: { url: 'https://a' }, keep: { url: 'https://k' }, clash: { url: 'https://x' } } });
  cfgIn(dir, '.claude-b', { ...oauth('omer@example.com', 'Omer Org', 'org-omer'), mcpServers: { beta: { url: 'https://b' }, keep: { url: 'https://k' }, clash: { url: 'https://y' } } });
  linkAll(dir, '.claude-b');
  const r = run(dir, ['diff']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /MCP beta: missing at user scope \(sync copies it from b\)/);
  assert.ok(!r.stdout.includes('MCP alpha'), 'mcpSkip keeps alpha out of the missing plan');
  assert.match(r.stdout, /conflict: user MCP "clash" differs between accounts; pick one and run claude-accounts mcp add-json/);
});

test('diff flags a remote MCP that signs in with a fixed key header; mcp add warns before adding one', SYMLINKS, () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  const keyed = { fal: { type: 'http', url: 'https://mcp.example/relay', headers: { Authorization: 'Key secret' } }, plain: { type: 'http', url: 'https://p' } };
  mainConfig(dir, { ...oauth('nebi@example.com', 'Nebi Org', 'org-nebi'), mcpServers: keyed });
  cfgIn(dir, '.claude-b', { ...oauth('omer@example.com', 'Omer Org', 'org-omer'), mcpServers: keyed });
  linkAll(dir, '.claude-b');
  const r = run(dir, ['diff']);
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /MCP fal: signs in with a fixed Authorization header; calls bill that key, not a plan login/);
  assert.ok(!r.stdout.includes('MCP plain:'), 'a server without a key header is not flagged');
  assert.ok(!r.stdout.includes('secret'), 'the key value is never printed');

  const stub = stubBin('keyhdr');
  const add = run(dir, ['mcp', 'add-json', '-s', 'user', 'fal', JSON.stringify(keyed.fal)], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /WARNING: fal gets a fixed Authorization header/);
  const header = run(dir, ['mcp', 'add', '-s', 'user', '-H', 'X-API-Key: k', 'srv', 'https://x'], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
  assert.match(header.stdout, /WARNING: srv gets a fixed X-API-Key header/);
});

test('diff exits 0 when clean and lists project-scope MCP drift informationally only', SYMLINKS, () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  const servers = { alpha: { url: 'https://a' } };
  mainConfig(dir, { ...oauth('nebi@example.com', 'Nebi Org', 'org-nebi'), mcpServers: servers, projects: { [path.join(dir, 'work', 'shop')]: { mcpServers: { psrv: {} } } } });
  cfgIn(dir, '.claude-b', { ...oauth('omer@example.com', 'Omer Org', 'org-omer'), mcpServers: servers });
  linkAll(dir, '.claude-b');
  const r = run(dir, ['diff']);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /^main claude-main: no drift$/m);
  assert.match(r.stdout, /^b claude-b: no drift$/m);
  assert.match(r.stdout, /Project-scope MCP servers on some accounts only/);
  assert.match(r.stdout, /~\/work\/shop: psrv on main, not on b/);
});

test('sync --dry-run prints the plan but creates no symlink and spawns nothing', SYMLINKS, () => {
  const dir = syncFixture();
  const stub = stubBin('dry');
  const r = run(dir, ['sync', '--dry-run'], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`b: link ${escapeRegExp(path.join(dir, '.claude-b', 'skills'))} -> ${escapeRegExp(path.join(dir, '.claude', 'skills'))} \\(dry run\\)`));
  assert.match(r.stdout, /b: add user MCP alpha \(from main\) \(dry run\)/);
  assert.match(r.stdout, /left alone \(conflict\): clash/);
  assert.ok(!r.stdout.includes('in sync'), 'a dry run never claims sync');
  assert.equal(fs.existsSync(path.join(dir, '.claude-b', 'skills')), false, 'no symlink created');
  assert.equal(fs.existsSync(stub.log), false, 'no claude spawned');
});

test('sync links fixable entries and runs `claude mcp add-json -s user` with each account env; failures exit 1', SYMLINKS, () => {
  {
    const dir = syncFixture();
    const stub = stubBin('sync');
    const r = run(dir, ['sync'], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /in sync/);
    assert.match(r.stdout, /left alone \(conflict\): clash/);
    const link = path.join(dir, '.claude-b', 'skills');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'fixable link created');
    assert.equal(fs.readlinkSync(link), path.join(dir, '.claude', 'skills'));
    const log = fs.readFileSync(stub.log, 'utf8');
    assert.ok(log.includes('call: mcp add-json -s user alpha {"url":"https://alpha.example/mcp"}'), log);
    assert.ok(log.includes(`config: ${path.join(dir, '.claude-b')}`), 'spawned with the account CLAUDE_CONFIG_DIR');
    assert.equal((log.match(/^call: /gm) ?? []).length, 1, 'only b misses alpha');
    assert.ok(!log.includes('clash'), 'conflicts are never pushed');
  }
  {
    const dir = syncFixture();
    const stub = stubBin('syncfail');
    const r = run(dir, ['sync'], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log, NEBI_STUB_FAIL: '1' } });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /failed: boom: stub refused/);
    assert.match(r.stdout, /1 step\(s\) failed/);
    assert.ok(!r.stdout.includes('in sync'));
  }
});

test('unknown commands and bad mcp verbs die with usage, exit 2', () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY });
  mainConfig(dir, cfgOk());
  const unknown = run(dir, ['frobnicate']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^claude-accounts: usage: claude-accounts \[status\|diff\|sync \[--dry-run\]\|probe\|refresh\|mcp add\|add-json\|remove \.\.\.\|add <id> \.\.\.\]\n$/);
  for (const args of [['mcp'], ['mcp', 'list'], ['mcp', 'get', 'x']]) {
    const r = run(dir, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /mcp supports add, add-json and remove/);
  }
});

test('mcp takes the server name past valued options; mcpSkip skips add but not remove', { skip: process.platform === 'win32' }, () => {
  const args = ['mcp', 'add', '-s', 'user', '-e', 'TOKEN=abc', '-H', 'X-Auth: 1', 'srvname', 'https://x.example/mcp'];
  // b skips the real name: only main spawns claude.
  const dirA = home();
  registry(dirA, { main: MAIN_ENTRY, b: { ...B_ENTRY, mcpSkip: ['srvname'] } });
  mainConfig(dirA, cfgOk());
  cfgIn(dirA, '.claude-b', cfgOk('omer@example.com', 'Omer Org', 'org-omer'));
  const stubA = stubBin('mcpa');
  const rA = run(dirA, args, { bin: stubA.bin, env: { NEBI_STUB_LOG: stubA.log } });
  assert.equal(rA.status, 0, rA.stderr);
  assert.match(rA.stdout, /^b: skipped \(mcpSkip\)$/m);
  const logA = fs.readFileSync(stubA.log, 'utf8');
  assert.equal((logA.match(/^call: /gm) ?? []).length, 1, 'only main spawned claude');
  assert.ok(logA.includes('call: mcp add -s user -e TOKEN=abc -H X-Auth: 1 srvname https://x.example/mcp'), logA);
  assert.ok(logA.includes('config: <unset>'), 'main runs without CLAUDE_CONFIG_DIR');

  // b skips only an option VALUE: the extracted name is still srvname, so both run.
  const dirB = home();
  registry(dirB, { main: MAIN_ENTRY, b: { ...B_ENTRY, mcpSkip: ['abc'] } });
  mainConfig(dirB, cfgOk());
  cfgIn(dirB, '.claude-b', cfgOk('omer@example.com', 'Omer Org', 'org-omer'));
  const stubB = stubBin('mcpb');
  const rB = run(dirB, args, { bin: stubB.bin, env: { NEBI_STUB_LOG: stubB.log } });
  assert.equal(rB.status, 0, rB.stderr);
  assert.ok(!rB.stdout.includes('skipped'), rB.stdout);
  const logB = fs.readFileSync(stubB.log, 'utf8');
  assert.equal((logB.match(/^call: /gm) ?? []).length, 2);
  assert.ok(logB.includes(`config: ${path.join(dirB, '.claude-b')}`), logB);

  // remove ignores mcpSkip entirely.
  const stubC = stubBin('mcpc');
  const rC = run(dirA, ['mcp', 'remove', 'srvname'], { bin: stubC.bin, env: { NEBI_STUB_LOG: stubC.log } });
  assert.equal(rC.status, 0, rC.stderr);
  assert.ok(!rC.stdout.includes('skipped'));
  const logC = fs.readFileSync(stubC.log, 'utf8');
  assert.equal((logC.match(/^call: mcp remove srvname$/gm) ?? []).length, 2, logC);
});

test("mcp with '-' reads the JSON from stdin and forwards it to every account; failures exit 1", { skip: process.platform === 'win32' }, () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, cfgOk());
  cfgIn(dir, '.claude-b', cfgOk('omer@example.com', 'Omer Org', 'org-omer'));
  const payload = '{"url":"https://x.example/mcp"}';
  const stub = stubBin('stdin');
  const r = run(dir, ['mcp', 'add-json', '-s', 'user', 'srv2', '-'], {
    input: payload, bin: stub.bin, env: { NEBI_STUB_LOG: stub.log, NEBI_STUB_STDIN: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const log = fs.readFileSync(stub.log, 'utf8');
  assert.equal((log.match(/^stdin: /gm) ?? []).length, 2, 'both accounts received the stdin JSON');
  assert.ok(log.includes(`stdin: ${payload}`), log);
  assert.match(r.stdout, /^main claude-main: ok /m);

  const fail = stubBin('stdinfail');
  const r2 = run(dir, ['mcp', 'add-json', '-s', 'user', 'srv2', '-'], {
    input: payload, bin: fail.bin, env: { NEBI_STUB_LOG: fail.log, NEBI_STUB_STDIN: '1', NEBI_STUB_FAIL: '1' },
  });
  assert.equal(r2.status, 1);
  assert.equal((r2.stdout.match(/: failed /g) ?? []).length, 2, r2.stdout);
});

test('status renders the header and one row per account, with conflicts and probe columns', SYMLINKS, () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, { ...oauth('nebi@example.com', 'Nebi Org', 'org-nebi'), mcpServers: { alpha: { url: 'https://a' }, keep: { url: 'https://k' }, clash: { url: 'https://x' } } });
  cfgIn(dir, '.claude-b', { ...oauth('omer@example.com', 'Omer Org', 'org-omer'), mcpServers: { alpha: { url: 'https://a' }, keep: { url: 'https://k' }, clash: { url: 'https://y' } } });
  linkAll(dir, '.claude-b');
  write(path.join(dir, '.claude', 'settings.json'), {
    model: 'opus-x', autoUpdatesChannel: 'beta',
    enabledPlugins: { p1: true, p2: false },
    deniedMcpServers: [{ serverName: 'bad-srv' }, { serverUrl: 'https://denied.example' }],
  });
  write(path.join(dir, '.agents', 'nebi', 'accounts-probe.json'), {
    main: { at: '2026-01-02T03:04:05.000Z', total: '12.3k', mcpTools: 7, servers: 2, connectors: ['claude_ai_Slack'] },
  });
  const stub = stubBin('status');
  const r = run(dir, [], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Claude Code 9\.9\.9 \(one binary for every account\) · channel beta · model opus-x$/m);
  assert.match(r.stdout, /Shared by every account: 1 plugins on \(1 off\) · 3 user MCP servers in the union · 2 servers denied/);
  const rowMain = r.stdout.split('\n').find((l) => l.startsWith('main '));
  assert.ok(rowMain, r.stdout);
  assert.ok(rowMain.includes('ok nebi@example.com · Nebi Org'), rowMain);
  assert.ok(rowMain.includes('max 20x') && rowMain.includes('none'), rowMain);
  assert.ok(rowMain.includes('12.3k') && rowMain.includes('7 / 2') && rowMain.includes('2026-01-02 03:04'), rowMain);
  const rowB = r.stdout.split('\n').find((l) => l.startsWith('b '));
  assert.ok(rowB && rowB.includes('ok omer@example.com · Omer Org') && rowB.includes('never'), rowB);
  assert.match(r.stdout, /^Conflicts \(same name, different config\): clash$/m);
  // The explicit subcommand behaves like the default.
  assert.equal(run(dir, ['status'], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } }).status, 0);
});

test('probe runs each launcher, parses the /context report, and records failures without failing the run', { skip: process.platform === 'win32' }, () => {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, cfgOk());
  cfgIn(dir, '.claude-b', cfgOk('omer@example.com', 'Omer Org', 'org-omer'));
  const bin = path.join(temp, `bin-probe-${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const report = {
    result: [
      '| mcp__alpha__a | alpha | 2 |',
      '| mcp__alpha__b | alpha | 1 |',
      '| mcp__claude_ai_Slack__post | claude_ai_Slack | 4 |',
      '**Tokens:** 12.3k',
      '| MCP server instructions | 1.2k |',
    ].join('\n'),
    total_cost_usd: 0,
  };
  stubLauncher(bin, 'claude-main', report);
  stubLauncherFail(bin, 'claude-b', 'boom: launcher exploded');
  const r = run(dir, ['probe'], { bin });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /main: 12\.3k tokens at start · 3 MCP tools from 2 servers · instructions 1\.2k · cost 0/);
  assert.match(r.stdout, /b: probe failed \(boom: launcher exploded\)/);
  const probes = JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'nebi', 'accounts-probe.json'), 'utf8'));
  assert.equal(probes.main.total, '12.3k');
  assert.equal(probes.main.mcpTools, 3);
  assert.equal(probes.main.servers, 2);
  assert.equal(probes.main.serverInstructions, '1.2k');
  assert.deepEqual(probes.main.connectors, ['claude_ai_Slack']);
  assert.deepEqual(probes.main.byServer, { alpha: 2, claude_ai_Slack: 1 });
  assert.equal(probes.b, undefined, 'a failed probe records nothing');
  assert.ok(fs.existsSync(path.join(dir, '.agents', 'nebi', 'probe')), 'the probe cwd was created');
});

// ---- add -------------------------------------------------------------------------

// A home with main and b set up and in sync, plus ~/.local/bin/claude-profile; `profile` is its text.
function addFixture(profile = '#!/usr/bin/env python3\nLAUNCHER = {"main": "claude-main"}\n') {
  const dir = home();
  registry(dir, { main: MAIN_ENTRY, b: B_ENTRY });
  mainConfig(dir, { ...oauth('nebi@example.com', 'Nebi Org', 'org-nebi'), mcpServers: { alpha: { url: 'https://alpha.example/mcp' } } });
  cfgIn(dir, '.claude-b', { ...oauth('omer@example.com', 'Omer Org', 'org-omer'), mcpServers: { alpha: { url: 'https://alpha.example/mcp' } } });
  linkAll(dir, '.claude-b');
  write(path.join(dir, '.local', 'bin', 'claude-profile'), profile);
  return dir;
}
const ADD = ['add', 'work', '--launcher', 'claude-work', '--config-dir', '~/.claude-work', '--label', 'Work'];
const regOf = (dir) => path.join(dir, '.agents', 'nebi', 'accounts.json');

test('add --dry-run prints every step and writes nothing', SYMLINKS, () => {
  const dir = addFixture();
  const before = fs.readFileSync(regOf(dir), 'utf8');
  const stub = stubBin('adddry');
  const r = run(dir, [...ADD, '--dry-run'], { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], `work: registry entry {"launcher":"claude-work","label":"Work","configDir":"~/.claude-work","mcpSkip":[]} in ${regOf(dir)} (dry run)`);
  assert.equal(lines[1], `work: config folder ${path.join(dir, '.claude-work')} (dry run)`);
  assert.equal(lines[2], `work: launcher ${path.join(dir, '.local/bin/claude-work')} -> ${path.join(dir, '.local/bin/claude-profile')} (dry run)`);
  for (const name of SHARED) assert.ok(lines.includes(`work: link ${path.join(dir, '.claude-work', name)} -> ${path.join(dir, '.claude', name)} (dry run)`), name);
  assert.match(r.stdout, /^work: add user MCP alpha \(from main\) \(dry run\)$/m);
  assert.ok(!/^(main|b):/m.test(r.stdout), 'sync touches only the new account');
  assert.match(r.stdout, /^WARNING: .*claude-profile keeps its own account table and does not know claude-work/m);
  assert.match(r.stdout, /^Left for you: log in\. Run claude-work auth login /m);
  assert.equal(fs.readFileSync(regOf(dir), 'utf8'), before, 'registry unchanged');
  assert.ok(!fs.existsSync(path.join(dir, '.claude-work')), 'no config folder');
  assert.ok(!fs.existsSync(path.join(dir, '.local', 'bin', 'claude-work')), 'no launcher');
  assert.ok(!fs.existsSync(stub.log), 'claude never ran');
});

test('add writes the entry, makes the folder and launcher, and syncs only the new account', SYMLINKS, () => {
  // A claude-profile that reads launchers from the registry: no warning.
  const dir = addFixture('#!/usr/bin/env python3\nlauncher = entry.get("launcher")\n');
  const stub = stubBin('add');
  const r = run(dir, ADD, { bin: stub.bin, env: { NEBI_STUB_LOG: stub.log } });
  assert.equal(r.status, 0, r.stderr);
  const saved = JSON.parse(fs.readFileSync(regOf(dir), 'utf8'));
  assert.deepEqual(Object.keys(saved.accounts), ['main', 'b', 'work']);
  assert.deepEqual(saved.accounts.main, MAIN_ENTRY, 'other entries kept as they were');
  assert.deepEqual(saved.accounts.work, { launcher: 'claude-work', label: 'Work', configDir: '~/.claude-work', mcpSkip: [] });
  assert.ok(fs.statSync(path.join(dir, '.claude-work')).isDirectory());
  assert.equal(fs.readlinkSync(path.join(dir, '.local', 'bin', 'claude-work')), path.join(dir, '.local', 'bin', 'claude-profile'));
  for (const name of SHARED) assert.equal(fs.readlinkSync(path.join(dir, '.claude-work', name)), path.join(dir, '.claude', name), name);
  const log = fs.readFileSync(stub.log, 'utf8');
  assert.equal((log.match(/^call: /gm) ?? []).length, 1, 'one MCP server copied');
  assert.match(log, /^call: mcp add-json -s user alpha /m);
  assert.ok(log.includes(`config: ${path.join(dir, '.claude-work')}`), 'into the new account');
  assert.ok(!r.stdout.includes('WARNING'), r.stdout);
  assert.match(r.stdout, /^in sync$/m);

  // Run again: the account is there now.
  const again = run(dir, ADD, { bin: stub.bin });
  assert.equal(again.status, 2);
  assert.match(again.stderr, /account work is already in the registry/);
});

test('add without a registry starts one from the built-in accounts', SYMLINKS, () => {
  const dir = home();
  mainConfig(dir, cfgOk());
  write(path.join(dir, '.local', 'bin', 'claude-profile'), 'launcher = entry.get("launcher")\n');
  const r = run(dir, ['add', 'e', '--launcher', 'claude-work', '--config-dir', `${dir}/.claude-work`]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\(new file, with the built-in accounts\)/);
  const saved = JSON.parse(fs.readFileSync(regOf(dir), 'utf8'));
  assert.deepEqual(Object.keys(saved.accounts), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(saved.accounts.e, { launcher: 'claude-work', label: 'e', configDir: '~/.claude-work', mcpSkip: [] });
  assert.equal(saved.accounts.d.launcher, 'claude-team2');
  assert.equal(fs.statSync(regOf(dir)).mode & 0o077, 0, 'a new registry is private');
});

test('add refuses what would clash, before it writes anything', SYMLINKS, () => {
  const dir = addFixture();
  const before = fs.readFileSync(regOf(dir), 'utf8');
  fs.writeFileSync(path.join(dir, '.local', 'bin', 'claude-taken'), '#!/bin/sh\n');
  // An alias claude-profile maps to its own account by name, and a dangling link.
  fs.symlinkSync(path.join(dir, '.local', 'bin', 'claude-profile'), path.join(dir, '.local', 'bin', 'claude-a'));
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, '.local', 'bin', 'claude-gone'));
  const cases = [
    [['add'], /usage: claude-accounts add <id>/],
    [['add', 'work', '--launcher', 'claude-work'], /usage: claude-accounts add <id>/],
    [['add', 'Work', '--launcher', 'claude-work', '--config-dir', '~/.claude-work'], /account id "Work" must be/],
    [['add', 'work', '--launcher', 'work', '--config-dir', '~/.claude-work'], /launcher "work" must look like claude-<name>/],
    [['add', 'work', '--launcher', 'claude-work', '--config-dir', '~/.claude'], /is the default account's folder/],
    [['add', 'work', '--launcher', 'claude-work', '--config-dir', '~/.claude/'], /is the default account's folder/],
    [['add', 'work', '--launcher', 'claude-work', '--config-dir', '~'], /is the default account's folder/],
    [['add', 'b', '--launcher', 'claude-work', '--config-dir', '~/.claude-work'], /account b is already in the registry/],
    [['add', 'work', '--launcher', 'claude-b', '--config-dir', '~/.claude-work'], /claude-b already starts account b/],
    [['add', 'work', '--launcher', 'claude-work', '--config-dir', '/Volumes/x/.claude-b'], /account b already runs from a folder named \.claude-b/],
    [['add', 'work', '--launcher', 'claude-taken', '--config-dir', '~/.claude-work'], /claude-taken already exists; pick a launcher name/],
    [['add', 'work', '--launcher', 'claude-a', '--config-dir', '~/.claude-work'], /claude-a already exists; pick a launcher name/],
    [['add', 'work', '--launcher', 'claude-gone', '--config-dir', '~/.claude-work'], /claude-gone already exists; pick a launcher name/],
  ];
  for (const [args, message] of cases) {
    const r = run(dir, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, message, args.join(' '));
  }
  fs.rmSync(path.join(dir, '.local', 'bin', 'claude-profile'));
  assert.match(run(dir, ADD).stderr, /claude-profile is missing/);
  assert.equal(fs.readFileSync(regOf(dir), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(dir, '.claude-work')));
});
