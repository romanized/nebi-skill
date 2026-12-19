import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test as nodeTest } from 'node:test';
import { pagesIn } from '../claude-home/hooks/pages-open.mjs';
import { affects, createServer, fileFor, listPages, pagePath } from '../claude-home/nebi/pages.mjs';

// The pages are a macOS feature (they open through browser-open), and the watcher paths here are POSIX.
const test = process.platform === 'win32' ? nodeTest.skip : nodeTest;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebi-pages-')));
const root = path.join(dir, 'Claude-pages');
const write = (name, text) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
let server;
let port;

before(async () => {
  write('plan.html', '<title>The plan &amp; more</title><body>plan</body>');
  write('trip/index.html', '<title>Trip</title><body>trip</body>');
  write('trip/clip.mp4', '0123456789');
  fs.writeFileSync(path.join(dir, 'secret.html'), 'secret');
  fs.symlinkSync(path.join(dir, 'secret.html'), path.join(root, 'link.html'));
  write('.hidden/x.html', 'hidden');
  port = await new Promise((resolve) => { const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); }); });
  server = createServer({ root, port });
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });
});
after(() => { server?.closeAllConnections(); server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const ask = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
    let text = '';
    res.on('data', (chunk) => { text += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('error', reject);
  req.end(body);
});

/** One poll as a page's tab makes it. */
const poll = async (page, since = -1) => JSON.parse((await ask(`/_/poll?page=${encodeURIComponent(page)}&since=${since}`)).text);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('serves a page with live updates added, and its other files untouched', async () => {
  const page = await ask('/plan.html');
  assert.equal(page.status, 200);
  assert.match(page.text, /plan<script>.*\/_\/poll.*<\/script><\/body>$/s);
  assert.doesNotMatch(page.text, /EventSource/, 'no tab holds a connection open (Chrome allows six per host)');
  const part = await ask('/trip/clip.mp4', { headers: { range: 'bytes=2-4' } });
  assert.deepEqual([part.status, part.text, part.headers['content-range']], [206, '234', 'bytes 2-4/10']);
  assert.equal((await ask('/trip')).headers.location, '/trip/index.html', 'a folder goes to its index, so relative links work');
});

test('nothing outside the folder is reachable: no parent, no symlink out, no hidden file', async () => {
  for (const url of ['/../secret.html', '/%2e%2e/secret.html', '/link.html', '/.hidden/x.html']) assert.equal((await ask(url)).status, 404, url);
  assert.equal(pagePath(path.join(dir, 'secret.html'), root), null);
  assert.equal(fileFor('/trip/%2e%2e/%2e%2e/secret.html', root), null);
});

test('another site cannot use the server: foreign Host and header-less posts are refused', async () => {
  assert.equal((await ask('/plan.html', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await ask('/_/show', { method: 'POST', body: '/plan.html' })).status, 403);
  assert.equal((await ask('/plan.html')).headers['access-control-allow-origin'], undefined);
});

test('a changed file reloads the pages it belongs to, and only those', { timeout: 10_000 }, async () => {
  const [plan, trip] = [await poll('/plan.html'), await poll('/trip/index.html')];
  assert.equal(plan.reload || trip.reload, false, 'a first poll only learns where things stand');
  write('trip/clip.mp4', 'new clip');
  let tripNow = trip;
  for (let i = 0; i < 40 && !tripNow.reload; i++) { await sleep(100); tripNow = await poll('/trip/index.html', trip.now); }
  assert.equal(tripNow.reload, true);
  assert.equal((await poll('/plan.html', plan.now)).reload, false);
  assert.equal(affects(path.join(root, 'plan.html'), '/plan.html', root), true);
  assert.equal(affects(path.join(root, 'trip/clip.mp4'), '/plan.html', root), false);
});

test('"show" knows whether the page is on screen', { timeout: 10_000 }, async () => {
  const post = (url, body) => ask(url, { method: 'POST', headers: { 'x-nebi-pages': '1' }, body });
  assert.deepEqual(JSON.parse((await post('/_/show', '/trip/index.html')).text), { visible: false }, 'no tab polls it');
  await poll('/plan.html');
  const asked = post('/_/show', '/plan.html');
  let question = null;
  for (let i = 0; i < 20 && !question; i++) { await sleep(50); question = (await poll('/plan.html')).show; }
  assert.ok(question, 'the open tab sees the question on its next poll');
  await post('/_/seen', question);
  assert.deepEqual(JSON.parse((await asked).text), { visible: true });
  await sleep(1500);
  assert.equal((await poll('/plan.html')).show, null, 'the question closes after its time');
  assert.deepEqual(JSON.parse((await post('/_/show', '/plan.html')).text), { visible: false }, 'a buried tab does not answer');
});

test('the gallery lists pages newest first, by title', () => {
  fs.utimesSync(path.join(root, 'trip/index.html'), new Date(), new Date(Date.now() + 60_000));
  assert.deepEqual(listPages(root).filter((p) => p.path).map((p) => [p.title, p.path]), [['Trip', '/trip/index.html'], ['The plan & more', '/plan.html']]);
});

test('a reply opens the pages it names, once each, at most three', () => {
  const home = dir;
  const at = (name) => path.join(root, name);
  const find = (text) => pagesIn(text, { root, home, copy: (id) => (id === 'AbC1' ? at('artifacts/x/index.html') : null) });
  assert.deepEqual(find(`The page: ${at('plan.html')}. Again: ~/Claude-pages/plan.html`), [at('plan.html')]);
  assert.deepEqual(find('In backticks: `~/Claude-pages/my trip/index.html`'), [at('my trip/index.html')]);
  assert.deepEqual(find(`[page](${at('a.html')}) **${at('b.html')}**`), [at('a.html'), at('b.html')]);
  assert.deepEqual(find('https://claude.ai/artifact/AbC1 and https://claude.ai/artifact/Nope'), [at('artifacts/x/index.html')]);
  assert.deepEqual(find('Nothing here, /etc/other.html, report.html'), []);
  assert.equal(find(['a', 'b', 'c', 'd'].map((n) => at(`${n}.html`)).join('\n')).length, 3);
});
