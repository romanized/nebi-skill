#!/usr/bin/env node
// upstreams.mjs — read-only status for the Nebi upstream register (upstreams.json).
// Usage: node upstreams.mjs [--register <file>] [--offline] [--json] [--all]
//        node upstreams.mjs --docs [--mark-reviewed <id|all>] [--register <file>]
//        node upstreams.mjs --library [--project <name> | --here] [--json] [--register <file>]
//        node upstreams.mjs --find <words...> [--all] [--json] [--register <file>]
//        node upstreams.mjs --park-candidates [--days 60] [--json] [--register <file>]
// For every registered source it answers: is it installed where the register
// says, does the installed folder still match the pinned upstream (local edits),
// and has upstream changed since the pin (behind)? Skills in the listed global
// lock must be registered; project skills-CLI locks under `lockRoots` are read
// automatically and also checked for being visible to only one client.
// It never installs, updates or edits a skill. Its only writes are a blobless
// Git cache under ~/.agents/nebi/cache/upstreams/ used to compare trees.
// --help (-h) prints this usage and exits 0; an unknown flag prints it and exits 1.
//
// Plugins: an installed path under plugins/cache/<marketplace>/<plugin> is read
// through the config dir's plugins/installed_plugins.json by its key
// (<plugin>@<marketplace>), so a plugin auto-update never makes it "missing".
// Register those paths without the version folder. The row names the installed
// version and commit next to the pin, and says when the plugin is disabled.
// Enabled user-scope plugins that no entry names print as "unregistered plugin
// <key>"; a local-folder marketplace (nebi-mods, built from this repo) is skipped.
// The config dir is ~/.claude ($NEBI_CLAUDE_DIR overrides it, for tests).
//
// --docs does the same for the documentation pages the doctrine is built from
// (the register's `docs` list). Each page is fetched and hashed after
// normalizing: a served Markdown export as is, HTML and RSS with script, style
// and tags stripped and entities decoded, whitespace collapsed in both. One line
// per entry: unchanged, CHANGED since <reviewed>, NEW POSTS (an index's post
// links missing from its stored list) or ERROR <reason>. Like the repo mode, it
// exits 0 whenever the check ran, even with something to review, and 1 only when
// it could not run: the lines are the signal. --mark-reviewed writes today's
// date, the current hash and an index's post list into the register for that
// entry (or all); it is docs mode's only write, never touches doctrine, and exits
// 1 if an entry could not be fetched (that entry is left as it was).
// Gotchas: mark the master (claude-home/nebi/upstreams.json in the repo), then
// redeploy; a mark on a deployed copy is overwritten by the next deploy. Index
// posts are RSS item links, or links below the registered URL's folder, so keep
// the registered URL even when it redirects (claude.dev/blog/ lands on the home
// page; registering that would make every site link a post). An index that
// yields no posts reports ERROR, because a redesign would otherwise hide new
// posts for good. Generic slugs can redirect: OpenAI's prompt-guidance serves
// latest-model, so a model's own guide is registered by its model URL.
//
// --library lists the register as a library of everything researched, whatever the
// verdict: name, status, scope, when to reach for it, and whether an update command
// exists. Offline and read-only. Status is an entry's `status` (installed, saved,
// declined) when set, else derived: installed paths mean installed, a parked skill
// declined, anything else saved; so `status` is needed only where that guess is wrong
// (an MCP or plugin install has no path, a reviewed reference was turned down). Scope is
// the entry's `projects` (main-repo folder basenames; absent = global), plus "global"
// when an installed path sits outside the lockRoots. --project matches a basename
// case-insensitively; --here takes it from the cwd's git common dir (context.mjs
// identify), so a worktree maps to its main repo.
//
// --find <words> searches the library for something to load now: installed, parked (moved out of
// ~/.claude/skills into ~/.agents/skills-project-packs, so it is off the skill listing) and saved
// entries, matched on name, why, use_when and decision. Each hit prints how to load it: the Skill
// name, the parked SKILL.md to Read, or a pinned `npx skills use` that prints a saved skill without
// installing it. Offline and read-only. Restore a parked skill to the listing with
// `mv ~/.agents/skills-project-packs/<name> ~/.claude/skills/<name>` and drop its `parked` field.
//
// --park-candidates lists skills on the Claude listing (~/.claude/skills) that could be parked, for a
// monthly diet. Eligible means all of: zero loads in the window (skill-usage.mjs: logged loads plus
// Read loads scanned from transcripts; default 60 days); not a nebi-* skill; not named as a route in
// CLAUDE.md, rules/ or any other installed skill's text; not a handoff target of a skill used in the
// window; and an oldest register date (its install or naming) older than 30 days, or, when the register
// has no date for it, a folder older than 30 days. Each candidate prints why, and the exact commands
// to park it. It never moves anything itself. The scan reads every transcript touched in the window.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const expand = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const tilde = (p) => (p.startsWith(os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);
const here = path.dirname(fileURLToPath(import.meta.url));
const registerPath = path.resolve(expand(option('--register') ?? path.join(here, 'upstreams.json')));
const cacheRoot = expand(process.env.NEBI_UPSTREAM_CACHE ?? '~/.agents/nebi/cache/upstreams');
const offline = flag('--offline');
const firstLine = (err) => String(err?.message ?? err).split('\n')[0];

// Flags that take the next argument as their value; --find takes every word up to the next flag.
const VALUE_FLAGS = new Set(['--register', '--mark-reviewed', '--project', '--days']);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, '--offline', '--json', '--all', '--docs', '--library', '--here', '--find', '--park-candidates', '--help', '-h']);

/** The first argument that looks like a flag but is not one, or null. */
export function unknownFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (VALUE_FLAGS.has(argv[i])) { i++; continue; }
    if (argv[i].startsWith('-') && !KNOWN_FLAGS.has(argv[i])) return argv[i];
  }
  return null;
}

/** The usage lines from this file's header. */
const usage = () => fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')
  .filter((line) => /^\/\/ (?:Usage:| {7}node )/.test(line))
  .map((line) => line.slice(3))
  .join('\n');

// Plugins are resolved through Claude Code's own install record, not a fixed versioned folder.
// ~/.claude is the home the register describes; other account dirs link their plugins folder to it.
const claudeDir = expand(process.env.NEBI_CLAUDE_DIR ?? '~/.claude');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
let pluginState;
function plugins() {
  pluginState ??= {
    installed: readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'))?.plugins ?? {},
    enabled: readJson(path.join(claudeDir, 'settings.json'))?.enabledPlugins ?? {},
    marketplaces: readJson(path.join(claudeDir, 'plugins', 'known_marketplaces.json')) ?? {},
  };
  return pluginState;
}

const PLUGIN_PATH = /(?:^|\/)plugins\/cache\/([^/]+)\/([^/]+)(?:\/[^/]+)?\/?$/;
/** The plugin key (<plugin>@<marketplace>) of a plugin cache path, versioned or not, or null. */
export const pluginKey = (p) => { const m = PLUGIN_PATH.exec(p.replaceAll('\\', '/')); return m ? `${m[2]}@${m[1]}` : null; };

/** The install record for a plugin key: the user-scope one first. */
function pluginRecord(key) {
  const records = plugins().installed[key];
  if (!Array.isArray(records) || !records.length) return null;
  return records.find((r) => r?.scope === 'user') ?? records[0];
}

const short = (sha) => sha.slice(0, 12);
/** "stripe@mkt 0.11.17, commit deae744bc0cb, pin d8e14797c726, disabled" */
function pluginNote(key, record, pin) {
  const parts = [`${key} ${record.version ?? '?'}`];
  const sha = record.gitCommitSha;
  if (sha && pin) parts.push(sha.startsWith(pin) || pin.startsWith(sha) ? `commit ${short(sha)} = pin` : `commit ${short(sha)}, pin ${short(pin)}`);
  else if (sha) parts.push(`commit ${short(sha)}, no pin`);
  if (plugins().enabled[key] === false) parts.push('disabled');
  return parts.join(', ');
}

/** Every plugin key an entry names: a skill or source name, a plugin cache path, or its update command. */
function namedPlugins(register) {
  const keys = new Set();
  const KEY = /[\w.-]+@[\w.-]+/g;
  for (const source of register.sources ?? []) {
    for (const item of [source, ...(source.skills ?? [])]) {
      if (/^[\w.-]+@[\w.-]+$/.test(item.name ?? '')) keys.add(item.name);
      for (const p of [...(item.installed ?? []), ...(item.parked ? [item.parked] : [])]) { const key = pluginKey(p); if (key) keys.add(key); }
    }
    for (const [key] of (source.update ?? '').matchAll(KEY)) keys.add(key);
  }
  return keys;
}

/** Enabled user-scope plugins that no register entry names (local-folder marketplaces skipped). */
export function unregisteredPlugins(register) {
  const { installed, enabled, marketplaces } = plugins();
  const named = namedPlugins(register);
  return Object.keys(installed).filter((key) => {
    if (enabled[key] !== true || named.has(key)) return false;
    if (!Array.isArray(installed[key]) || !installed[key].some((r) => r?.scope === 'user')) return false;
    return marketplaces[key.split('@').pop()]?.source?.source !== 'directory';
  }).sort();
}

function git(cwd, ...gitArgs) {
  return execFileSync('git', gitArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
}

const isRemote = (repo) => /^[\w.-]+\/[\w.-]+$/.test(repo) || /^(?:https?|file):\/\//.test(repo);
// A project's skills-lock.json is the project's text, not Nebi's: its sources may only be
// GitHub `owner/repo` or http(s), never file:// or another transport that runs locally.
const isProjectRemote = (repo) => /^[\w.-]+\/[\w.-]+$/.test(repo) || /^https?:\/\/[^\s]+$/.test(repo);
// A pin git can only read as a commit or ref name: never an option (`--upload-pack=…`).
const SAFE_REF = /^(?!.*\.\.)[A-Za-z0-9_][\w./-]{0,199}$/;
// A project lock's skill name becomes a folder name: no separators and no `..`.
const isSafeName = (name) => name !== '' && !/[/\\]|\.\./.test(name);
const repoUrl = (repo) => (/^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo);

/** Blobless bare cache per repo: trees are enough to compare skill folders. */
function cacheFor(repo) {
  const dir = path.join(cacheRoot, repo.replace(/[^A-Za-z0-9._-]+/g, '__'));
  if (!fs.existsSync(path.join(dir, 'HEAD'))) {
    fs.mkdirSync(cacheRoot, { recursive: true });
    git(cacheRoot, 'clone', '-q', '--bare', '--depth=1', '--filter=blob:none', '--', repoUrl(repo), dir);
  }
  return dir;
}

function fetchCommit(dir, ref) {
  if (!SAFE_REF.test(ref)) throw new Error(`refused ref ${JSON.stringify(ref.slice(0, 40))}`);
  if (ref !== 'HEAD') {
    try { git(dir, 'cat-file', '-e', `${ref}^{commit}`); return ref; } catch { /* not cached yet */ }
  }
  git(dir, 'fetch', '-q', '--depth=1', '--filter=blob:none', '--', 'origin', ref);
  return git(dir, 'rev-parse', 'FETCH_HEAD').trim();
}

// One fetch of HEAD per repo per run, shared by registered and project skills.
const repos = new Map();
function openRepo(repo) {
  if (offline || !repo || !isRemote(repo)) return null;
  if (!repos.has(repo)) {
    try {
      const dir = cacheFor(repo);
      repos.set(repo, { dir, head: fetchCommit(dir, 'HEAD') });
    } catch (err) {
      repos.set(repo, { error: firstLine(err) });
    }
  }
  return repos.get(repo);
}

function treeAt(dir, commit, folder) {
  try { return git(dir, 'rev-parse', `${commit}:${folder}`).trim(); } catch { return null; }
}

const gitObject = (type, body) => createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest('hex');

// The skills CLI leaves these out when it copies a skill (installer.ts EXCLUDE_*),
// running a skill's scripts creates caches, and plugin caches carry in-use markers;
// none of these is a local edit.
const SKIP_FILES = new Set(['metadata.json', '.DS_Store']);
const SKIP_DIRS = new Set(['.git', '__pycache__', '__pypackages__', '.in_use']);
const skipped = (rel) => {
  const parts = rel.split('/');
  return SKIP_FILES.has(parts[parts.length - 1]) || parts.slice(0, -1).some((part) => SKIP_DIRS.has(part));
};

/** path -> git blob id for every file under a local folder, minus CLI exclusions. */
function localFiles(dir, prefix = '', files = new Map()) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) { if (!SKIP_DIRS.has(name)) localFiles(full, rel, files); continue; }
    if (skipped(rel)) continue;
    files.set(rel, gitObject('blob', stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(full)) : fs.readFileSync(full)));
  }
  return files;
}

/** path -> blob id under a commit's folder or a bare tree id, from the blobless cache. */
function upstreamFiles(dir, treeish, folder) {
  const files = new Map();
  for (const record of git(dir, 'ls-tree', '-r', '-z', folder ? `${treeish}:${folder}` : treeish).split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const rel = record.slice(tab + 1);
    if (!skipped(rel)) files.set(rel, record.slice(0, tab).split(' ')[2]);
  }
  return files;
}

function editedFiles(local, upstream) {
  const names = new Set([...local.keys(), ...upstream.keys()]);
  return [...names].filter((name) => local.get(name) !== upstream.get(name)).sort();
}

const fileList = (edited) => `${edited.length} file${edited.length === 1 ? '' : 's'}: ${edited.slice(0, 3).join(', ')}${edited.length > 3 ? ', …' : ''}`;

/** Git tree id of a local folder, computed like `git write-tree` (fallback when no file list is available). */
export function localTreeHash(dir) {
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === '.DS_Store') continue;
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory() && SKIP_DIRS.has(name)) continue;
    let mode;
    let id;
    if (stat.isSymbolicLink()) { mode = '120000'; id = gitObject('blob', Buffer.from(fs.readlinkSync(full))); }
    else if (stat.isDirectory()) { id = localTreeHash(full); mode = '40000'; if (!id) continue; }
    else { mode = stat.mode & 0o111 ? '100755' : '100644'; id = gitObject('blob', fs.readFileSync(full)); }
    entries.push({ name, mode, id, key: Buffer.from(mode === '40000' ? `${name}/` : name) });
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => Buffer.compare(a.key, b.key));
  return gitObject('tree', Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.id, 'hex')])));
}

function installState(item, pinTree, upstream, label = 'pin', pinRef = null) {
  if (item.kind === 'reference') return 'reference only';
  if (!item.installed?.length) return item.parked ? `parked in ${item.parked}` : 'not installed';
  const states = item.installed.map((p) => {
    let real = expand(p);
    let note = '';
    const key = pluginKey(p);
    if (key) {
      // A plugin's folder is whatever version Claude Code installed last.
      const record = pluginRecord(key);
      if (!record?.installPath) return `plugin ${key} not in installed_plugins.json`;
      real = expand(record.installPath);
      if (!fs.existsSync(real)) return `missing ${tilde(real)} (plugin ${key})`;
      note = ` (plugin ${pluginNote(key, record, pinRef)})`;
    } else if (!fs.existsSync(real)) return `missing ${p}`;
    if (upstream) {
      const edited = editedFiles(localFiles(fs.realpathSync(real)), upstream);
      if (edited.length === 0) return `matches ${label}${note}`;
      // Without a pin, a difference from HEAD may be an older install rather than an edit.
      return `${label === 'upstream HEAD' ? `differs from upstream HEAD, behind or edited, in ${p} (${fileList(edited)})` : `local edits in ${p} (${fileList(edited)})`}${note}`;
    }
    if (!pinTree) return `installed${note}`;
    return `${localTreeHash(fs.realpathSync(real)) === pinTree ? `matches ${label}` : `local edits in ${p}`}${note}`;
  });
  return [...new Set(states)].join('; ');
}

function checkSkill(repo, skill, sourcePin, label) {
  let pin = null;
  let pinError = null;
  const ref = skill.pin ?? sourcePin;
  if (repo?.dir && ref) {
    try { pin = fetchCommit(repo.dir, ref); } catch { pinError = SAFE_REF.test(ref) ? `pin ${ref.slice(0, 12)} not fetchable upstream` : 'pin refused: not a commit or ref name'; }
  }
  const pinTree = skill.tree ?? (pin ? treeAt(repo.dir, pin, skill.path) : null);
  const headTree = repo?.head ? treeAt(repo.dir, repo.head, skill.path) : null;
  let upstream = 'upstream not checked';
  if (repo?.error) upstream = `upstream unreachable: ${repo.error}`;
  else if (pinError) upstream = pinError;
  else if (repo?.head) {
    if (!headTree) upstream = 'removed or renamed upstream';
    else if (!pinTree) upstream = 'unpinned';
    else upstream = headTree === pinTree ? 'current' : `changed upstream (HEAD ${repo.head.slice(0, 12)})`;
  }
  let files = null;
  if (repo?.dir) {
    // Without any pin, compare against HEAD: equal means current; different means behind or edited.
    const treeish = pin ?? skill.tree ?? (!pinTree && repo.head ? repo.head : null);
    const folder = pin || (!pinTree && repo.head) ? skill.path : '';
    if (treeish) { try { files = upstreamFiles(repo.dir, treeish, folder); } catch { files = null; } }
  }
  const matchLabel = pin || skill.tree ? label : 'upstream HEAD';
  return `${upstream}; ${installState(skill, pinTree, files, matchLabel, ref)}`;
}

function checkSource(source) {
  const repo = openRepo(source.repo);
  const rows = [];
  const skills = source.skills ?? [];
  if (skills.length === 0) {
    let upstream = 'upstream not checked';
    if (repo?.error) upstream = `upstream unreachable: ${repo.error}`;
    else if (repo?.head) upstream = repo.head === source.pin ? 'current' : `upstream moved to ${repo.head.slice(0, 12)}`;
    rows.push({ source: source.name, item: `(${source.kind ?? 'source'})`, status: `${upstream}; ${installState(source, null, null, 'pin', source.pin)}` });
  }
  for (const skill of skills) rows.push({ source: source.name, item: skill.name, status: checkSkill(repo, skill, source.pin, 'pin') });
  const behind = rows.some((r) => /changed upstream|upstream moved|removed or renamed/.test(r.status));
  return { rows, update: behind && source.update ? source.update.replaceAll('<SHA>', repo?.head ?? '<SHA>') : null };
}

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function unregistered(register) {
  const known = new Set(register.sources.flatMap((s) => (s.skills ?? []).map((k) => k.name)));
  const found = [];
  for (const lockPath of register.locks ?? []) {
    const lock = readLock(expand(lockPath));
    for (const [name, entry] of Object.entries(lock?.skills ?? {})) {
      if (!known.has(name)) found.push({ name, source: entry.source ?? '?', lock: lockPath });
    }
  }
  return found;
}

/** skills-lock.json files one or two levels below each lock root, minus explicitly registered locks. */
function projectLocks(register) {
  const explicit = new Set((register.locks ?? []).map((p) => path.resolve(expand(p))));
  const found = [];
  for (const root of register.lockRoots ?? []) {
    const base = expand(root);
    if (!fs.existsSync(base)) continue;
    const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(base, d.name));
    for (const dir of dirs.flatMap((d) => [d, ...fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => path.join(d, e.name))])) {
      const file = path.join(dir, 'skills-lock.json');
      if (fs.existsSync(file) && !explicit.has(path.resolve(file))) found.push(file);
    }
  }
  return found.sort();
}

/** Every skill in the project locks: upstream state, local edits, and which clients can load it. */
function checkProjects(register) {
  const rows = [];
  const locks = projectLocks(register);
  for (const file of locks) {
    const project = path.dirname(file);
    for (const [name, entry] of Object.entries(readLock(file)?.skills ?? {})) {
      const source = entry.source ?? '?';
      if (!isSafeName(name)) {
        rows.push({ project: tilde(project), item: name, source, status: 'refused: skill name has a path separator or ..' });
        continue;
      }
      const places = ['.agents/skills', '.claude/skills'].map((base) => path.join(project, base, name));
      const skill = {
        name, path: path.posix.dirname(entry.skillPath ?? `${name}/SKILL.md`).replace(/^\.$/, ''),
        pin: entry.ref, installed: places.filter((p) => fs.existsSync(p)).map(tilde),
      };
      const [codex, claude] = places.map((p) => fs.existsSync(p));
      const reach = codex && claude ? '' : codex ? '; Codex only (no .claude/skills link)' : claude ? '; Claude Code only' : '';
      const status = isProjectRemote(source) ? checkSkill(openRepo(source), skill, null, 'pin') : `local source ${source}; ${installState(skill)}`;
      // The project column already names the folder; keep only the client-relative path.
      rows.push({ project: tilde(project), item: name, source, status: `${status}${reach}`.replaceAll(`${tilde(project)}/`, '') });
    }
  }
  return { locks: locks.length, rows };
}

const clean = (row) => /^(?:current|unpinned|upstream not checked); matches (?:pin|upstream HEAD)$/.test(row.status);

function main() {
  const register = JSON.parse(fs.readFileSync(registerPath, 'utf8'));
  const results = register.sources.map((source) => ({ name: source.name, ...checkSource(source) }));
  const strays = unregistered(register);
  const strayPlugins = unregisteredPlugins(register);
  const projects = checkProjects(register);
  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify({ register: registerPath, offline, results, unregistered: strays, unregisteredPlugins: strayPlugins, projects }, null, 2)}\n`);
    return;
  }
  console.log(`Upstream register: ${registerPath}${offline ? ' (offline: install checks only)' : ''}`);
  for (const result of results) {
    for (const row of result.rows) console.log(`  ${row.source.padEnd(36)} ${row.item.padEnd(34)} ${row.status}`);
    if (result.update) console.log(`    review the diff, then update: ${result.update}`);
  }
  if (strays.length) {
    console.log('In the global lock but not in the register (add them or remove them deliberately):');
    for (const s of strays) console.log(`  ${s.name.padEnd(30)} ${s.source}  [${s.lock}]`);
  }
  for (const key of strayPlugins) console.log(`unregistered plugin ${key} (enabled, user scope: add a register entry or disable it)`);
  const cleanCount = projects.rows.filter(clean).length;
  const shown = flag('--all') ? projects.rows : projects.rows.filter((row) => !clean(row));
  console.log(`Project installs: ${projects.rows.length} skills in ${projects.locks} project locks; ${cleanCount} clean${flag('--all') ? '' : ' (hidden; --all shows them)'}.`);
  for (const row of shown) console.log(`  ${row.project.padEnd(44)} ${row.item.padEnd(34)} ${row.status}`);
}

export const STATUSES = ['installed', 'saved', 'declined'];

/** An entry's library status: explicit `status`, else derived (see the header). */
export function entryStatus(source) {
  if (source.status) return source.status;
  const items = [source, ...(source.skills ?? [])];
  if (items.some((item) => item.installed?.length)) return 'installed';
  return items.some((item) => item.parked) ? 'declined' : 'saved';
}

/** First sentence, capped, for a one-line listing. */
const firstSentence = (text = '') => {
  const sentence = /^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  const line = sentence.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};

/** Library rows for every entry, or only those tagged for `project` (a main-repo basename). */
export function libraryRows(register, project) {
  const roots = (register.lockRoots ?? []).map((root) => path.join(expand(root), path.sep));
  const wanted = project?.toLowerCase();
  return register.sources
    .filter((source) => !wanted || (source.projects ?? []).some((name) => name.toLowerCase() === wanted))
    .map((source) => {
      const paths = [...(source.installed ?? []), ...(source.skills ?? []).flatMap((skill) => skill.installed ?? [])];
      const global = !source.projects?.length || paths.some((p) => !roots.some((root) => expand(p).startsWith(root)));
      return {
        name: source.name,
        kind: source.kind ?? 'source',
        status: entryStatus(source),
        scope: [...(global ? ['global'] : []), ...(source.projects ?? [])],
        use_when: source.use_when ?? firstSentence(source.why ?? source.decision),
        update: Boolean(source.update),
      };
    })
    .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status));
}

async function libraryMain() {
  const register = JSON.parse(fs.readFileSync(registerPath, 'utf8'));
  let project = option('--project');
  if (flag('--project') && (!project || project.startsWith('--'))) throw new Error('--project needs a main-repo folder name');
  if (flag('--here')) {
    const { identify } = await import('./context.mjs');
    project = identify(process.cwd()).name;
  }
  const rows = libraryRows(register, project);
  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify({ register: registerPath, project: project ?? null, entries: rows }, null, 2)}\n`);
    return;
  }
  const counts = STATUSES.map((status) => `${rows.filter((row) => row.status === status).length} ${status}`).join(', ');
  console.log(`Library${project ? ` for ${project}` : ''}: ${rows.length} entries (${counts}). Register: ${registerPath}`);
  const width = Math.min(48, Math.max(0, ...rows.map((row) => row.name.length)));
  for (const row of rows) {
    console.log(`  ${row.status.padEnd(9)} ${row.name.padEnd(width)} [${row.scope.join(', ')}]${row.update ? ' (update cmd)' : ''} ${row.use_when}`);
  }
}

// The skills CLI version whose `use` prints a skill without installing it (reviewed, pinned).
const SKILLS_CLI = 'skills@1.10.1';
const listedInClaude = (p) => /^~\/\.claude\//.test(p) || expand(p).startsWith(path.join(os.homedir(), '.claude', path.sep));

/** How an agent loads one library item now: by name, by reading its parked SKILL.md, or by printing it from its pin. */
function loadHint(source, item, status) {
  if (status === 'parked') return `Read ${path.join(expand(item.parked), 'SKILL.md')}`;
  if (status === 'installed') return item === source ? `already installed (${source.kind ?? 'source'} from ${source.repo}); the register entry says where` : `Skill ${item.name}`;
  const pin = item.pin ?? source.pin;
  if (item !== source && isRemote(source.repo) && pin && SAFE_REF.test(pin)) {
    return `DISABLE_TELEMETRY=1 npx ${SKILLS_CLI} use ${source.repo}#${pin} --skill ${item.name}`;
  }
  return source.update ? `install: ${source.update}` : `see ${source.repo}${pin ? ` @ ${pin.slice(0, 12)}` : ''}`;
}

/** The `description:` of the first SKILL.md found at a parked or installed path, or ''. Offline. */
function skillDescription(item) {
  for (const place of [item.parked, ...(item.installed ?? [])].filter(Boolean)) {
    let head;
    try { head = fs.readFileSync(path.join(expand(place), 'SKILL.md'), 'utf8').slice(0, 6000).split(/\r?\n/); } catch { continue; }
    const at = head.findIndex((line) => /^description:/.test(line));
    if (at < 0) continue;
    const value = head[at].slice('description:'.length).trim();
    // A YAML block scalar (| or >) continues on the indented lines below.
    const text = /^[|>][+-]?$/.test(value)
      ? head.slice(at + 1).filter((line, i, all) => all.slice(0, i + 1).every((l) => /^\s+\S|^\s*$/.test(l))).join(' ')
      : value.replace(/^(["'])([\s\S]*)\1$/, '$2');
    if (text.trim()) return text.replace(/\s+/g, ' ').trim();
  }
  return '';
}

/** A whole-word matcher for a word and its plain inflections (scrape finds scraping, scraper, scrapes; feed not feedback). */
const wordMatcher = (word) => {
  const lower = word.toLowerCase();
  const base = lower.replace(/(?:ing|ers?|ed|es|e|s)$/, '');
  const root = base.length >= 3 ? base : lower;
  return new RegExp(`(?<![a-z0-9])${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:e|es|s|ing|ed|er|ers)?(?![a-z0-9])`);
};

/**
 * Library items for some words, matched case-insensitively on name, why, use_when, decision and the
 * skill's own SKILL.md description: installed, parked and saved; declined only when parked. One row
 * per skill, or per source without skills. Items matching every word come first; when none does,
 * the items matching the most words are returned with `partial: true`. A skill is parked when it has
 * a `parked` path and no installed path Claude Code lists (~/.claude/...).
 */
export function findRows(register, words) {
  const terms = words.filter(Boolean).map(wordMatcher);
  if (!terms.length) throw new Error('--find needs at least one word');
  const rows = [];
  for (const source of register.sources) {
    const sourceStatus = entryStatus(source);
    for (const item of source.skills?.length ? source.skills : [source]) {
      const installed = item.installed ?? [];
      // A listed skill of an installed source with no path was reviewed and left out: saved.
      let status = installed.length ? 'installed' : item !== source && sourceStatus === 'installed' ? 'saved' : sourceStatus;
      if (item.parked && !installed.some(listedInClaude)) status = 'parked';
      if (status === 'declined') continue;
      const own = item === source ? '' : skillDescription(item);
      const text = [item.name, source.name, source.repo, own, source.why, item.use_when, source.use_when, source.decision].filter(Boolean).join(' ').toLowerCase();
      const hits = terms.filter((term) => term.test(text)).length;
      if (!hits) continue;
      const inName = terms.filter((term) => term.test(`${item.name} ${source.name}`.toLowerCase())).length;
      const useWhen = item.use_when ?? (own ? firstSentence(own) : source.use_when ?? firstSentence(source.why ?? source.decision));
      rows.push({ name: item.name, source: source.name, status, use_when: useWhen, load: loadHint(source, item, status), hits, inName });
    }
  }
  const best = Math.max(0, ...rows.map((row) => row.hits));
  const partial = best < terms.length;
  const order = ['installed', 'parked', 'saved'];
  return rows.filter((row) => row.hits === best)
    .sort((a, b) => b.inName - a.inName || order.indexOf(a.status) - order.indexOf(b.status) || a.name.localeCompare(b.name))
    .map(({ hits, inName, ...row }) => (partial ? { ...row, partial } : row));
}

const FIND_SHOWN = 12;

function findMain() {
  const register = JSON.parse(fs.readFileSync(registerPath, 'utf8'));
  const start = args.indexOf('--find') + 1;
  const words = [];
  for (let i = start; i < args.length && !args[i].startsWith('--'); i++) words.push(...args[i].split(/\s+/));
  const rows = findRows(register, words);
  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify({ register: registerPath, words, entries: rows }, null, 2)}\n`);
    return;
  }
  const partial = rows.some((row) => row.partial) ? ' (none matches every word; these match the most)' : '';
  console.log(`Library matches for "${words.join(' ')}": ${rows.length}${partial}. A parked or saved skill goes into the project (.claude/skills) when the build needs it, not global.`);
  const shown = flag('--all') ? rows : rows.slice(0, FIND_SHOWN);
  for (const row of shown) {
    console.log(`  ${row.status.padEnd(9)} ${row.name}${row.name === row.source ? '' : ` (${row.source})`}: ${row.use_when}`);
    console.log(`            load: ${row.load}`);
  }
  if (shown.length < rows.length) console.log(`  … ${rows.length - shown.length} more: add a word to narrow it, or --all`);
}

const PARK_RECENT_DAYS = 30;
const DATE = /\b(20\d\d-\d\d-\d\d)\b/g;
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Is `name` routed to in `text`? Hyphenated names by whole token; one-word names only in a route form (`name`, /name, see name, name skill). */
export function routeMention(name, text) {
  const n = escapeRe(name);
  if (name.includes('-')) return new RegExp(`(?<![\\w-])${n}(?![\\w-])`, 'i').test(text);
  return new RegExp(`\`/?${n}\`|(?<![\\w/-])/${n}(?![\\w-])|\\b(?:see|use|load|loads|try)\\s+(?:the\\s+)?${n}(?![\\w-])|(?<![\\w-])${n}\\s+skill\\b`, 'i').test(text);
}

/**
 * When a skill was installed or named, from its register entries (source or skill item): the newest
 * date next to an install word (installed, named, added, integrated, adopted), else the oldest date
 * that is not an update sweep, else null (the caller falls back to the folder's date). Sweep dates
 * ("2026-11-21 update sweep", "re-pinned") never count: sweeps would keep every skill recent forever.
 */
const INSTALL_WORD = /\b(?:installed|install|named|added|integrated|adopted)\b/i;
const SWEEP_WORD = /\b(?:update sweep|updated?|re-?pinn?ed|re-?installed|re-?registered)\b/i;
export function registerDate(register, name) {
  const texts = [];
  for (const source of register.sources ?? []) {
    const item = (source.skills ?? []).find((skill) => skill.name === name);
    if (item) texts.push(JSON.stringify(item), source.decision, source.why, source.notes, source.use_when);
    else if (source.name === name) texts.push(JSON.stringify(source));
  }
  const events = [];
  const plain = [];
  for (const text of texts.filter((t) => typeof t === 'string')) {
    for (const m of text.matchAll(DATE)) {
      const at = m.index + m[0].indexOf(m[1]);
      const before = text.slice(0, at).split(/[;.,]/).at(-1);
      const after = text.slice(at + m[1].length).split(/[;.,]|\d{4}-\d{2}-\d{2}/)[0];
      if (SWEEP_WORD.test(after)) continue;
      (INSTALL_WORD.test(`${before} ${after}`) ? events : plain).push(m[1]);
    }
  }
  return events.sort().at(-1) ?? plain.sort()[0] ?? null;
}

/** Shell-quote a path for a printed command, keeping a leading ~/ expandable. */
const shellPath = (p) => (/^[\w~./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`);

/**
 * Park candidates among `installed` (Map name -> { dir, text, linkTarget, born }) given `usage`
 * (Map name -> { logged, read } loads in the window) and `routes` ([{ label, text }]: CLAUDE.md, rules).
 * Pure, for tests: main gathers the inputs. Returns { candidates, skipped } where skipped counts each reason.
 */
export function parkCandidates({ register, installed, usage, routes, days, now = Date.now(), home = '~' }) {
  const used = new Set([...usage].filter(([, u]) => u.logged + u.read > 0).map(([name]) => name));
  const skipped = { used: 0, nebi: 0, routed: 0, handoff: 0, recent: 0 };
  const candidates = [];
  const recentCut = now - PARK_RECENT_DAYS * 86400000;
  for (const [name, skill] of [...installed].sort(([a], [b]) => a.localeCompare(b))) {
    if (used.has(name)) { skipped.used++; continue; }
    if (name.startsWith('nebi-')) { skipped.nebi++; continue; }
    const others = [...routes, ...[...installed].filter(([other]) => other !== name).map(([other, s]) => ({ label: other, text: s.text }))];
    if (others.some((route) => routeMention(name, route.text))) { skipped.routed++; continue; }
    const token = new RegExp(`(?<![\\w-])${escapeRe(name)}(?![\\w-])`, 'i');
    if ([...used].some((other) => other !== name && installed.has(other) && token.test(installed.get(other).text))) { skipped.handoff++; continue; }
    const dated = registerDate(register, name);
    const when = dated ? Date.parse(`${dated}T00:00:00Z`) : skill.born;
    if (when >= recentCut) { skipped.recent++; continue; }
    const age = Math.floor((now - when) / 86400000);
    const u = usage.get(name) ?? { logged: 0, read: 0 };
    const from = `${home}/.claude/skills/${name}`;
    const to = `${home}/.agents/skills-project-packs/${name}`;
    const commands = skill.linkTarget
      ? [`cp -R ${shellPath(skill.linkTarget)} ${shellPath(to)} && rm ${shellPath(from)}`]
      : [`mv ${shellPath(from)} ${shellPath(to)}`];
    candidates.push({
      name,
      reasons: [
        `0 loads in ${days} days (logged ${u.logged}, scanned Read ${u.read})`,
        'not routed from CLAUDE.md, rules or another installed skill; not a handoff target of a used skill',
        dated ? `installed or named ${dated} (${age} days ago)` : `not dated in the register; folder ${age} days old`,
      ],
      commands: [...commands, `then in claude-home/nebi/upstreams.json give ${name} "parked": "~/.agents/skills-project-packs/${name}" and a one-line "use_when"`],
      symlink: Boolean(skill.linkTarget),
    });
  }
  return { candidates, skipped };
}

/** Every .md under a skill folder, joined (SKILL.md first). */
function skillText(dir) {
  const parts = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && entry.name !== 'node_modules') walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) { try { parts.push(fs.readFileSync(full, 'utf8')); } catch {} }
    }
  };
  walk(dir);
  return parts.join('\n');
}

async function parkMain() {
  const started = performance.now();
  const register = JSON.parse(fs.readFileSync(registerPath, 'utf8'));
  const days = Number(option('--days')) || 60;
  const home = os.homedir();
  const root = path.join(home, '.claude', 'skills');
  const installed = new Map();
  for (const entry of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
    const dir = path.join(root, entry.name);
    if (entry.name.startsWith('.') || !fs.existsSync(path.join(dir, 'SKILL.md'))) continue;
    const linkTarget = entry.isSymbolicLink() ? tilde(fs.realpathSync(dir)) : null;
    installed.set(entry.name, { dir, text: skillText(dir), linkTarget, born: fs.statSync(dir).birthtimeMs || fs.statSync(dir).mtimeMs });
  }
  const routes = [];
  const claudeHome = path.dirname(here);
  for (const file of [path.join(claudeHome, 'CLAUDE.md'), ...(() => {
    const rules = path.join(claudeHome, 'rules');
    try { return fs.readdirSync(rules).filter((f) => f.endsWith('.md')).map((f) => path.join(rules, f)); } catch { return []; }
  })()]) {
    try { routes.push({ label: tilde(file), text: fs.readFileSync(file, 'utf8') }); } catch {}
  }
  const { report } = await import('./skill-usage.mjs');
  const { used, scanned } = report(days);
  const usage = new Map(used.map(([name, r]) => [name, { logged: r.claude + r.codex, read: r.read }]));
  const { candidates, skipped } = parkCandidates({ register, installed, usage, routes, days });
  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify({ days, installed: installed.size, skipped, candidates }, null, 2)}\n`);
    return;
  }
  console.log(`Park candidates: ${candidates.length} of ${installed.size} skills in ~/.claude/skills, last ${days} days. Nothing is moved; run the commands to park.`);
  console.log(`  kept: ${skipped.used} used, ${skipped.nebi} nebi-*, ${skipped.routed} routed, ${skipped.handoff} handoff targets, ${skipped.recent} installed or named in the last ${PARK_RECENT_DAYS} days`);
  for (const row of candidates) {
    console.log(`\n  ${row.name}${row.symlink ? ' (symlink: removes only the link; the copy it points to stays)' : ''}`);
    for (const reason of row.reasons) console.log(`    - ${reason}`);
    for (const command of row.commands) console.log(`    $ ${command}`);
  }
  console.log(`\nScan: ${scanned.files} transcripts in ${(scanned.ms / 1000).toFixed(1)} s; total ${((performance.now() - started) / 1000).toFixed(1)} s`);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
  if (name[0] !== '#') return ENTITIES[name] ?? match;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : match;
});

/** The text a doc's hash is taken over (see the header for the rule). */
export function normalizeDoc(body, contentType = '') {
  let text = body;
  if (/html|xml/i.test(contentType)) {
    text = text.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ');
    text = decodeEntities(text);
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** Post URLs on an index: RSS item links as given, else page links below the registered URL's folder without query or fragment. */
export function extractPosts(entryUrl, body, contentType = '', finalUrl = entryUrl) {
  const posts = new Set();
  if (/xml/i.test(contentType)) {
    for (const [item] of body.matchAll(/<item\b[\s\S]*?<\/item>/gi)) {
      const link = /<link>\s*([^<]+?)\s*<\/link>/i.exec(item);
      if (link) posts.add(decodeEntities(link[1]));
    }
    return [...posts].sort();
  }
  const folder = new URL('.', entryUrl);
  const links = /markdown|plain/i.test(contentType) ? body.matchAll(/\]\(\s*([^)\s]+)/g) : body.matchAll(/href\s*=\s*["']([^"']+)["']/gi);
  for (const [, href] of links) {
    let url;
    try { url = new URL(decodeEntities(href), finalUrl); } catch { continue; }
    url.hash = '';
    url.search = '';
    const below = url.origin === folder.origin && url.pathname.startsWith(folder.pathname) && url.pathname !== folder.pathname;
    if (below && url.href !== entryUrl) posts.add(url.href);
  }
  return [...posts].sort();
}

const DOC_TIMEOUT_MS = 30000;

/** Fetch one docs entry: its hash and, for an index, its posts; or the reason it failed. */
export async function readDoc(entry, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(entry.url, { redirect: 'follow', signal: AbortSignal.timeout(DOC_TIMEOUT_MS) });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await res.text();
    const type = res.headers.get('content-type') ?? '';
    const sha256 = createHash('sha256').update(normalizeDoc(body, type)).digest('hex');
    if (entry.kind !== 'index') return { sha256 };
    const posts = extractPosts(entry.url, body, type, res.url || entry.url);
    return posts.length ? { sha256, posts } : { error: 'no post links found (page layout changed?)' };
  } catch (err) {
    return { error: err.name === 'TimeoutError' ? `timed out after ${DOC_TIMEOUT_MS / 1000}s` : err.cause?.code ?? firstLine(err) };
  }
}

export function docStatus(entry, current) {
  if (current.error) return `ERROR ${current.error}`;
  const since = entry.reviewed ?? 'never reviewed';
  if (entry.kind === 'index') {
    const known = new Set(entry.posts ?? []);
    const fresh = current.posts.filter((post) => !known.has(post));
    if (fresh.length) return `NEW POSTS since ${since}: ${fresh.join(' ')}`;
  }
  return current.sha256 === entry.sha256 ? 'unchanged' : `CHANGED since ${since} (${entry.url})`;
}

export async function checkDocs(docs, fetchImpl = fetch) {
  return Promise.all(docs.map(async (entry) => ({ id: entry.id, status: docStatus(entry, await readDoc(entry, fetchImpl)) })));
}

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Record the current state of one entry (or all) in the register object; entries that fail to fetch are left as they were. */
export async function markReviewed(register, which, { fetchImpl = fetch, today = localDate() } = {}) {
  const docs = register.docs ?? [];
  const targets = which === 'all' ? docs : docs.filter((entry) => entry.id === which);
  if (targets.length === 0) throw new Error(`no docs entry "${which}"; ids: ${docs.map((entry) => entry.id).join(', ')}, all`);
  return Promise.all(targets.map(async (entry) => {
    const current = await readDoc(entry, fetchImpl);
    if (current.error) return { id: entry.id, marked: false, status: `ERROR ${current.error} (not marked)` };
    entry.reviewed = today;
    entry.sha256 = current.sha256;
    if (entry.kind === 'index') entry.posts = current.posts;
    return { id: entry.id, marked: true, status: `marked reviewed ${today}` };
  }));
}

async function docsMain() {
  const register = JSON.parse(fs.readFileSync(registerPath, 'utf8'));
  const width = Math.max(0, ...(register.docs ?? []).map((entry) => entry.id.length));
  const print = (rows) => { for (const row of rows) console.log(`  ${row.id.padEnd(width)} ${row.status}`); };
  if (flag('--mark-reviewed')) {
    const which = option('--mark-reviewed');
    if (!which || which.startsWith('--')) throw new Error('--mark-reviewed needs a docs entry id or "all"');
    const results = await markReviewed(register, which);
    if (results.some((r) => r.marked)) fs.writeFileSync(registerPath, `${JSON.stringify(register, null, 2)}\n`);
    console.log(`Docs register: ${registerPath}`);
    print(results);
    if (results.some((r) => !r.marked)) process.exitCode = 1;
    return;
  }
  const results = await checkDocs(register.docs ?? []);
  console.log(`Docs register: ${registerPath}`);
  print(results);
  if (results.some((r) => /^(?:CHANGED|NEW POSTS)/.test(r.status))) {
    console.log('    read what changed, update the doctrine if it needs it, then in the nebi-skill repo: node claude-home/nebi/upstreams.mjs --docs --mark-reviewed <id|all>, and redeploy');
  }
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const fail = (err) => { console.error(`upstreams: ${err.message}`); process.exitCode = 1; };
  const unknown = unknownFlag(args);
  if (flag('--help') || flag('-h')) console.log(usage());
  else if (unknown) { console.error(`upstreams: unknown flag ${unknown}\n${usage()}`); process.exitCode = 1; }
  else if (flag('--mark-reviewed') && !flag('--docs')) fail(new Error('--mark-reviewed only works with --docs'));
  else if (flag('--docs')) docsMain().catch(fail);
  else if (flag('--library')) libraryMain().catch(fail);
  else if (flag('--find')) { try { findMain(); } catch (err) { fail(err); } }
  else if (flag('--park-candidates')) parkMain().catch(fail);
  else { try { main(); } catch (err) { fail(err); } }
}
