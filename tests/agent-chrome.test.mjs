import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-agent-chrome-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
// The module reads its registry folder at import: point it at the temp folder first.
process.env.NEBI_AGENT_CHROME_HOME = path.join(temp, 'agents');
const { plistFor, resolveAgent, seedProfile } = await import('../claude-home/nebi/agent-chrome.mjs');

// seedProfile copies with rsync, which ships with macOS and most Linux but not Windows; profile seeding is a macOS feature.
const NO_RSYNC = spawnSync('rsync', ['--version']).error ? 'rsync is not installed here (profile seeding is macOS-only)' : false;
const write = (file, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const REGISTRY = { version: 1, default: 'main', browsers: {
  main: { profile: 'Default', port: 9300, label: 'Main' },
  shop: { profile: 'Profile 3', port: 9301, label: 'Shop' },
} };
// No Claude account any route file knows, so only a project's own browser.json routes.
const NO_ACCOUNT = { CLAUDE_CONFIG_DIR: path.join(temp, 'unknown-account') };

function repo(name, browser) {
  const dir = path.join(temp, name);
  spawnSync('git', ['init', '-q', dir]);
  if (browser) write(path.join(dir, '.claude', 'browser.json'), JSON.stringify({ version: 1, ...browser }));
  return dir;
}

test('a project gets the agent browser copied from its route\'s Chrome profile, others get the default', () => {
  const shop = repo('shop-repo', { label: 'Shop Chrome', chromeProfile: 'Profile 3', claudeAccount: 'b' });
  const agent = resolveAgent(path.join(shop, 'src'), { env: NO_ACCOUNT, registry: REGISTRY });
  assert.deepEqual({ name: agent.name, port: agent.port, label: agent.label }, { name: 'shop', port: 9301, label: 'Shop' });
  assert.equal(agent.launchLabel, 'com.nebi.agent-chrome.shop');
  assert.equal(resolveAgent(repo('plain-repo'), { env: NO_ACCOUNT, registry: REGISTRY }).name, 'main');
  const stray = repo('stray-repo', { label: 'Other', chromeProfile: 'Profile 9' });
  assert.equal(resolveAgent(stray, { env: NO_ACCOUNT, registry: REGISTRY }).name, 'main', 'an unknown profile falls back to the default');
  assert.equal(resolveAgent(stray, { env: NO_ACCOUNT, registry: { version: 1, browsers: {} } }), null);
});

test('the launchd job runs Chrome on its own folder and localhost port, restarts after a crash, not after a quit', () => {
  const agent = resolveAgent(repo('plist-repo'), { env: NO_ACCOUNT, registry: REGISTRY });
  const plist = plistFor(agent);
  assert.match(plist, /<key>Label<\/key><string>com\.nebi\.agent-chrome\.main<\/string>/);
  assert.ok(plist.includes(`<string>--user-data-dir=${path.join(temp, 'agents', 'main')}</string>`), plist);
  assert.match(plist, /<string>--remote-debugging-port=9300<\/string>/);
  assert.match(plist, /<string>--disable-sync<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
});

test('seeding copies site storage and settings, skips caches, tabs, history and the encrypted cookie and password stores', { skip: NO_RSYNC }, () => {
  const chrome = path.join(temp, 'Chrome');
  const source = path.join(chrome, 'Profile 3');
  write(path.join(chrome, 'Local State'), JSON.stringify({ profile: { info_cache: { 'Profile 3': { name: 'Shop', avatar_icon: 'x' }, Default: { name: 'Mine' } }, last_used: 'Profile 3' } }));
  write(path.join(source, 'Preferences'), JSON.stringify({ profile: { name: 'Shop', exit_type: 'Crashed' }, session: { restore_on_startup: 1 }, keep: true }));
  for (const kept of ['Local Storage/leveldb/000003.log', 'IndexedDB/https_example.com_0.indexeddb.leveldb/CURRENT', 'Bookmarks', 'Web Data']) write(path.join(source, kept));
  for (const skipped of ['Cache/Cache_Data/f_000001', 'Service Worker/CacheStorage/x', 'Cookies', 'Network/Cookies', 'Login Data', 'History', 'Sessions/Session_1', 'Current Session', 'Extensions/abc/1.0/manifest.json', 'File System/000/t/00/x']) write(path.join(source, skipped));

  const dir = path.join(temp, 'agents', 'shop');
  seedProfile(source, dir, 'Shop');
  const copy = path.join(dir, 'Default');
  for (const kept of ['Local Storage/leveldb/000003.log', 'IndexedDB/https_example.com_0.indexeddb.leveldb/CURRENT', 'Bookmarks', 'Web Data']) assert.ok(fs.existsSync(path.join(copy, kept)), kept);
  for (const skipped of ['Cache', 'Service Worker', 'Cookies', 'Network', 'Login Data', 'History', 'Sessions', 'Current Session', 'Extensions', 'File System']) assert.ok(!fs.existsSync(path.join(copy, skipped)), skipped);

  const prefs = JSON.parse(fs.readFileSync(path.join(copy, 'Preferences'), 'utf8'));
  assert.deepEqual([prefs.profile.name, prefs.profile.exit_type, prefs.session.restore_on_startup, prefs.keep], ['Agent · Shop', 'Normal', 5, true]);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8'));
  assert.deepEqual(Object.keys(state.profile.info_cache), ['Default']);
  assert.deepEqual([state.profile.info_cache.Default.name, state.profile.info_cache.Default.avatar_icon, state.profile.last_used], ['Agent · Shop', 'x', 'Default']);
});

// ---- registry reads, port probing, the launchd spawn path and the CLI (child processes) ----
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { readRegistry, isUp, portBusy, ensureRunning } = await import('../claude-home/nebi/agent-chrome.mjs');
const MODULE = fileURLToPath(new URL('../claude-home/nebi/agent-chrome.mjs', import.meta.url));
const REGISTRY_FILE = path.join(temp, 'agents', 'agents.json');

// A fake launchctl that logs every call, and can start a fake DevTools server when a job is bootstrapped.
const fakebin = path.join(temp, 'fakebin');
fs.mkdirSync(fakebin, { recursive: true });
fs.writeFileSync(path.join(fakebin, 'devtools-server.cjs'), `'use strict';
const http = require('node:http');
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ Browser: 'HeadlessChrome/999 (fake)', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
  } else {
    res.statusCode = 404;
    res.end('nope');
  }
}).listen(port, '127.0.0.1');
`);
fs.writeFileSync(path.join(fakebin, 'launchctl'), `#!/bin/sh
echo "launchctl $*" >> "\${FAKE_LAUNCHCTL_LOG:-/dev/null}"
if [ "$1" = "bootstrap" ] && [ "\${FAKE_LAUNCHCTL_START_SERVER:-}" = "1" ] && [ -f "$3" ]; then
  port=$(sed -n 's/.*remote-debugging-port=\\([0-9][0-9]*\\).*/\\1/p' "$3" | head -n 1)
  if [ -n "$port" ]; then
    ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(fakebin, 'devtools-server.cjs'))} "$port" >/dev/null 2>&1 </dev/null &
    echo $! > "\${FAKE_LAUNCHCTL_LOG}.serverpid"
  fi
fi
exit 0
`);
fs.chmodSync(path.join(fakebin, 'launchctl'), 0o755);
process.env.PATH = `${fakebin}:${process.env.PATH}`;

const freePort = () => new Promise((resolve) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

const devtoolsServerOn = (port = 0) => new Promise((resolve, reject) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ Browser: 'HeadlessChrome/999 (test)' })); }
    else { res.statusCode = 404; res.end(); }
  });
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});

// Runs the module as a CLI in a child process whose home is a disposable folder.
function runCli (home, args, { cwd, extraEnv = {} } = {}) {
  const bootstrap = [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `os.homedir = () => ${JSON.stringify(home)};`,
    'syncBuiltinESMExports();',
    `process.argv = [process.argv[0], ${JSON.stringify(MODULE)}, ...JSON.parse(process.env.NEBI_TEST_ARGV)];`,
    // NEBI_TEST_SERVE_PORT: the child serves a fake DevTools endpoint itself (a parent-process
    // server cannot answer while spawnSync blocks this process's event loop).
    `if (process.env.NEBI_TEST_SERVE_PORT) { const http = await import('node:http'); http.createServer((req, res) => { if (req.url === '/json/version') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ Browser: 'HeadlessChrome/999 (test)' })); } else { res.statusCode = 404; res.end(); } }).listen(Number(process.env.NEBI_TEST_SERVE_PORT), '127.0.0.1').unref(); }`,
    `await import(${JSON.stringify(pathToFileURL(MODULE).href)});`,
  ].join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    encoding: 'utf8',
    cwd,
    env: {
      ...process.env,
      NEBI_TEST_ARGV: JSON.stringify(args),
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      NEBI_AGENT_CHROME_HOME: path.join(home, '.agents', 'nebi', 'agent-chrome'),
      NEBI_CHROME_DATA: path.join(home, 'Chrome Data'),
      FAKE_LAUNCHCTL_LOG: path.join(home, 'launchctl.log'),
      PATH: `${fakebin}:${process.env.PATH}`,
      ...extraEnv,
    },
  });
}

test('readRegistry falls back to an empty registry when agents.json is missing, malformed or not a browser map', () => {
  fs.rmSync(REGISTRY_FILE, { force: true });
  assert.deepEqual(readRegistry(), { version: 1, default: null, browsers: {} }, 'missing file');
  write(REGISTRY_FILE, '{ not json');
  assert.deepEqual(readRegistry(), { version: 1, default: null, browsers: {} }, 'malformed JSON');
  write(REGISTRY_FILE, JSON.stringify({ version: 1, browsers: 'nope' }));
  assert.deepEqual(readRegistry(), { version: 1, default: null, browsers: {} }, 'browsers that is not an object');
  const good = { version: 1, default: 'main', browsers: { main: { profile: 'Default', port: 9300, label: 'Main' } } };
  write(REGISTRY_FILE, JSON.stringify(good));
  assert.deepEqual(readRegistry(), good, 'a valid registry is returned as-is');
  fs.rmSync(REGISTRY_FILE, { force: true });
  assert.deepEqual(readRegistry(), { version: 1, default: null, browsers: {} }, 'missing again after removal');
});

test('readRegistry treats an array "browsers" as malformed', () => {
  write(REGISTRY_FILE, JSON.stringify({ version: 1, browsers: ['a', 'b'] }));
  try {
    assert.deepEqual(readRegistry(), { version: 1, default: null, browsers: {} });
  } finally {
    fs.rmSync(REGISTRY_FILE, { force: true });
  }
});

test('resolveAgent reads agents.json when no registry is passed, and falls back to the first entry when no default names one', () => {
  fs.rmSync(REGISTRY_FILE, { force: true });
  const plain = path.join(temp, 'plain-folder');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(resolveAgent(plain, { env: NO_ACCOUNT }), null, 'no registry file means no agent');
  const browsers = {
    alpha: { profile: 'Default', port: 9400 },
    beta: { profile: 'Profile 3', port: 9401, label: 'Beta' },
  };
  write(REGISTRY_FILE, JSON.stringify({ version: 1, browsers }));
  try {
    const first = resolveAgent(plain, { env: NO_ACCOUNT });
    assert.equal(first.name, 'alpha', 'no default key: the first entry wins');
    assert.equal(first.label, 'alpha', 'a missing label defaults to the name');
    write(REGISTRY_FILE, JSON.stringify({ version: 1, default: 'ghost', browsers }));
    assert.equal(resolveAgent(plain, { env: NO_ACCOUNT }).name, 'alpha', 'a default naming no browser also falls back to the first entry');
    write(REGISTRY_FILE, JSON.stringify({ version: 1, default: 'beta', browsers }));
    const beta = resolveAgent(plain, { env: NO_ACCOUNT });
    assert.equal(beta.name, 'beta');
    assert.equal(beta.label, 'Beta');
    const shop = repo('file-shop', { label: 'Shop', chromeProfile: 'Profile 3' });
    assert.equal(resolveAgent(shop, { env: NO_ACCOUNT }).name, 'beta', 'a project route still wins over the default');
  } finally {
    fs.rmSync(REGISTRY_FILE, { force: true });
  }
});

test('isUp and portBusy against real local listeners', async () => {
  const up = await devtoolsServerOn();
  const grumpy = await new Promise((resolve) => {
    const server = http.createServer((req, res) => { res.statusCode = 500; res.end('err'); });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
  const silent = await new Promise((resolve) => {
    const server = net.createServer(() => {}); // accepts TCP but never answers HTTP
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
  const closed = await freePort();
  try {
    assert.equal(await isUp(up.address().port), true, 'a 200 on /json/version means up');
    assert.equal(await portBusy(up.address().port), true);
    assert.equal(await isUp(grumpy.port), false, 'a 500 is not a DevTools answer');
    assert.equal(await portBusy(grumpy.port), true, 'portBusy is true for any listener, not just Chrome');
    assert.equal(await isUp(silent.port), false, 'a listener that never answers times out instead of hanging');
    assert.equal(await portBusy(silent.port), true);
    assert.equal(await isUp(closed), false, 'closed port');
    assert.equal(await portBusy(closed), false, 'closed port');
  } finally {
    up.close(); grumpy.server.close(); silent.server.close();
  }
});

test('ensureRunning skips launchd when the port already answers, and kickstarts the job when the port comes up during the wait', { skip: process.platform === 'win32' }, async () => {
  const log = path.join(temp, 'launchctl-direct.log');
  fs.rmSync(log, { force: true });
  process.env.FAKE_LAUNCHCTL_LOG = log;
  const up = await devtoolsServerOn();
  const registry = { version: 1, default: 'hot', browsers: {
    hot: { profile: 'Default', port: up.address().port, label: 'Hot' },
    cold: { profile: 'Default', port: 1, label: 'Cold' },
  } };
  try {
    const hot = resolveAgent(temp, { env: NO_ACCOUNT, registry });
    assert.equal(await ensureRunning(hot), true);
    assert.ok(!fs.existsSync(log), 'no launchctl call when the browser is already up');
    const coldPort = await freePort();
    registry.browsers.cold.port = coldPort;
    registry.default = 'cold';
    const cold = resolveAgent(temp, { env: NO_ACCOUNT, registry });
    assert.equal(cold.launchLabel, 'com.nebi.agent-chrome.cold');
    const pending = ensureRunning(cold);
    await new Promise((resolve) => setTimeout(resolve, 400)); // let it reach waitUp after the kickstart
    const late = await devtoolsServerOn(coldPort);
    try {
      assert.equal(await pending, true, 'waitUp sees the port come up');
      assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`launchctl kickstart gui/${process.getuid()}/com\\.nebi\\.agent-chrome\\.cold`));
    } finally {
      late.close();
    }
  } finally {
    up.close();
    delete process.env.FAKE_LAUNCHCTL_LOG;
  }
});

test('plistFor escapes XML special characters in the job label and the user-data-dir', () => {
  const agent = { name: 'x', port: 9600, label: 'L', profile: 'Default', dir: '/tmp/agent & <dir>', launchLabel: 'com.nebi.agent-chrome.x&<y>' };
  const plist = plistFor(agent);
  assert.ok(plist.includes('<string>com.nebi.agent-chrome.x&amp;&lt;y&gt;</string>'), plist);
  assert.ok(plist.includes('<string>--user-data-dir=/tmp/agent &amp; &lt;dir&gt;</string>'), plist);
  assert.ok(!plist.includes('x&<y>'));
});

test('re-seeding over an existing copy deletes stale files, restores changed ones, keeps excluded stores and re-normalizes Preferences', { skip: NO_RSYNC }, () => {
  const source = path.join(temp, 'idem-chrome', 'Default');
  write(path.join(source, 'Preferences'), JSON.stringify({ profile: { name: 'Mine', exit_type: 'Crashed' } }));
  write(path.join(source, 'Bookmarks'), 'original-bookmarks');
  write(path.join(source, 'Local Storage', 'leveldb', '000003.log'), 'ls');
  const dir = path.join(temp, 'agents', 'idem');
  seedProfile(source, dir, 'Idem');
  const copy = path.join(dir, 'Default');
  write(path.join(copy, 'Stale', 'old.txt'), 'stale');
  write(path.join(copy, 'Bookmarks'), 'corrupted');
  write(path.join(copy, 'Cookies'), 'cookies-from-signing-in');
  fs.writeFileSync(path.join(source, 'Bookmarks'), 'updated-bookmarks');
  fs.rmSync(path.join(source, 'Local Storage'), { recursive: true, force: true });
  fs.writeFileSync(path.join(copy, 'Preferences'), JSON.stringify({ profile: { name: 'Corrupted', exit_type: 'Crashed' }, session: { restore_on_startup: 1 } }));
  seedProfile(source, dir, 'Idem');
  assert.ok(!fs.existsSync(path.join(copy, 'Stale')), 'rsync --delete removes files the source no longer has');
  assert.ok(!fs.existsSync(path.join(copy, 'Local Storage')), 'deleted source files disappear from the copy');
  assert.equal(fs.readFileSync(path.join(copy, 'Bookmarks'), 'utf8'), 'updated-bookmarks', 'changed files are refreshed');
  assert.equal(fs.readFileSync(path.join(copy, 'Cookies'), 'utf8'), 'cookies-from-signing-in', 'excluded stores (cookies from signing in inside the copy) survive re-seeding');
  const prefs = JSON.parse(fs.readFileSync(path.join(copy, 'Preferences'), 'utf8'));
  assert.deepEqual([prefs.profile.name, prefs.profile.exit_type, prefs.session.restore_on_startup], ['Agent · Idem', 'Normal', 5]);
});

test('seeding a profile with no Preferences and no Local State writes sane defaults', { skip: NO_RSYNC }, () => {
  const source = path.join(temp, 'bare-chrome', 'Default');
  fs.mkdirSync(source, { recursive: true });
  const dir = path.join(temp, 'agents', 'bare');
  seedProfile(source, dir, 'Bare');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8')), {
    profile: { name: 'Agent · Bare', exit_type: 'Normal', exited_cleanly: true },
    session: { restore_on_startup: 5 },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8')), {
    profile: { info_cache: { Default: { name: 'Agent · Bare' } }, last_used: 'Default', last_active_profiles: ['Default'], profiles_order: ['Default'] },
  });
});

test('sync-logins is gone, even with the old unlock, and points agents to the vault', () => {
  const home = path.join(temp, 'cli-sync-gone');
  for (const unlock of ['', '1']) {
    const r = runCli(home, ['sync-logins', 'main'], { extraEnv: { NEBI_ALLOW_COOKIE_SYNC: unlock } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^agent-chrome: sync-logins was removed: .*vault\.mjs fill <site> --submit/);
  }
});

test('CLI guards: unknown command, unknown name, empty registry and bad seed arguments all exit 1 with a message', () => {
  const home = path.join(temp, 'cli-guards');
  let r = runCli(home, ['bogus']);
  assert.equal(r.status, 1); assert.match(r.stderr, /usage: agent-chrome/);
  r = runCli(home, ['start', 'ghost']);
  assert.equal(r.status, 1); assert.match(r.stderr, /no agent browser named "ghost"/);
  r = runCli(home, ['start']);
  assert.equal(r.status, 1); assert.match(r.stderr, /no agent browsers yet/);
  r = runCli(home, ['seed', 'Bad_Name', '--profile', 'Default', '--port', '9500']);
  assert.equal(r.status, 1); assert.match(r.stderr, /name: lowercase letters/);
  r = runCli(home, ['seed', 'x', '--profile', 'Default']);
  assert.equal(r.status, 1); assert.match(r.stderr, /--port: a free port/);
  r = runCli(home, ['seed', 'x', '--profile', 'Default', '--port', '80']);
  assert.equal(r.status, 1); assert.match(r.stderr, /--port: a free port/);
  r = runCli(home, ['seed', 'x', '--port', '9500']);
  assert.equal(r.status, 1); assert.match(r.stderr, /--profile: the Chrome profile folder/);
  write(path.join(home, 'Chrome Data', 'Default', 'Preferences'), '{}');
  r = runCli(home, ['seed', 'x', '--profile', 'Nope', '--port', '9500']);
  assert.equal(r.status, 1); assert.match(r.stderr, /no Chrome profile at/);
  // a port owned by another registered browser is refused
  const agentsDir = path.join(home, '.agents', 'nebi', 'agent-chrome');
  write(path.join(agentsDir, 'agents.json'), JSON.stringify({ version: 1, default: 'other', browsers: { other: { profile: 'Default', port: 9510, label: 'Other' } } }));
  r = runCli(home, ['seed', 'tester', '--profile', 'Default', '--port', '9510']);
  assert.equal(r.status, 1); assert.match(r.stderr, /port 9510 already belongs to other/);
  // re-seeding an existing copy without --force is refused
  write(path.join(agentsDir, 'tester', 'Default', 'Preferences'), '{}');
  r = runCli(home, ['seed', 'tester', '--profile', 'Default', '--port', '9511']);
  assert.equal(r.status, 1); assert.match(r.stderr, /tester is already seeded; --force/);
});

test('CLI seed copies the profile, writes a private registry and the launchd plist, and reports running once the port answers', { skip: process.platform === 'win32' }, async () => {
  const home = path.join(temp, 'cli-seed');
  write(path.join(home, 'Chrome Data', 'Profile 3', 'Preferences'), JSON.stringify({ profile: { name: 'Shop', exit_type: 'Crashed' }, session: { restore_on_startup: 1 } }));
  write(path.join(home, 'Chrome Data', 'Profile 3', 'Bookmarks'), 'bookmarks');
  write(path.join(home, 'Chrome Data', 'Local State'), JSON.stringify({ profile: { info_cache: { 'Profile 3': { name: 'Shop' } } } }));
  const port = await freePort();
  const log = path.join(home, 'launchctl.log');
  const r = runCli(home, ['seed', 'tester', '--profile', 'Profile 3', '--port', String(port), '--label', 'Tester'], {
    extraEnv: { FAKE_LAUNCHCTL_LOG: log, FAKE_LAUNCHCTL_START_SERVER: '1' },
  });
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`tester: copied Profile 3, port ${port}, running`), r.stdout);
    const registryFile = path.join(home, '.agents', 'nebi', 'agent-chrome', 'agents.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(registryFile, 'utf8')), { version: 1, default: 'tester', browsers: { tester: { profile: 'Profile 3', port, label: 'Tester' } } });
    assert.equal(fs.statSync(registryFile).mode & 0o777, 0o600, 'the registry names this Mac\'s profiles and ports, so it is private');
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.nebi.agent-chrome.tester.plist');
    assert.ok(fs.existsSync(plist), 'the launchd job is installed in the fake home, not the real one');
    assert.ok(fs.readFileSync(plist, 'utf8').includes(`--remote-debugging-port=${port}`));
    const prefs = JSON.parse(fs.readFileSync(path.join(home, '.agents', 'nebi', 'agent-chrome', 'tester', 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.profile.name, 'Agent · Tester');
    assert.ok(fs.existsSync(path.join(home, '.agents', 'nebi', 'agent-chrome', 'tester', 'Default', 'Bookmarks')));
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /launchctl bootout gui\/\d+\/com\.nebi\.agent-chrome\.tester/);
    assert.match(calls, /launchctl bootstrap gui\/\d+ .*com\.nebi\.agent-chrome\.tester\.plist/);
  } finally {
    const pidFile = `${log}.serverpid`;
    if (fs.existsSync(pidFile)) { try { process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()), 'SIGKILL') } catch {} }
  }
});

test('CLI status, resolve, start and restart against a registry with one live port', { skip: process.platform === 'win32' }, async () => {
  const home = path.join(temp, 'cli-live');
  const agentsDir = path.join(home, '.agents', 'nebi', 'agent-chrome');
  const livePort = await freePort();
  const deadPort = await freePort();
  write(path.join(agentsDir, 'agents.json'), JSON.stringify({ version: 1, default: 'main', browsers: {
    main: { profile: 'Default', port: livePort, label: 'Main' },
    spare: { profile: 'Profile 3', port: deadPort, label: 'Spare' },
  } }));
  const serve = { NEBI_TEST_SERVE_PORT: String(livePort) }; // the child itself answers on the live port
  let r = runCli(home, ['status'], { extraEnv: serve });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`main (default): Main, copy of "Default", port ${livePort}, up`), r.stdout);
  assert.ok(r.stdout.includes(`spare: Spare, copy of "Profile 3", port ${deadPort}, DOWN`), r.stdout);
  r = runCli(home, ['resolve', home]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { name: 'main', port: livePort, label: 'Main', profile: 'Default', dir: path.join(agentsDir, 'main'), launchLabel: 'com.nebi.agent-chrome.main' });
  const shop = repo('cli-shop', { label: 'Shop', chromeProfile: 'Profile 3' });
  r = runCli(home, ['resolve'], { cwd: shop });
  assert.equal(JSON.parse(r.stdout).name, 'spare', 'a project whose route names Profile 3 gets that profile\'s browser');
  const emptyHome = path.join(temp, 'cli-empty');
  r = runCli(emptyHome, []);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no agent browsers yet/, 'no command defaults to status');
  r = runCli(emptyHome, ['resolve', emptyHome]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'null', 'resolve prints null when nothing is set up');
  const log = path.join(home, 'launchctl-live.log');
  r = runCli(home, ['start'], { cwd: home, extraEnv: { ...serve, FAKE_LAUNCHCTL_LOG: log } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`main: up on port ${livePort}`), r.stdout);
  assert.ok(!fs.existsSync(log) || !fs.readFileSync(log, 'utf8').includes('kickstart'), 'start does not kick launchd when the browser already answers');
  r = runCli(home, ['restart'], { cwd: home, extraEnv: { ...serve, FAKE_LAUNCHCTL_LOG: log } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`main answers on port ${livePort}; not restarted \\(that would close every session's tabs\\)`), r.stdout);
  assert.match(r.stdout, /restart main --force/, 'the message names the way out for hung pages');
  assert.ok(!fs.existsSync(log) || !fs.readFileSync(log, 'utf8').includes('kickstart'), 'restart leaves a browser that answers alone');
  r = runCli(home, ['restart', 'main', '--force'], { cwd: home, extraEnv: { ...serve, FAKE_LAUNCHCTL_LOG: log } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`main: up on port ${livePort}`), r.stdout);
  assert.match(fs.readFileSync(log, 'utf8'), /launchctl kickstart -k gui\/\d+\/com\.nebi\.agent-chrome\.main/, 'restart --force kills and kickstarts the job');
  r = runCli(home, ['start', 'ghost']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no agent browser named "ghost"/);
});

test('restart kicks launchd only when the port is silent or --force is given', { skip: process.platform === 'win32' }, async () => {
  const { restart } = await import('../claude-home/nebi/agent-chrome.mjs');
  const server = await devtoolsServerOn();
  const port = server.address().port;
  const log = path.join(temp, 'restart-unit.log');
  process.env.FAKE_LAUNCHCTL_LOG = log;
  try {
    const agent = { name: 'unit', port, launchLabel: 'com.nebi.agent-chrome.unit' };
    assert.equal(await restart(agent), 'answering');
    assert.ok(!fs.existsSync(log), 'no launchctl call while the browser answers');
    assert.equal(await restart(agent, { force: true }), true);
    assert.match(fs.readFileSync(log, 'utf8'), /kickstart -k gui\/\d+\/com\.nebi\.agent-chrome\.unit/);
  } finally {
    delete process.env.FAKE_LAUNCHCTL_LOG;
    server.close();
  }
});

test('CLI seed keeps a browser added to the registry meanwhile, writes atomically, and stops on a registry that does not parse', { skip: NO_RSYNC || process.platform === 'win32' }, async () => {
  const home = path.join(temp, 'cli-seed-registry');
  write(path.join(home, 'Chrome Data', 'Default', 'Preferences'), JSON.stringify({ profile: { name: 'Me' } }));
  const registryFile = path.join(home, '.agents', 'nebi', 'agent-chrome', 'agents.json');
  write(registryFile, '{ not json');
  const port = await freePort();
  let r = runCli(home, ['seed', 'second', '--profile', 'Default', '--port', String(port)]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not parse as a browser registry; fix or move it/);
  assert.equal(fs.readFileSync(registryFile, 'utf8'), '{ not json', 'a broken registry is never overwritten');
  write(registryFile, JSON.stringify({ version: 1, default: 'first', browsers: { first: { profile: 'Profile 1', port: port + 1, label: 'First' } } }));
  const log = path.join(home, 'launchctl.log');
  r = runCli(home, ['seed', 'second', '--profile', 'Default', '--port', String(port), '--force'], { extraEnv: { FAKE_LAUNCHCTL_LOG: log, FAKE_LAUNCHCTL_START_SERVER: '1' } });
  const pidFile = `${log}.serverpid`;
  if (fs.existsSync(pidFile)) { try { process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()), 'SIGKILL') } catch {} }
  assert.equal(r.status, 0, r.stderr);
  const saved = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  assert.deepEqual(Object.keys(saved.browsers).sort(), ['first', 'second']);
  assert.equal(saved.default, 'first');
  assert.deepEqual(fs.readdirSync(path.dirname(registryFile)).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
});
