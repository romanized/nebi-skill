#!/usr/bin/env node
// pages: local pages that behave like artifacts. Every HTML page under ~/Documents/Claude-pages is served
// on this Mac only, opens by itself in Nebi's Chrome, and updates in place when its files change.
//
// Why: an artifact opens only for the Claude account that published it, and Nebi runs seven (19 Dec 2026).
// A local page needs no login, so it looks the same from every account. Published artifacts get a copy here
// too (hooks/artifact-account.mjs), and hooks/pages-open.mjs opens whatever page a reply names.
//
//   pages open <file> [--cwd <folder>]   show one page (the folder picks the Chrome profile, browser-open)
//   pages list                           every page, newest first
//   pages serve                          run the server in the foreground; `open` starts it when it is down
//
// The gallery is http://localhost:4774/. The server listens on 127.0.0.1 only, answers only to a localhost
// Host header (a web page cannot reach it under its own domain name) and serves nothing outside the folder.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry } from '../hooks/runtime.mjs';

const SELF = fileURLToPath(import.meta.url);
export const PORT = Number(process.env.NEBI_PAGES_PORT) || 4774;
export const ROOT = process.env.NEBI_PAGES_ROOT || path.join(os.homedir(), 'Documents', 'Claude-pages');
const STATE = process.env.NEBI_PAGES_STATE || path.join(os.homedir(), '.agents', 'nebi', 'pages');
const BASE = `http://localhost:${PORT}`;
// Changes when this file or the gallery changes, so `open` replaces a server left over from before a deploy.
const build = () => createHash('sha1').update(fs.readFileSync(SELF)).update(fs.readFileSync(GALLERY)).digest('hex').slice(0, 12);
const GALLERY = path.join(path.dirname(SELF), 'pages-gallery.html');
const TYPES = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json', csv: 'text/csv; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', woff: 'font/woff', woff2: 'font/woff2', pdf: 'application/pdf', wasm: 'application/wasm', glb: 'model/gltf-binary',
};
const SETTLE_MS = 250;
const POLL_MS = 800;
const ANSWER_MS = 1400; // longer than one poll, shorter than the CLI's 2 s wait
const KEPT_CHANGES = 200;

// Runs in every page. It polls instead of holding an event stream: Chrome allows six open connections to one
// host, so six open tabs with a stream each left every newer page waiting forever for its images (19 Dec 2026).
// `show` asks "is this page on screen?": a visible tab says so, a buried one closes itself (Chrome allows that
// for a tab with no history) because a fresh one is about to open in front. A tab acts on each question once.
const LIVE = `<script>(()=>{if(top!==self)return;let s=-1,a='';const p=encodeURIComponent(location.pathname);
const t=()=>fetch('/_/poll?page='+p+'&since='+s,{cache:'no-store'}).then(r=>r.json()).then(r=>{if(r.reload)return location.reload();s=r.now;
if(r.show&&r.show!==a){a=r.show;document.visibilityState==='visible'?fetch('/_/seen',{method:'POST',headers:{'x-nebi-pages':'1'},body:r.show}):window.close()}})
.catch(()=>{}).finally(()=>setTimeout(t,${POLL_MS}));t()})()</script>`;

/** The page's address path for a file under the root ("/a/index.html"), or null when it is outside it or missing. */
export function pagePath(file, root = ROOT) {
  let full;
  try {
    full = fs.realpathSync(file.replace(/^~(?=\/)/, os.homedir()));
    if (fs.statSync(full).isDirectory()) full = fs.realpathSync(path.join(full, 'index.html'));
  } catch { return null; }
  const relative = path.relative(fs.realpathSync(root), full);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !relative.endsWith('.html')) return null;
  return `/${relative.split(path.sep).map(encodeURIComponent).join('/')}`;
}

/** The file an address path serves, or null: nothing outside the root, nothing hidden. */
export function fileFor(pathname, root = ROOT) {
  let relative;
  try { relative = decodeURIComponent(pathname); } catch { return null; }
  if (relative.includes('\0') || relative.split('/').some((part) => part.startsWith('.'))) return null;
  try {
    const base = fs.realpathSync(root);
    const full = fs.realpathSync(path.join(base, relative));
    return full === base || full.startsWith(base + path.sep) ? full : null;
  } catch { return null; }
}

export function withLive(html) {
  const end = html.toLowerCase().lastIndexOf('</body>');
  return end < 0 ? html + LIVE : html.slice(0, end) + LIVE + html.slice(end);
}

const titleOf = (file) => {
  const head = Buffer.alloc(8192);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  const title = head.toString('utf8').match(/<title[^>]*>([^<]*)/i)?.[1].trim();
  return title?.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, '’') || path.basename(file, '.html');
};

/** Every page: top-level HTML files, and the HTML files one or two folders down. Newest first. */
export function listPages(root = ROOT) {
  const pages = [];
  const walk = (dir, depth) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 2) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.html')) {
        pages.push({ path: pagePath(full, root), title: titleOf(full), folder: path.relative(root, dir), changedAt: fs.statSync(full).mtimeMs });
      }
    }
  };
  if (fs.existsSync(root)) walk(root, 0);
  return pages.sort((a, b) => b.changedAt - a.changedAt);
}

/** Does a change to `changed` (an absolute file) show on this page? Its own file, or anything in its own folder. */
export function affects(changed, page, root = ROOT) {
  const file = fileFor(page, root);
  if (!file) return false;
  const dir = path.dirname(file);
  return changed === file || (dir !== fs.realpathSync(root) && changed.startsWith(dir + path.sep));
}

function sendFile(req, res, file) {
  const type = TYPES[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';
  const headers = { 'content-type': type, 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' };
  if (type.startsWith('text/html')) return res.writeHead(200, headers).end(withLive(fs.readFileSync(file, 'utf8')));
  const { size } = fs.statSync(file);
  // Video and audio seek by asking for byte ranges.
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (!range || (!range[1] && !range[2])) {
    res.writeHead(200, { ...headers, 'content-length': size, 'accept-ranges': 'bytes' });
    return fs.createReadStream(file).pipe(res);
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) return res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
  res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' });
  return fs.createReadStream(file, { start, end }).pipe(res);
}

/** The server: pages, the gallery, a poll per open tab, and "show this page" for the CLI. */
export function createServer({ root = ROOT, port = PORT } = {}) {
  const polled = new Map(); // page → when a tab last polled it
  const pending = new Map(); // page → the open "show" question
  const asked = new Map(); // show id → answer
  const changes = []; // { seq, files }, the last KEPT_CHANGES
  let seq = 0;
  const started = build();
  const own = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);

  // A visible tab polls every POLL_MS; no recent poll means no tab can answer. The question stays up for the
  // whole ANSWER_MS, so buried copies that poll in that time close themselves even after a visible one answered.
  const show = (page) => new Promise((resolve) => {
    if (Date.now() - (polled.get(page) ?? 0) > POLL_MS * 3) return resolve(false);
    const id = createHash('sha1').update(`${page}${process.hrtime.bigint()}`).digest('hex');
    pending.set(page, id);
    asked.set(id, () => resolve(true));
    setTimeout(() => { asked.delete(id); if (pending.get(page) === id) pending.delete(page); resolve(false); }, ANSWER_MS).unref();
  });
  const changedSince = (since, page) => since >= 0 && (since < seq - changes.length
    || changes.some((c) => c.seq > since && (page === '/' || c.files.some((f) => affects(f, page, root)))));

  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, BASE);
    if (!own.has(req.headers.host)) return res.writeHead(403).end();
    const json = (value) => res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value));
    if (req.method === 'POST') {
      // A custom header cannot be sent from another site without a preflight, which nothing here answers.
      if (req.headers['x-nebi-pages'] !== '1') return res.writeHead(403).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      if (pathname === '/_/seen') { asked.get(body)?.(); return res.writeHead(204).end(); }
      if (pathname === '/_/show') return json({ visible: await show(body) });
      if (pathname === '/_/quit') { res.writeHead(204).end(); return process.exit(0); }
      return res.writeHead(404).end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
    if (pathname === '/_/health') return json({ name: 'nebi-pages', build: started });
    if (pathname === '/_/list') return json(listPages(root));
    if (pathname === '/_/poll') {
      const page = searchParams.get('page') ?? '';
      polled.set(page, Date.now());
      return json({ now: seq, reload: changedSince(Number(searchParams.get('since') ?? -1), page), show: pending.get(page) ?? null });
    }
    if (pathname === '/') return sendFile(req, res, GALLERY);
    const file = fileFor(pathname, root);
    if (!file) return res.writeHead(404, { 'content-type': 'text/plain' }).end('No page here. All pages: /');
    if (!fs.statSync(file).isDirectory()) return sendFile(req, res, file);
    const index = path.join(file, 'index.html');
    if (!fs.existsSync(index)) return res.writeHead(404, { 'content-type': 'text/plain' }).end('No index.html in this folder. All pages: /');
    return res.writeHead(302, { location: pagePath(index, root) }).end();
  });

  const changed = new Set();
  let timer;
  fs.mkdirSync(root, { recursive: true });
  const base = fs.realpathSync(root);
  const watcher = fs.watch(base, { recursive: true }, (_event, name) => {
    if (!name) return;
    changed.add(path.join(base, name));
    clearTimeout(timer);
    timer = setTimeout(() => {
      changes.push({ seq: ++seq, files: [...changed] });
      changed.clear();
      if (changes.length > KEPT_CHANGES) changes.shift();
    }, SETTLE_MS);
  });
  server.on('close', () => { watcher.close(); clearTimeout(timer); });
  return server;
}

const post = (route, body) => fetch(`http://127.0.0.1:${PORT}${route}`, { method: 'POST', headers: { 'x-nebi-pages': '1' }, body, signal: AbortSignal.timeout(2000) });
const health = () => fetch(`http://127.0.0.1:${PORT}/_/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json()).catch(() => null);

/** Makes sure the server of this build answers; it is a detached process that outlives the session that started it. */
async function ensureServer() {
  const running = await health();
  if (running?.build === build()) return;
  if (running?.name === 'nebi-pages') await post('/_/quit', '').catch(() => {});
  spawn(process.execPath, [SELF, 'serve'], { detached: true, stdio: 'ignore', cwd: os.homedir() }).unref();
  for (let i = 0; i < 40; i++) {
    if ((await health())?.build === build()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the page server did not start on port ${PORT}`);
}

/** Opens a link in the Chrome profile the folder belongs to; browser-open keeps it out of the agents' Chromes. */
export function openLink(url, cwd) {
  spawn(path.join(path.dirname(SELF), 'browser-open'), [url], { cwd, detached: true, stdio: 'ignore' }).unref();
}

const openedFile = (page) => path.join(STATE, 'opened', createHash('sha1').update(page).digest('hex'));

/** Has this page changed since it was last put in front of Nebi? */
export function isNews(file) {
  const page = pagePath(file);
  if (!page) return false;
  try { return fs.statSync(fileFor(page)).mtimeMs > Number(fs.readFileSync(openedFile(page), 'utf8')); } catch { return true; }
}

/** Puts a page in front: nothing to do when it is already on screen (it updates itself), else a new tab. Returns its address. */
export async function openPage(file, { cwd = process.cwd(), open = openLink } = {}) {
  const page = pagePath(file);
  if (!page) throw new Error(`not a page under ${ROOT}: ${file}`);
  await ensureServer();
  const { visible } = await (await post('/_/show', page)).json();
  if (!visible) open(BASE + page, cwd);
  fs.mkdirSync(path.dirname(openedFile(page)), { recursive: true });
  fs.writeFileSync(openedFile(page), String(fs.statSync(fileFor(page)).mtimeMs));
  return BASE + page;
}

async function main([command, target, flag, cwd]) {
  if (command === 'serve') return createServer().on('error', (e) => { console.error(`pages: ${e.message}`); process.exit(1); }).listen(PORT, '127.0.0.1');
  if (command === 'list') return listPages().forEach((p) => console.log(`${new Date(p.changedAt).toISOString().slice(0, 16)}  ${p.title}  ${BASE}${p.path}`));
  if (command === 'open' && target) return console.log(await openPage(target, { cwd: flag === '--cwd' && cwd ? cwd : process.cwd() }));
  throw new Error('usage: pages open <file> [--cwd <folder>] | list | serve');
}

if (isEntry(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => { console.error(`pages: ${error.message}`); process.exit(1); });
}
