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
const { cookieParam, plistFor, resolveAgent, seedProfile } = await import('../claude-home/nebi/agent-chrome.mjs');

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

test('seeding copies site storage and settings, skips caches, tabs, history and the encrypted cookie and password stores', () => {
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

test('a cookie read from Nebi\'s Chrome becomes a cookie the agent Chrome accepts', () => {
  const persistent = { name: 'sid', value: 'v', domain: '.example.com', path: '/', expires: 1893456000, size: 4, httpOnly: true, secure: true, session: false, sameSite: 'Lax', priority: 'Medium', sourceScheme: 'Secure', sourcePort: 443 };
  assert.deepEqual(cookieParam(persistent), { name: 'sid', value: 'v', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', priority: 'Medium', sourceScheme: 'Secure', sourcePort: 443, expires: 1893456000 });
  const session = cookieParam({ ...persistent, expires: -1, session: true, partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false } });
  assert.equal(session.expires, undefined, 'a session cookie keeps no expiry');
  assert.deepEqual(session.partitionKey, { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false });
  assert.equal(session.size, undefined);
});
