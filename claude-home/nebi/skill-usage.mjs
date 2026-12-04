#!/usr/bin/env node
// skill-usage.mjs — which skills load in real work, for Claude Code and Codex.
// The steer-channel PreToolUse hook calls recordSkillUse() on every tool call;
// it appends one line to ~/.agents/nebi/skill-usage.jsonl when a skill loads.
// Claude loads a skill through the Skill tool. Codex has no such tool: it reads
// the SKILL.md with a shell command, so only plain reads (cat, sed -n, head, nl,
// less, bat, flags allowed) of an installed SKILL.md count: one under a .agents, .claude or
// .codex skills or plugins folder, or the parked library (~/.agents/skills-project-packs).
// Searches that merely mention one, and reads of a repo master being edited (claude-home/skills/...),
// are not loads. A Read tool call of such a SKILL.md is a load too (how an agent loads a parked
// skill, and how Claude agents sometimes load an installed one), but the hook never sees Read:
// gating it would start Node on about a fifth of all tool calls. The report finds those offline
// instead, by scanning the transcripts (scanReads below).
// Run directly for the report: `node skill-usage.mjs [--days N]`. It counts each skill once
// per session, the unit the 2026-09-24 baseline ledger uses; entries logged before
// the session field existed count once each.
// Set NEBI_SKILL_USAGE=off for probes. Fail-safe: never blocks a tool.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installedHome = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARNESS = path.basename(installedHome) === '.codex' ? 'codex' : 'claude';
export const USAGE_LOG = path.join(homedir(), '.agents', 'nebi', 'skill-usage.jsonl');

const SHELL_TOOLS = new Set(['Bash', 'shell', 'exec_command', 'local_shell']);
const READ_SKILL = /(?:^|[\s;&|(])(?:sed\s+-n\s+\S+|(?:cat|head|nl|less|bat)(?:\s+-\S+(?:\s+\d+)?)*)\s+['"]?([^'"\s;|&]*\/([^/\s'"]+)\/SKILL\.md)/;
const INSTALLED_ROOT = /(?:^|\/)\.(?:agents|claude|codex)\/(?:skills|plugins|skills-project-packs)\//;
const SKILL_FILE = /\/([^/]+)\/SKILL\.md$/;

/** The skill a tool call loads, or null. */
export function skillFrom(input) {
  const tool = input?.tool_name;
  const args = input?.tool_input ?? {};
  if (tool === 'Skill' && typeof args.skill === 'string' && args.skill.trim()) return args.skill.trim();
  if (SHELL_TOOLS.has(tool)) {
    const command = Array.isArray(args.command) ? args.command.join(' ') : args.command ?? args.cmd;
    const match = typeof command === 'string' ? command.match(READ_SKILL) : null;
    if (match && INSTALLED_ROOT.test(match[1])) return match[2];
  }
  return null;
}

/** The skill a Read of this file loads (an installed or parked SKILL.md), or null. */
export function skillFromReadPath(filePath) {
  if (typeof filePath !== 'string') return null;
  const file = filePath.replaceAll('\\', '/');
  return INSTALLED_ROOT.test(file) ? file.match(SKILL_FILE)?.[1] ?? null : null;
}

/** Every config folder's projects dir (~/.claude, ~/.claude-*, accounts.json configDirs), deduped by realpath. */
export function projectsDirs(home = homedir()) {
  const dirs = [path.join(home, '.claude')];
  try {
    for (const name of readdirSync(home)) if (/^\.claude-[\w.-]+$/.test(name)) dirs.push(path.join(home, name));
  } catch {}
  try {
    const registry = JSON.parse(readFileSync(path.join(home, '.agents', 'nebi', 'accounts.json'), 'utf8'));
    for (const entry of Object.values(registry.accounts ?? {})) {
      if (typeof entry?.configDir === 'string') dirs.push(entry.configDir.replace(/^~(?=\/|$)/, home));
    }
  } catch {}
  const real = new Set();
  for (const dir of dirs) {
    try { real.add(realpathSync(path.join(dir, 'projects'))); } catch {}
  }
  return [...real];
}

function* transcripts(dir, since) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* transcripts(full, since);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try { if (statSync(full).mtimeMs >= since) yield full; } catch {}
    }
  }
}

const NEEDLE = Buffer.from('SKILL.md');

/**
 * Read tool loads of installed or parked SKILL.md files in Claude transcripts since `since` (ms).
 * Deduped by tool-use id, so a resumed or forked session that copies history counts once.
 * Only files touched in the window are read, and only lines mentioning SKILL.md are parsed.
 * Returns Map(skill -> { sessions: Set, last: iso }) plus file and byte counts.
 */
export function scanReads(since, dirs = projectsDirs()) {
  const seen = new Set();
  const loads = new Map();
  let files = 0;
  let bytes = 0;
  for (const dir of dirs) {
    for (const file of transcripts(dir, since)) {
      let buf;
      try { buf = readFileSync(file); } catch { continue; }
      files++;
      bytes += buf.length;
      let at = buf.indexOf(NEEDLE);
      let doneTo = -1;
      while (at >= 0) {
        const start = buf.lastIndexOf(10, at) + 1;
        let end = buf.indexOf(10, at);
        if (end < 0) end = buf.length;
        if (start > doneTo) {
          doneTo = end;
          collectReads(buf.toString('utf8', start, end), since, seen, loads, file);
        }
        at = buf.indexOf(NEEDLE, end);
      }
    }
  }
  return { loads, files, bytes };
}

function collectReads(line, since, seen, loads, file) {
  if (!line.includes('"Read"')) return;
  let e;
  try { e = JSON.parse(line); } catch { return; }
  const ts = e?.timestamp;
  if (typeof ts !== 'string' || Date.parse(ts) < since) return;
  const content = e.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== 'tool_use' || block.name !== 'Read') continue;
    const skill = skillFromReadPath(block.input?.file_path);
    if (!skill || seen.has(block.id)) continue;
    seen.add(block.id);
    const row = loads.get(skill) ?? { sessions: new Set(), last: ts };
    row.sessions.add(e.sessionId ?? path.basename(file, '.jsonl'));
    if (ts > row.last) row.last = ts;
    loads.set(skill, row);
  }
}

export function recordSkillUse(input) {
  if (process.env.NEBI_SKILL_USAGE === 'off') return;
  const skill = skillFrom(input);
  if (!skill) return;
  mkdirSync(path.dirname(USAGE_LOG), { recursive: true });
  const entry = { ts: new Date().toISOString(), harness: HARNESS, skill, session: input.session_id ?? null, cwd: input.cwd ?? null };
  appendFileSync(USAGE_LOG, `${JSON.stringify(entry)}\n`);
}

/** Installed skill names from the two personal skill roots. */
function installedSkills() {
  const names = new Set();
  for (const root of [path.join(homedir(), '.claude', 'skills'), path.join(homedir(), '.agents', 'skills')]) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if ((entry.isDirectory() || entry.isSymbolicLink()) && existsSync(path.join(root, entry.name, 'SKILL.md'))) names.add(entry.name);
    }
  }
  return names;
}

/**
 * Sessions per skill in the last `days`: logged loads (Skill, shell reads) plus Read loads found by
 * the transcript scan. `read` is the sessions only the scan found, so a session that also logged the
 * skill counts once. Pass `scan: false` to skip the scan, or `dirs` to scan other projects folders.
 */
export function report(days = 30, now = Date.now(), { scan = true, dirs } = {}) {
  const since = now - days * 86400000;
  const counts = new Map();
  const rowFor = (name, ts) => counts.get(name) ?? counts.set(name, { claude: new Set(), codex: new Set(), read: new Set(), last: ts }).get(name);
  if (existsSync(USAGE_LOG)) {
    for (const line of readFileSync(USAGE_LOG, 'utf8').split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e?.skill || Date.parse(e.ts) < since) continue;
      const row = rowFor(e.skill.includes(':') ? e.skill.split(':').pop() : e.skill, e.ts);
      row[e.harness === 'codex' ? 'codex' : 'claude'].add(e.session ?? `${e.ts}#${line.length}`);
      if (e.ts > row.last) row.last = e.ts;
    }
  }
  let scanned = null;
  if (scan) {
    const started = performance.now();
    const found = scanReads(since, dirs ?? projectsDirs());
    for (const [name, hit] of found.loads) {
      const row = rowFor(name, hit.last);
      for (const session of hit.sessions) if (!row.claude.has(session)) row.read.add(session);
      if (hit.last > row.last) row.last = hit.last;
    }
    scanned = { files: found.files, bytes: found.bytes, ms: Math.round(performance.now() - started) };
  }
  const used = [...counts]
    .map(([name, r]) => [name, { claude: r.claude.size, codex: r.codex.size, read: r.read.size, last: r.last }])
    .filter(([, r]) => r.claude + r.codex + r.read > 0)
    .sort((a, b) => (b[1].claude + b[1].codex + b[1].read) - (a[1].claude + a[1].codex + a[1].read));
  const never = [...installedSkills()].filter((name) => !used.some(([n]) => n === name)).sort();
  return { days, used, never, scanned };
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const started = performance.now();
  const i = process.argv.indexOf('--days');
  const days = i > 0 ? Number(process.argv[i + 1]) || 30 : 30;
  const { used, never, scanned } = report(days);
  console.log(`Sessions that loaded each skill, last ${days} days (${USAGE_LOG} + transcript scan for Read loads)`);
  if (!used.length) console.log('  none recorded yet');
  for (const [name, r] of used) {
    console.log(`  ${String(r.claude + r.codex + r.read).padStart(4)}  ${name}  (claude ${r.claude}, codex ${r.codex}, read ${r.read} from scan, last ${r.last.slice(0, 10)})`);
  }
  console.log(`\nInstalled but never loaded in this window (${never.length}):`);
  console.log(never.length ? `  ${never.join(', ')}` : '  none');
  const mb = (scanned.bytes / 1048576).toFixed(0);
  console.log(`\nScan: ${scanned.files} transcripts (${mb} MB) in ${(scanned.ms / 1000).toFixed(1)} s; total ${((performance.now() - started) / 1000).toFixed(1)} s`);
}
