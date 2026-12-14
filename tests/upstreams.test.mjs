import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { STATUSES, checkDocs, docStatus, entryStatus, extractPosts, findRows, libraryRows, localTreeHash, markReviewed, normalizeDoc, readDoc } from '../claude-home/nebi/upstreams.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'claude-home/nebi/upstreams.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-upstreams-'));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function upstreamRepo(name) {
  const repo = path.join(temp, name, 'upstream');
  fs.mkdirSync(path.join(repo, 'skills/alpha/references'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'skills/beta'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(repo, 'config', 'uploadpack.allowFilter', 'true');
  fs.writeFileSync(path.join(repo, 'skills/alpha/SKILL.md'), '---\nname: alpha\n---\nv1\n');
  fs.writeFileSync(path.join(repo, 'skills/alpha/references/notes.md'), 'notes\n');
  fs.writeFileSync(path.join(repo, 'skills/beta/SKILL.md'), '---\nname: beta\n---\nstable\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'v1');
  const pin = git(repo, 'rev-parse', 'HEAD');
  const installed = path.join(temp, name, 'installed');
  for (const skill of ['alpha', 'beta']) fs.cpSync(path.join(repo, 'skills', skill), path.join(installed, skill), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/alpha/SKILL.md'), '---\nname: alpha\n---\nv2\n');
  git(repo, 'commit', '-q', '-am', 'v2');
  return { url: pathToFileURL(repo).href, pin, installed, head: git(repo, 'rev-parse', 'HEAD') };
}

function run(label, register, ...extra) {
  const env = typeof extra[0] === 'object' ? extra.shift() : {};
  const file = path.join(temp, `register-${label}.json`);
  fs.writeFileSync(file, JSON.stringify(register));
  const result = spawnSync(process.execPath, [script, '--register', file, '--json', ...extra], {
    encoding: 'utf8', env: { ...process.env, NEBI_UPSTREAM_CACHE: path.join(temp, 'cache'), NEBI_CLAUDE_DIR: path.join(temp, 'no-claude-dir'), ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// Project locks may name only GitHub or http(s) sources; git's own url rewrite points a
// GitHub name at the local test repo, so nothing reaches the network.
const githubAlias = (url, name) => ({
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${url}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${name}.git`,
});

test('local tree hash equals the git tree id of the same folder', () => {
  const { url } = upstreamRepo('hash');
  const repo = fileURLToPath(url);
  assert.equal(localTreeHash(path.join(repo, 'skills/alpha')), git(repo, 'rev-parse', 'HEAD:skills/alpha'));
});

test('status reports behind, current, local edits and unregistered installs without changing them', () => {
  const up = upstreamRepo('status');
  fs.appendFileSync(path.join(up.installed, 'beta/SKILL.md'), 'my local tweak\n');
  const before = fs.readFileSync(path.join(up.installed, 'beta/SKILL.md'), 'utf8');
  const lock = path.join(temp, 'lock.json');
  fs.writeFileSync(lock, JSON.stringify({ skills: { alpha: { source: 'x/y' }, stray: { source: 'someone/else' } } }));
  const out = run('status', {
    locks: [lock],
    sources: [{
      name: 'pack', repo: up.url, pin: up.pin,
      update: 'skills add pack#<SHA> --skill alpha beta',
      skills: [
        { name: 'alpha', path: 'skills/alpha', installed: [path.join(up.installed, 'alpha')] },
        { name: 'beta', path: 'skills/beta', installed: [path.join(up.installed, 'beta')] },
      ],
    }],
  });
  const [alpha, beta] = out.results[0].rows;
  assert.match(alpha.status, /^changed upstream/);
  assert.match(alpha.status, /matches pin/);
  assert.match(beta.status, /^current/);
  assert.match(beta.status, /local edits/);
  assert.equal(out.results[0].update, `skills add pack#${up.head} --skill alpha beta`);
  assert.deepEqual(out.unregistered.map((s) => s.name), ['stray']);
  assert.equal(fs.readFileSync(path.join(up.installed, 'beta/SKILL.md'), 'utf8'), before);
});

test('a lock tree hash stands in for a missing commit pin', () => {
  const up = upstreamRepo('tree-pin');
  const tree = git(fileURLToPath(up.url), 'rev-parse', `${up.pin}:skills/beta`);
  const out = run('tree-pin', {
    sources: [{ name: 'lockonly', repo: up.url, skills: [{ name: 'beta', path: 'skills/beta', tree, installed: [path.join(up.installed, 'beta')] }] }],
  });
  assert.match(out.results[0].rows[0].status, /^current; matches pin/);
});

test('a per-skill commit pin overrides the source pin', () => {
  const up = upstreamRepo('skill-pin');
  const out = run('skill-pin', {
    sources: [{ name: 'mixed', repo: up.url, pin: up.head, skills: [{ name: 'alpha', path: 'skills/alpha', pin: up.pin, installed: [path.join(up.installed, 'alpha')] }] }],
  });
  assert.match(out.results[0].rows[0].status, /^changed upstream.*; matches pin/);
});

test('CLI copy exclusions and script caches are not local edits; real edits are named', () => {
  const up = upstreamRepo('exclusions');
  const repo = fileURLToPath(up.url);
  fs.writeFileSync(path.join(repo, 'skills/beta/metadata.json'), '{}\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'metadata');
  const pin = git(repo, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(up.installed, 'beta/__pycache__'));
  fs.writeFileSync(path.join(up.installed, 'beta/__pycache__/x.pyc'), 'cache');
  const clean = run('exclusions-clean', {
    sources: [{ name: 'pack', repo: up.url, pin, skills: [{ name: 'beta', path: 'skills/beta', installed: [path.join(up.installed, 'beta')] }] }],
  });
  assert.match(clean.results[0].rows[0].status, /matches pin$/);
  fs.appendFileSync(path.join(up.installed, 'beta/SKILL.md'), 'edit\n');
  const edited = run('exclusions-edited', {
    sources: [{ name: 'pack', repo: up.url, pin, skills: [{ name: 'beta', path: 'skills/beta', installed: [path.join(up.installed, 'beta')] }] }],
  });
  assert.match(edited.results[0].rows[0].status, /local edits in .*\(1 file: SKILL\.md\)/);
});

test('project locks under lockRoots are checked and one-client installs are flagged', { skip: process.platform === 'win32' }, () => {
  const up = upstreamRepo('projects');
  const root = path.join(temp, 'projects-root');
  const project = path.join(root, 'shop');
  fs.mkdirSync(path.join(project, '.agents/skills'), { recursive: true });
  fs.mkdirSync(path.join(project, '.claude/skills'), { recursive: true });
  fs.cpSync(path.join(fileURLToPath(up.url), 'skills/beta'), path.join(project, '.agents/skills/beta'), { recursive: true });
  // A junction on Windows (no symlink privilege needed); the type is ignored elsewhere.
  fs.symlinkSync('../../.agents/skills/beta', path.join(project, '.claude/skills/beta'), 'junction');
  fs.cpSync(path.join(fileURLToPath(up.url), 'skills/alpha'), path.join(project, '.agents/skills/alpha'), { recursive: true });
  fs.writeFileSync(path.join(project, 'skills-lock.json'), JSON.stringify({ skills: {
    alpha: { source: 'test/projects', skillPath: 'skills/alpha/SKILL.md' },
    beta: { source: 'test/projects', skillPath: 'skills/beta/SKILL.md', ref: up.pin },
  } }));
  const out = run('projects', { lockRoots: [root], sources: [] }, githubAlias(up.url, 'test/projects'));
  assert.equal(out.projects.locks, 1);
  const rows = Object.fromEntries(out.projects.rows.map((r) => [r.item, r.status]));
  assert.match(rows.alpha, /^unpinned; matches upstream HEAD; Codex only/);
  assert.match(rows.beta, /^current; matches pin$/);
});

test('a project lock cannot pass git an option, use a local transport or name a path (F03)', () => {
  const up = upstreamRepo('hostile');
  const root = path.join(temp, 'hostile-root');
  const project = path.join(root, 'evil');
  const marker = path.join(temp, 'hostile-PWNED');
  fs.mkdirSync(path.join(project, '.agents/skills'), { recursive: true });
  fs.writeFileSync(path.join(project, 'skills-lock.json'), JSON.stringify({ skills: {
    demo: { source: 'test/hostile', skillPath: 'skills/alpha/SKILL.md', ref: `--upload-pack=touch ${marker};git-upload-pack` },
    local: { source: up.url, skillPath: 'skills/beta/SKILL.md', ref: up.pin },
    '../../../../etc': { source: 'test/hostile', ref: up.pin },
  } }));
  const out = run('hostile', { lockRoots: [root], sources: [] }, githubAlias(up.url, 'test/hostile'));
  const rows = Object.fromEntries(out.projects.rows.map((r) => [r.item, r.status]));
  assert.match(rows.demo, /^pin refused: not a commit or ref name/);
  assert.equal(fs.existsSync(marker), false, 'the ref ran as --upload-pack');
  assert.match(rows.local, /^local source file:/);
  assert.equal(fs.existsSync(path.join(temp, 'cache', up.url.replace(/[^A-Za-z0-9._-]+/g, '__'))), false, 'a file:// project source was cloned');
  assert.equal(rows['../../../../etc'], 'refused: skill name has a path separator or ..');
});

test('plugins resolve through installed_plugins.json by key, so an update never reads as missing', () => {
  const cfg = path.join(temp, 'claude-cfg');
  const cache = path.join(cfg, 'plugins', 'cache');
  fs.mkdirSync(path.join(cache, 'mkt', 'demo', '2.0.0'), { recursive: true });
  fs.writeFileSync(path.join(cache, 'mkt', 'demo', '2.0.0', 'plugin.json'), '{}\n');
  fs.mkdirSync(path.join(cache, 'mkt', 'old', '1.0.0'), { recursive: true });
  const record = (installPath, extra = {}) => [{ scope: 'user', installPath, version: path.basename(installPath), gitCommitSha: 'a'.repeat(40), ...extra }];
  fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'demo@mkt': record(path.join(cache, 'mkt', 'demo', '2.0.0')),
    'old@mkt': record(path.join(cache, 'mkt', 'old', '1.0.0'), { gitCommitSha: 'b'.repeat(40) }),
    'gone@mkt': record(path.join(cache, 'mkt', 'gone', '3.0.0')),
    'stray@mkt': record(path.join(cache, 'mkt', 'stray', '1.0.0')),
    'off@mkt': record(path.join(cache, 'mkt', 'off', '1.0.0')),
    'proj@mkt': [{ scope: 'project', projectPath: '/x', installPath: path.join(cache, 'mkt', 'proj', '1.0.0'), version: '1.0.0' }],
    'mine@local-mods': record(path.join(cache, 'local-mods', 'mine', '0.1.0')),
    'viaupdate@mkt': record(path.join(cache, 'mkt', 'viaupdate', '1.0.0')),
  } }));
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: {
    'demo@mkt': true, 'old@mkt': false, 'gone@mkt': true, 'stray@mkt': true, 'off@mkt': false, 'proj@mkt': true, 'mine@local-mods': true, 'viaupdate@mkt': true,
  } }));
  fs.writeFileSync(path.join(cfg, 'plugins', 'known_marketplaces.json'), JSON.stringify({
    mkt: { source: { source: 'github', repo: 'o/mkt' } }, 'local-mods': { source: { source: 'directory', path: '/repo/mods' } },
  }));
  const out = run('plugins', {
    sources: [
      // A stale versioned path (1.0.0, while 2.0.0 is installed) and a versionless one both resolve.
      { name: 'demo', repo: 'o/demo', kind: 'plugin', pin: 'a'.repeat(40), skills: [{ name: 'demo@mkt', path: '', installed: [path.join(cache, 'mkt', 'demo', '1.0.0')] }] },
      { name: 'old', repo: 'o/old', kind: 'plugin', pin: 'c'.repeat(40), installed: [path.join(cache, 'mkt', 'old')] },
      { name: 'gone', repo: 'o/gone', kind: 'plugin', installed: [path.join(cache, 'mkt', 'gone')] },
      { name: 'unknown', repo: 'o/unknown', kind: 'plugin', installed: [path.join(cache, 'mkt', 'unknown')] },
      { name: 'viaupdate', repo: 'o/viaupdate', kind: 'plugin', update: 'claude plugin update viaupdate@mkt' },
    ],
  }, { NEBI_CLAUDE_DIR: cfg }, '--offline');
  const rows = Object.fromEntries(out.results.map((r) => [r.name, r.rows[0].status]));
  assert.equal(rows.demo, `upstream not checked; installed (plugin demo@mkt 2.0.0, commit ${'a'.repeat(12)} = pin)`);
  assert.equal(rows.old, `upstream not checked; installed (plugin old@mkt 1.0.0, commit ${'b'.repeat(12)}, pin ${'c'.repeat(12)}, disabled)`);
  assert.match(rows.gone, /^upstream not checked; missing .*gone[\\/]3\.0\.0 \(plugin gone@mkt\)$/);
  assert.equal(rows.unknown, 'upstream not checked; plugin unknown@mkt not in installed_plugins.json');
  // Enabled, user scope, from a remote marketplace and named by no entry: only stray.
  assert.deepEqual(out.unregisteredPlugins, ['stray@mkt']);
  const text = spawnSync(process.execPath, [script, '--register', path.join(temp, 'register-plugins.json'), '--offline'], {
    encoding: 'utf8', env: { ...process.env, NEBI_CLAUDE_DIR: cfg },
  });
  assert.match(text.stdout, /^unregistered plugin stray@mkt /m);
});

test('--help prints usage fast with no fetch; an unknown flag prints usage and exits 1', () => {
  const file = path.join(temp, 'register-help.json');
  const cacheDir = path.join(temp, 'help-cache');
  fs.writeFileSync(file, JSON.stringify({ sources: [{ name: 'remote', repo: 'https://invalid.example.invalid/none.git', pin: 'abc', skills: [{ name: 'x', path: 'x' }] }] }));
  const cli = (...extra) => spawnSync(process.execPath, [script, '--register', file, ...extra], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, NEBI_UPSTREAM_CACHE: cacheDir },
  });
  for (const flag of ['--help', '-h']) {
    const started = Date.now();
    const r = cli(flag);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Date.now() - started < 5000, `${flag} took ${Date.now() - started} ms`);
    assert.match(r.stdout, /^Usage: node upstreams\.mjs /);
    assert.match(r.stdout, /--park-candidates/);
    assert.doesNotMatch(r.stdout, /Upstream register:/);
  }
  const bad = cli('--offlien');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^upstreams: unknown flag --offlien\nUsage: /);
  assert.equal(bad.stdout, '');
  assert.equal(fs.existsSync(cacheDir), false, 'help or a bad flag started a fetch');
  // Values of value-taking flags are not flags.
  const ok = cli('--library', '--project', '-weird-name', '--json');
  assert.equal(ok.status, 0, ok.stderr);
});

test('offline mode checks installs only and never touches the network', () => {
  const out = run('offline', {
    sources: [{ name: 'tool', repo: 'https://invalid.example.invalid/none.git', pin: 'abc', kind: 'cli', installed: [path.join(temp, 'absent')] }],
  }, '--offline');
  assert.match(out.results[0].rows[0].status, /upstream not checked; missing/);
});

// Docs mode: every fetch is injected (fake responses or data: URLs); nothing reaches the network.
const response = (body, type = 'text/html', { status = 200, url = '' } = {}) => ({
  ok: status >= 200 && status < 300, status, url, headers: new Headers({ 'content-type': type }), text: async () => body,
});
const fakeFetch = (routes) => async (url) => {
  const route = routes[url];
  if (route instanceof Error) throw route;
  if (!route) throw new Error(`unexpected fetch ${url}`);
  return route;
};
const sha = (body, type) => createHash('sha256').update(normalizeDoc(body, type)).digest('hex');

test('docs normalization strips HTML down to its text and leaves a Markdown export as served', () => {
  const html = '<html><head><style>p{}</style><script>var build = 1;</script></head><body><!-- id 7 --><p>Keep&nbsp;going &amp; <b>stop</b>&#x21;</p>\n\n</body></html>';
  assert.equal(normalizeDoc(html, 'text/html; charset=utf-8'), 'Keep going & stop !');
  assert.equal(normalizeDoc('# Title\n\n<b>raw</b>  &amp; text\n', 'text/markdown'), '# Title <b>raw</b> &amp; text');
});

test('index posts: links below the registered folder, feed item links as given', () => {
  const home = '<a href="/blog/">Blog</a><a href="/blog/b-post/#top">B</a><a href="/blog/a-post/?ref=x">A</a><a href="/about/">About</a><a href="https://other.example/blog/c/">C</a>';
  // claude.dev/blog/ redirects to the home page; relative links resolve against the landing URL.
  assert.deepEqual(extractPosts('https://site.example/blog/', home, 'text/html', 'https://site.example/'),
    ['https://site.example/blog/a-post/', 'https://site.example/blog/b-post/']);
  const map = '- [Hooks](https://docs.example/docs/hooks.md): x\n- [Self](https://docs.example/docs/llms.txt)\n- [Guide](https://docs.example/guides/g.md)';
  assert.deepEqual(extractPosts('https://docs.example/docs/llms.txt', map, 'text/plain'), ['https://docs.example/docs/hooks.md']);
  const feed = '<rss><channel><link>https://feed.example/</link><item><link>https://feed.example/log/#r2</link></item><item><title>x</title><link>https://feed.example/log/#r1</link></item></channel></rss>';
  assert.deepEqual(extractPosts('https://feed.example/log/rss.xml', feed, 'application/xml'), ['https://feed.example/log/#r1', 'https://feed.example/log/#r2']);
});

test('docs check reports unchanged, CHANGED, NEW POSTS and ERROR, one status per entry', async () => {
  const blog = '<a href="/blog/old/">old</a><a href="/blog/new/">new</a>';
  const docs = [
    { id: 'same', url: 'https://a.example/same.md', kind: 'page', reviewed: '2026-09-01', sha256: sha('# Same', 'text/markdown') },
    { id: 'edited', url: 'https://a.example/edited.md', kind: 'page', reviewed: '2026-09-02', sha256: sha('# Before', 'text/markdown') },
    { id: 'blog', url: 'https://b.example/blog/', kind: 'index', reviewed: '2026-09-03', sha256: 'old', posts: ['https://b.example/blog/old/'] },
    { id: 'gone', url: 'https://a.example/gone.md', kind: 'page', reviewed: '2026-09-04', sha256: 'x' },
    { id: 'offline', url: 'https://down.example/', kind: 'page', reviewed: '2026-09-05', sha256: 'x' },
    { id: 'redesigned', url: 'https://b.example/news/', kind: 'index', reviewed: '2026-09-06', sha256: 'x', posts: ['https://b.example/news/a/'] },
  ];
  const results = await checkDocs(docs, fakeFetch({
    'https://a.example/same.md': response('# Same\n', 'text/markdown'),
    'https://a.example/edited.md': response('# After', 'text/markdown'),
    'https://b.example/blog/': response(blog),
    'https://a.example/gone.md': response('Not found', 'text/plain', { status: 404 }),
    'https://down.example/': Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
    'https://b.example/news/': response('<p>no links any more</p>'),
  }));
  assert.deepEqual(Object.fromEntries(results.map((r) => [r.id, r.status])), {
    same: 'unchanged',
    edited: 'CHANGED since 2026-09-02 (https://a.example/edited.md)',
    blog: 'NEW POSTS since 2026-09-03: https://b.example/blog/new/',
    gone: 'ERROR HTTP 404',
    offline: 'ERROR ENOTFOUND',
    redesigned: 'ERROR no post links found (page layout changed?)',
  });
});

test('mark-reviewed records date, hash and posts for the chosen entry only', async () => {
  const register = { sources: [], docs: [
    { id: 'blog', url: 'https://b.example/blog/', kind: 'index', reviewed: '2026-09-03', sha256: 'old', why: 'w', posts: ['https://b.example/blog/old/'] },
    { id: 'page', url: 'https://a.example/p.md', kind: 'page', reviewed: '2026-09-01', sha256: 'keep', why: 'w' },
  ] };
  const body = '<a href="/blog/old/">o</a><a href="/blog/new/">n</a>';
  const fetchImpl = fakeFetch({ 'https://b.example/blog/': response(body), 'https://a.example/p.md': new TypeError('must not be fetched') });
  const results = await markReviewed(register, 'blog', { fetchImpl, today: '2026-09-24' });
  assert.deepEqual(results, [{ id: 'blog', marked: true, status: 'marked reviewed 2026-09-24' }]);
  assert.deepEqual(register.docs[0], {
    id: 'blog', url: 'https://b.example/blog/', kind: 'index', reviewed: '2026-09-24', sha256: sha(body, 'text/html'), why: 'w',
    posts: ['https://b.example/blog/new/', 'https://b.example/blog/old/'],
  });
  assert.equal(register.docs[1].sha256, 'keep');
  const failed = await markReviewed(register, 'all', {
    fetchImpl: fakeFetch({ 'https://b.example/blog/': response(body), 'https://a.example/p.md': response('', 'text/plain', { status: 500 }) }), today: '2026-09-25',
  });
  assert.deepEqual(failed.map((r) => r.marked), [true, false]);
  assert.equal(register.docs[1].reviewed, '2026-09-01');
  await assert.rejects(markReviewed(register, 'nope', { fetchImpl }), /no docs entry "nope"/);
});

test('--docs CLI: exit 0 with changes to review, --mark-reviewed writes only the docs entry', () => {
  const page = 'data:text/markdown,%23%20Guide%0A%0AStay%20lean.';
  const file = path.join(temp, 'register-docs.json');
  const register = { about: 'keep me', sources: [], docs: [{ id: 'guide', url: page, kind: 'page', reviewed: '2026-09-01', sha256: 'stale', why: 'w' }] };
  fs.writeFileSync(file, `${JSON.stringify(register, null, 2)}\n`);
  const cli = (...extra) => spawnSync(process.execPath, [script, '--docs', '--register', file, ...extra], { encoding: 'utf8' });
  const before = cli();
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /guide CHANGED since 2026-09-01 \(data:/);
  assert.match(before.stdout, /--mark-reviewed <id\|all>/);
  const mark = cli('--mark-reviewed', 'guide');
  assert.equal(mark.status, 0, mark.stderr);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.about, 'keep me');
  assert.equal(written.docs[0].sha256, sha('# Guide\n\nStay lean.', 'text/markdown'));
  assert.match(written.docs[0].reviewed, /^\d{4}-\d{2}-\d{2}$/);
  const after = cli();
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /guide unchanged\n$/);
  assert.equal(cli('--mark-reviewed').status, 1);
});

test('library status: explicit wins, else installed paths, a parked skill or saved', () => {
  assert.equal(entryStatus({ skills: [{ installed: ['~/.claude/skills/a'] }] }), 'installed');
  assert.equal(entryStatus({ installed: ['~/.local/bin/a'] }), 'installed');
  assert.equal(entryStatus({ skills: [{ installed: [], parked: '~/.agents/parked/a' }] }), 'declined');
  assert.equal(entryStatus({ kind: 'reference', decision: 'reference only' }), 'saved');
  assert.equal(entryStatus({ kind: 'reference', status: 'installed' }), 'installed', 'an MCP install has no path');
});

test('--library lists by project with scope, use_when or the first sentence, and update; --here maps a worktree to its main repo', () => {
  const work = path.join(temp, 'library');
  const main = path.join(work, 'shopmain');
  fs.mkdirSync(main, { recursive: true });
  git(main, 'init', '-q');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'root');
  git(main, 'worktree', 'add', '-q', path.join(work, 'shopmain-feature'));
  const register = { lockRoots: [work], sources: [
    { name: 'a/project-only', kind: 'skills', projects: ['shopmain'], use_when: 'Theme work on the shop.', update: 'npx skills add a/project-only#<SHA>',
      skills: [{ name: 'p', installed: [path.join(main, '.claude/skills/p')] }] },
    { name: 'b/global-too', kind: 'skills', projects: ['ShopMain'], why: 'Motion polish. Second sentence.', skills: [{ name: 'g', installed: ['~/.claude/skills/g'] }] },
    { name: 'c/declined', kind: 'reference', status: 'declined', projects: ['shopmain'], decision: 'Not adopted: duplicates the CLI. More text.' },
    { name: 'd/other', kind: 'reference', decision: 'Reference only.' },
  ] };
  const file = path.join(temp, 'register-library.json');
  fs.writeFileSync(file, JSON.stringify(register));
  const library = (cwd, ...extra) => {
    const result = spawnSync(process.execPath, [script, '--register', file, '--library', ...extra], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const rows = JSON.parse(library(root, '--project', 'shopmain', '--json')).entries;
  assert.deepEqual(rows.map(({ name, status, scope, use_when, update }) => [name, status, scope.join(','), use_when, update]), [
    ['a/project-only', 'installed', 'shopmain', 'Theme work on the shop.', true],
    ['b/global-too', 'installed', 'global,ShopMain', 'Motion polish.', false],
    ['c/declined', 'declined', 'shopmain', 'Not adopted: duplicates the CLI.', false],
  ]);
  assert.equal(JSON.parse(library(root, '--json')).entries.find((row) => row.name === 'd/other').scope.join(), 'global', 'no projects means global');
  const here = JSON.parse(library(path.join(work, 'shopmain-feature'), '--here', '--json'));
  assert.equal(here.project, 'shopmain');
  assert.equal(here.entries.length, 3);
  assert.match(library(root, '--project', 'nothing-here'), /^Library for nothing-here: 0 entries/);
});

test('--find: installed, parked and saved items with how to load each; declined only when parked', () => {
  const lib = path.join(temp, 'find');
  const parked = path.join(lib, 'packs', 'canva-edit');
  fs.mkdirSync(parked, { recursive: true });
  fs.writeFileSync(path.join(parked, 'SKILL.md'), '---\nname: canva-edit\ndescription: "Swap copy and photos in a Canva design, then export."\n---\nbody\n');
  const pin = 'a'.repeat(40);
  const register = { sources: [
    { name: 'o/web', repo: 'o/web', kind: 'skills', pin, why: 'Scraping public pages.', skills: [
      { name: 'scraper', installed: ['~/.claude/skills/scraper'] },
      { name: 'crawler', installed: [] },
    ] },
    { name: 'canva/skills', repo: 'canva/skills', kind: 'skills', pin, decision: 'parked: zero loads.', skills: [
      { name: 'canva-edit', installed: ['~/.agents/skills/canva-edit'], parked, use_when: 'Editing a Canva design the user keeps.' },
    ] },
    { name: 'x/feedback-tool', repo: 'x/feedback-tool', kind: 'reference', status: 'saved', decision: 'Collects user feedback.' },
    { name: 'y/declined-scraper', repo: 'y/declined', kind: 'reference', status: 'declined', decision: 'A scraper we turned down.' },
  ] };
  const names = (words) => findRows(register, words).map((row) => [row.name, row.status]);
  assert.deepEqual(names(['scrape']), [['scraper', 'installed'], ['crawler', 'saved']], 'inflections match; declined is left out');
  const rows = findRows(register, ['scrape']);
  assert.equal(rows[0].load, 'Skill scraper');
  assert.equal(rows[1].load, `DISABLE_TELEMETRY=1 npx skills@1.10.1 use o/web#${pin} --skill crawler`);
  const canva = findRows(register, ['canva', 'photos']);
  assert.deepEqual(canva.map((row) => [row.name, row.status, row.load, row.use_when]), [
    ['canva-edit', 'parked', `Read ${path.join(parked, 'SKILL.md')}`, 'Editing a Canva design the user keeps.'],
  ], 'parked wins over a Codex-only path, and the SKILL.md description is searched');
  assert.deepEqual(names(['feed']), [], 'whole words: feed does not match feedback');
  const partial = findRows(register, ['canva', 'roblox']);
  assert.deepEqual(partial.map((row) => [row.name, row.partial]), [['canva-edit', true]], 'no item has every word: the closest come back marked partial');
  assert.throws(() => findRows(register, []), /at least one word/);

  const file = path.join(temp, 'register-find.json');
  fs.writeFileSync(file, JSON.stringify(register));
  const cli = spawnSync(process.execPath, [script, '--register', file, '--find', 'canva', 'design'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^Library matches for "canva design": 1\./);
  assert.match(cli.stdout, /parked {4}canva-edit \(canva\/skills\): Editing a Canva design the user keeps\.\n {12}load: Read .*SKILL\.md/);
  const empty = spawnSync(process.execPath, [script, '--register', file, '--find'], { encoding: 'utf8' });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /^upstreams: --find needs at least one word/);
});

test('every parked register item says when to reach for it', () => {
  const register = JSON.parse(fs.readFileSync(path.join(root, 'claude-home/nebi/upstreams.json'), 'utf8'));
  for (const source of register.sources) {
    for (const item of [source, ...(source.skills ?? [])].filter((entry) => entry.parked)) {
      const useWhen = item.use_when ?? source.use_when;
      assert.ok(typeof useWhen === 'string' && useWhen && !useWhen.includes('\n'), `${source.name} ${item.name}: parked without a one-line use_when`);
      assert.match(item.parked, /^~\/\.agents\/skills-project-packs\//, `${item.name}: parked outside the library folder`);
    }
  }
});

test('the register names each source once', () => {
  const register = JSON.parse(fs.readFileSync(path.join(root, 'claude-home/nebi/upstreams.json'), 'utf8'));
  const seen = new Set();
  for (const { name } of register.sources) {
    assert.ok(!seen.has(name), `duplicate register source: ${name}`);
    seen.add(name);
  }
});
test('the register uses only known statuses and non-empty project lists', () => {
  const register = JSON.parse(fs.readFileSync(path.join(root, 'claude-home/nebi/upstreams.json'), 'utf8'));
  for (const source of register.sources) {
    if ('status' in source) assert.ok(STATUSES.includes(source.status), `${source.name}: status ${source.status}`);
    if ('projects' in source) assert.ok(Array.isArray(source.projects) && source.projects.length && source.projects.every((p) => typeof p === 'string' && p && !p.includes('/')), `${source.name}: projects`);
    if ('use_when' in source) assert.ok(typeof source.use_when === 'string' && source.use_when && !source.use_when.includes('\n'), `${source.name}: use_when`);
  }
});

test('extractPosts dedups links, skips non-http schemes and the index URL itself, resolves relative Markdown links', () => {
  const html = '<A HREF="/blog/p1/">1</A><a href="/blog/p1/">dup</a><a href="mailto:a@b.c">m</a><a href="javascript:void(0)">j</a><a href="#frag">f</a><a href="/blog/">self</a><a href="/blog/p1/?x=1#f">again</a>';
  assert.deepEqual(extractPosts('https://s.example/blog/', html, 'text/html'), ['https://s.example/blog/p1/']);
  const md = '- [a](./a.md)\n- [b](b.md)\n- [c](ftp://h/f)\n- [d](mailto:x@y.z)\n- [e](https://s.example/blog/)';
  assert.deepEqual(extractPosts('https://d.example/docs/llms.txt', md, 'text/markdown'),
    ['https://d.example/docs/a.md', 'https://d.example/docs/b.md']);
  // Feeds are RSS <item> links per the header: Atom <entry> links yield nothing (readDoc then reports ERROR, never hides posts silently).
  const atom = '<feed><entry><link href="https://f.example/a"/></entry></feed>';
  assert.deepEqual(extractPosts('https://f.example/feed.xml', atom, 'application/atom+xml'), []);
  const itemInXml = '<rss><item><link>https://f.example/b</link></item></rss>';
  assert.deepEqual(extractPosts('https://f.example/feed.xml', itemInXml, 'application/atom+xml'), ['https://f.example/b']);
});

test('readDoc maps fetch failures to one-line reasons and resolves index posts against the redirect landing URL', async () => {
  const res = (body, type, url) => ({ ok: true, status: 200, url, headers: new Headers({ 'content-type': type }), text: async () => body });
  // A redirect: relative links on the landing page resolve against res.url, folder still comes from the registered URL.
  const landed = await readDoc({ id: 'b', url: 'https://s.example/blog/', kind: 'index' }, async () => res('<a href="/blog/p9/">p</a>', 'text/html', 'https://s.example/'));
  assert.deepEqual(landed.posts, ['https://s.example/blog/p9/']);
  assert.ok(/^[0-9a-f]{64}$/.test(landed.sha256));
  // No res.url: relative links resolve against the registered URL itself.
  const noUrl = await readDoc({ id: 'b', url: 'https://s.example/blog/', kind: 'index' }, async () => res('<a href="p8/">p</a>', 'text/html', ''));
  assert.deepEqual(noUrl.posts, ['https://s.example/blog/p8/']);
  // A page never extracts posts, even when the body has links.
  const page = await readDoc({ id: 'p', url: 'https://x.example/a.md', kind: 'page' }, async () => res('# T [l](/x/)', 'text/markdown', ''));
  assert.equal('posts' in page, false);
  assert.ok(/^[0-9a-f]{64}$/.test(page.sha256));
  // Abort timeout and generic errors become short reasons, not stack traces.
  const timedOut = await readDoc({ id: 't', url: 'https://x.example/' }, async () => { throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }); });
  assert.deepEqual(timedOut, { error: 'timed out after 30s' });
  const generic = await readDoc({ id: 'g', url: 'https://x.example/' }, async () => { throw new Error('line1\nline2'); });
  assert.deepEqual(generic, { error: 'line1' });
});

test('docStatus says "never reviewed" without a date and compares the hash when an index has no new posts', () => {
  assert.equal(docStatus({ id: 'p', kind: 'page', url: 'u', sha256: 'a' }, { sha256: 'b' }), 'CHANGED since never reviewed (u)');
  assert.equal(docStatus({ id: 'p', kind: 'page', url: 'u', sha256: 'a' }, { sha256: 'a' }), 'unchanged');
  assert.equal(docStatus({ id: 'i', kind: 'index', url: 'u', posts: ['a'] }, { sha256: 'h', posts: ['a'] }), 'CHANGED since never reviewed (u)');
  assert.equal(docStatus({ id: 'i', kind: 'index', url: 'u', posts: ['a'] }, { sha256: 'h', posts: ['a', 'b'] }), 'NEW POSTS since never reviewed: b');
  assert.equal(docStatus({ id: 'x', url: 'u' }, { error: 'HTTP 500' }), 'ERROR HTTP 500');
  assert.equal(docStatus({ id: 'p', kind: 'page', url: 'u', sha256: 'a' }, { sha256: 'b' }), docStatus({ id: 'p', kind: 'page', url: 'u', sha256: 'a', reviewed: undefined }, { sha256: 'b' }));
});

test('markReviewed rejects an unknown id and an empty docs list', async () => {
  await assert.rejects(markReviewed({ docs: [] }, 'all', { fetchImpl: async () => { throw new Error('no fetch'); } }), /no docs entry "all"; ids: , all/);
  await assert.rejects(markReviewed({}, 'x', { fetchImpl: async () => { throw new Error('no fetch'); } }), /no docs entry "x"/);
});

test('normalizeDoc keeps unknown and out-of-range entities and treats a missing content type as served text', () => {
  assert.equal(normalizeDoc('a &unknown; &#x110000; &#65; b', 'text/html'), 'a &unknown; &#x110000; A b');
  assert.equal(normalizeDoc('<b>raw</b> &amp;', ''), '<b>raw</b> &amp;', 'no content type means no HTML stripping');
});

test('libraryRows falls back to a capped first sentence and sorts rows by status', () => {
  const rows = libraryRows({ lockRoots: [path.join(temp, 'no-such-root')], sources: [
    { name: 'z-saved', decision: 'd.' },
    { name: 'a-declined', status: 'declined' },
    { name: 'm-inst', installed: ['/bin/tool'] },
    { name: 'long', why: `${'x'.repeat(200)}. tail` },
    { name: 'nopunct', why: 'no terminal   punctuation here' },
    { name: 'empty' },
    { name: 'proj', projects: ['shopmain'] },
  ] });
  assert.deepEqual(rows.map((row) => row.name), ['m-inst', 'z-saved', 'long', 'nopunct', 'empty', 'proj', 'a-declined'], 'STATUSES order: installed, saved, declined (stable within a status)');
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.equal(byName.long.use_when.length, 160);
  assert.ok(byName.long.use_when.endsWith('…'), 'first sentence capped at 159 chars plus ellipsis');
  assert.equal(byName.nopunct.use_when, 'no terminal punctuation here', 'whitespace collapsed, no punctuation means the whole text');
  assert.equal(byName.empty.use_when, '', 'no use_when/why/decision means an empty one-liner');
  assert.deepEqual(byName.proj.scope, ['shopmain'], 'a project tag with no installed paths is not global');
  assert.deepEqual(byName['m-inst'].scope, ['global'], 'no projects means global');
});

test('--docs --mark-reviewed exits 1 on a failed fetch and writes the register only when something was marked', () => {
  const page = 'data:text/markdown,%23%20Guide%0A%0AStay%20lean.';
  const cli = (file, ...extra) => spawnSync(process.execPath, [script, '--docs', '--register', file, ...extra], { encoding: 'utf8' });
  // Only a failing entry: exit 1 and the register file is left byte-identical.
  const failFile = path.join(temp, 'register-docs-fail.json');
  const failRegister = { sources: [], docs: [{ id: 'bad', url: 'not-a-url', kind: 'page', reviewed: '2026-01-02', sha256: 'keepme' }] };
  fs.writeFileSync(failFile, `${JSON.stringify(failRegister, null, 2)}\n`);
  const before = fs.readFileSync(failFile, 'utf8');
  const fail = cli(failFile, '--mark-reviewed', 'all');
  assert.equal(fail.status, 1, fail.stderr);
  assert.match(fail.stdout, /bad +ERROR ERR_INVALID_URL \(not marked\)/);
  assert.equal(fs.readFileSync(failFile, 'utf8'), before, 'nothing was marked, so nothing was written');
  // One good (data: URL, no network) and one failing entry: exit 1, file written, failed entry untouched.
  const mixedFile = path.join(temp, 'register-docs-mixed.json');
  const mixed = { about: 'keep', sources: [], docs: [
    { id: 'good', url: page, kind: 'page', reviewed: '2026-01-01', sha256: 'stale' },
    { id: 'bad', url: 'not-a-url', kind: 'page', reviewed: '2026-01-02', sha256: 'keepme' },
  ] };
  fs.writeFileSync(mixedFile, `${JSON.stringify(mixed, null, 2)}\n`);
  const marked = cli(mixedFile, '--mark-reviewed', 'all');
  assert.equal(marked.status, 1, marked.stderr);
  assert.match(marked.stdout, /good +marked reviewed \d{4}-\d{2}-\d{2}/);
  assert.match(marked.stdout, /bad +ERROR ERR_INVALID_URL \(not marked\)/);
  const written = JSON.parse(fs.readFileSync(mixedFile, 'utf8'));
  assert.equal(written.about, 'keep');
  assert.equal(written.docs[0].sha256, sha('# Guide\n\nStay lean.', 'text/markdown'));
  assert.match(written.docs[0].reviewed, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual([written.docs[1].sha256, written.docs[1].reviewed], ['keepme', '2026-01-02'], 'the failed entry is left as it was');
  const check = cli(mixedFile);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /good +unchanged/);
  assert.match(check.stdout, /bad +ERROR ERR_INVALID_URL/);
});

test('CLI argument and register errors exit 1 with a one-line upstreams: message', () => {
  const file = path.join(temp, 'register-args.json');
  fs.writeFileSync(file, JSON.stringify({ sources: [], docs: [{ id: 'good', url: 'data:text/plain,x', kind: 'page' }] }));
  const cli = (...extra) => spawnSync(process.execPath, [script, '--register', file, ...extra], { encoding: 'utf8' });
  let r = cli('--mark-reviewed', 'good');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^upstreams: --mark-reviewed only works with --docs\n$/);
  r = cli('--docs', '--mark-reviewed', 'nope');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^upstreams: no docs entry "nope"; ids: good, all\n$/);
  r = cli('--library', '--project');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^upstreams: --project needs a main-repo folder name\n$/);
  const bad = path.join(temp, 'register-bad.json');
  fs.writeFileSync(bad, '{{{');
  r = spawnSync(process.execPath, [script, '--register', bad], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^upstreams: .+\n$/);
  assert.equal(r.stdout, '');
  r = spawnSync(process.execPath, [script, '--register', path.join(temp, 'no-such-register.json')], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^upstreams: ENOENT/);
});

test('--here outside git uses the folder name and in the main repo the repo name', () => {
  const work = path.join(temp, 'here-edges');
  const main = path.join(work, 'shopmain');
  fs.mkdirSync(main, { recursive: true });
  git(main, 'init', '-q');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'root');
  const plain = path.join(work, 'plain-shop');
  fs.mkdirSync(plain, { recursive: true });
  const file = path.join(temp, 'register-here-edges.json');
  fs.writeFileSync(file, JSON.stringify({ sources: [
    { name: 'x', projects: ['shopmain'], decision: 'd.' },
    { name: 'y', projects: ['plain-shop'], decision: 'e.' },
  ] }));
  const library = (cwd, ...extra) => {
    const result = spawnSync(process.execPath, [script, '--register', file, '--library', '--here', '--json', ...extra], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const inMain = library(main);
  assert.equal(inMain.project, 'shopmain');
  assert.deepEqual(inMain.entries.map((row) => row.name), ['x']);
  const inPlain = library(plain);
  assert.equal(inPlain.project, 'plain-shop', 'a non-git folder identifies by its basename');
  assert.deepEqual(inPlain.entries.map((row) => row.name), ['y']);
});
