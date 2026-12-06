#!/usr/bin/env node
// memory-lint.mjs — auto-memory files that state a model choice, a limit, an
// account rule, an access claim or a never/always rule and are older than N
// days (default 21), with path, age and the matching lines, so Nebi or a
// session can prune them. A three-week-old memory gets the same authority as
// live state (Mythos review 2026-12-06, R3); one in MeiMei-Roblox still says
// there is no team2/Mythos. Read-only: it never edits or deletes a memory.
// Scans <projects>/<project>/memory/*.md on every account (projects dirs
// deduplicated by realpath). Age is the memory's own frontmatter `modified`
// date, else the file's mtime; a later hand edit to the file does not make the
// older rules in it new. MEMORY.md indexes are skipped: fix their line when
// you prune the file it points to.
// Usage: node memory-lint.mjs [--days N] [--kind model,limit,account,access,rule] [--json]
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectsDirs } from './skill-usage.mjs';

const DAY = 86400000;
const MODEL = /\b(?:opus|sonnet|haiku|fable|mythos|claude-(?:opus|sonnet|haiku|fable|mythos)[\w.-]*)\b/i;
const DIRECTIVE = /\b(?:always|never|only|use|uses|run|runs|dispatch|default|pin(?:ned)?|instead|no|not|don't|must|should|effort|xhigh|binding|goes to|go to|switch|for every|on every)\b/i;

export const KINDS = {
  model: line => MODEL.test(line) && DIRECTIVE.test(line),
  limit: line => /\b(?:usage|rate|hard|5-hour|weekly|session) (?:limit|cap)|\b(?:cap|limit|max(?:imum)?|budget|quota)\b[^.;]{0,20}\d|\d[^.;]{0,12}\b(?:cap|limit|max)\b|\bat most \d|\bno more than \d/i.test(line),
  account: line => /\b(?:claude-(?:nebi|omer|team2?|max2?)|team2|team account|max2|account [ab]\b|launcher|CLAUDE_CONFIG_DIR)\b|(?:^|[\s`])\/login\b/i.test(line),
  access: line => /\bno (?:claude-)?(?:team2|mythos|fable|access)\b|\bno longer (?:exists|available|has)\b|\bany ?more\b|\b(?:doesn't|does not|has no) (?:have )?(?:access|mythos)\b|\bat (?:its|the) (?:usage )?limit\b/i.test(line),
  rule: line => /\b(?:never|always)\b/i.test(line),
};

const RANK = ['access', 'model', 'account', 'limit', 'rule'];

// Frontmatter bookkeeping is not a statement.
const BOOKKEEPING = /^\s*(?:---|name:|metadata:|node_type:|type:|originSessionId:|modified:|created:)/;

// Rules live in feedback and user memories. Project and reference memories are history and
// facts, where a model name or "never" is usually narrative; only access claims count there.
const HISTORY_KINDS = ['access'];

/** The memory's type from its frontmatter (feedback, user, project, reference), or null. */
export function memoryType(text) {
  return String(text).match(/^\s*type:\s*["']?(\w+)/m)?.[1] ?? null;
}

/** Kinds and matching lines for one memory file's text. */
export function statements(text, kinds = Object.keys(KINDS)) {
  const type = memoryType(text);
  if (type === 'project' || type === 'reference') kinds = kinds.filter(kind => HISTORY_KINDS.includes(kind));
  const found = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/^\s*description:\s*/, '').trim();
    if (!line || BOOKKEEPING.test(raw)) continue;
    const matched = kinds.filter(kind => KINDS[kind](line));
    if (matched.length) found.push({ kinds: matched, line });
  }
  return found;
}

/** The memory's own date: frontmatter `modified`, else the file's mtime. */
export function memoryDate(text, mtimeMs) {
  const stamp = String(text).match(/^\s*modified:\s*["']?([0-9T:.\-]+Z?)/m)?.[1];
  const parsed = stamp ? Date.parse(stamp) : NaN;
  return Number.isFinite(parsed) ? parsed : mtimeMs;
}

export function memoryFiles(roots) {
  const files = [];
  for (const root of roots) {
    let projects = [];
    try { projects = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()); } catch {}
    for (const project of projects) {
      const dir = path.join(root, project.name, 'memory');
      let names = [];
      try { names = readdirSync(dir); } catch { continue; }
      for (const name of names) if (name.endsWith('.md') && name !== 'MEMORY.md') files.push(path.join(dir, name));
    }
  }
  return files;
}

/** Every memory file with a matching statement, oldest first, plus scan counts. */
export function lint({ roots = projectsDirs(homedir()), days = 21, kinds = Object.keys(KINDS), now = Date.now() } = {}) {
  const files = memoryFiles(roots);
  const hits = [];
  for (const file of files) {
    let text, stat;
    try { text = readFileSync(file, 'utf8'); stat = statSync(file); } catch { continue; }
    const found = statements(text, kinds);
    if (!found.length) continue;
    const date = memoryDate(text, stat.mtimeMs);
    hits.push({ file, ageDays: Math.floor((now - date) / DAY), date: new Date(date).toISOString().slice(0, 10), touched: new Date(stat.mtimeMs).toISOString().slice(0, 10), kinds: [...new Set(found.flatMap(f => f.kinds))], lines: found });
  }
  hits.sort((a, b) => b.ageDays - a.ageDays || a.file.localeCompare(b.file));
  return { scanned: files.length, matching: hits.length, days, stale: hits.filter(hit => hit.ageDays > days) };
}

export function render(result, home = homedir()) {
  // Scan roots are realpaths, so match the home's realpath as well (macOS temp dirs sit under /private).
  const homes = [home];
  try { homes.push(realpathSync(home)); } catch {}
  const tilde = file => { const base = homes.find(h => file.startsWith(h + path.sep)); return base ? `~${file.slice(base.length)}` : file; };
  // Model, account, access and limit statements conflict with live bindings first; plain never/always rules follow.
  const rulesOnly = result.stale.filter(hit => hit.kinds.every(kind => kind === 'rule'));
  const policy = result.stale.filter(hit => !rulesOnly.includes(hit));
  const out = [`Memory lint: ${result.scanned} memory files; ${result.matching} state a model, limit, account, access or never/always rule; ${result.stale.length} of those are older than ${result.days} days (${policy.length} on models, accounts, access or limits, ${rulesOnly.length} with never/always rules only). Read-only: prune by hand, and fix the MEMORY.md line that points to a pruned file.`];
  const show = hit => {
    const touched = hit.touched > hit.date ? `, file last touched ${hit.touched}` : '';
    out.push('', `${tilde(hit.file)}  (${hit.ageDays} days, written ${hit.date}${touched}; ${hit.kinds.join(', ')})`);
    // Access claims go stale fastest, so they lead; plain never/always lines come last.
    const rank = ({ kinds }) => Math.min(...kinds.map(kind => RANK.indexOf(kind)));
    const lines = [...hit.lines].sort((x, y) => rank(x) - rank(y));
    for (const { kinds, line } of lines.slice(0, 3)) out.push(`  [${kinds.join(',')}] ${line.slice(0, 180)}`);
    if (hit.lines.length > 3) out.push(`  ... ${hit.lines.length - 3} more matching lines`);
  };
  if (policy.length) out.push('', `== Models, accounts, access, limits (${policy.length}, oldest first) ==`);
  policy.forEach(show);
  if (rulesOnly.length) out.push('', `== Never/always rules only (${rulesOnly.length}, oldest first) ==`);
  rulesOnly.forEach(show);
  return out.join('\n');
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const days = Number(value('--days') ?? 21);
  const kinds = value('--kind') ? value('--kind').split(',') : Object.keys(KINDS);
  if (!(days >= 0) || kinds.some(kind => !(kind in KINDS))) {
    console.error(`Usage: node memory-lint.mjs [--days N] [--kind ${Object.keys(KINDS).join(',')}] [--json]`);
    process.exit(2);
  }
  const result = lint({ days, kinds });
  console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : render(result));
}
