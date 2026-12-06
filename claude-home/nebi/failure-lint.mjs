#!/usr/bin/env node
// failure-lint.mjs — class tags and a recurrence lint for ~/.claude/nebi/failure-log.md.
// The log was write-only: the model lock's cause was written down on 2026-11-12
// and the same class recurred about 13 times (Mythos review 2026-12-06, R1).
// Each entry line ends with one class tag, e.g. `[tag:model-mismatch]`. Lines
// without one are classified by keyword, so the lint works on old lines too;
// an explicit tag always wins, which is how a person corrects the classifier.
// Usage:
//   node failure-lint.mjs [--days N] [--file PATH]   classes with 3+ entries in N days (default 30)
//   node failure-lint.mjs --list [--days N]          every entry in the window with its class
//   node failure-lint.mjs --backfill [--file PATH]   append the inferred tag to untagged entries, in place
// Session start in the nebi-skill repo prints recurrenceLine() as one line.
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LOG = path.join(homedir(), '.claude', 'nebi', 'failure-log.md');
export const RECUR = 3;

export const TAGS = {
  'model-mismatch': 'the model (or effort) that ran is not the one named, passed or locked',
  'unproven-claim': 'done, live or a fact told to Nebi before a check observed it',
  collision: 'two sessions, agents or commands hit the same state, or two rules could not both hold',
  'handed-to-nebi': 'Nebi was asked to do, decide or re-answer something an agent could have handled, or given wrong steps',
  'stale-source': 'a memory, handoff, cache or old file was trusted over live state',
  'over-build': 'scope, rounds, spend or a limit nobody asked for',
  other: 'none of the above',
};

// First match wins, most specific class first: a stale memory behind a wrong claim is stale-source.
const RULES = [
  ['model-mismatch', /\bran (?:as |on |entirely as )?['"]?(?:claude-)?(?:fable|opus|sonnet|mythos|haiku)\b|\bsends? .* as claude-|pinned effort .* after (?:the )?owner set|model[- ]lock|\bsent to claude-|meta(?:\.json)? model|model=\w|CLAUDE_CODE_SUBAGENT_MODEL|\bon Fable\b.*\binstead of Mythos|switchModelsOnFlag/i],
  ['collision', /\bcollid|\bcollision|\bswept\b|commit sweep|another session's|other session's|\bvs\.? (?:§|nebi-|Nebi's|core)|§\d+ vs\b|Stop hook (?:soft[- ]check )?asked for a (?:§3 )?status line|says never .* as asked|during [\w'-]+ [\w-]+ lock|shared (?:checkout|index|tree|scratchpad|worktree|workflow scratchpad)|\btwo writers\b|second copy|resumed (?:a )?(?:duplicate|copy|copies)|resumed copies|\bONE worktree|same worktree|\btook the lock|lock read HELD|\block (?:check|race)|\bgit stash\b|overwrote|killed the user|closed .*tabs of another|\b\d+ agents at once|freed .* to two lanes|while Nebi was testing/i],
  ['stale-source', /\bstale\b|old memory|memory (?:said|says)\b|last month'?s|old cached|\bcaches? the route|from a (?:stale )?checkpoint|instead of checking the live|before checking where|said .* were written; neither/i],
  ['handed-to-nebi', /(?<!\. )\b(?:re-?asked|asked|ask) (?:Nebi|the owner|the user|owner)\b|\bhanded Nebi\b|offered Nebi|told (?:Nebi|the owner|the user|owner) to\b|gave (?:the owner|Nebi|the user) .*steps|gave \S+ as the launch line|to press Start|Fix needs Nebi|asked Nebi the same/i],
  ['over-build', /over-?buil|\bimposed\b|self-imposed|on my own (?:initiative|'?[\w ]*judgment)|extra checker|polish(?:ing)? (?:rounds|ad)|\bpolishing\b|rows no gate asked|Mythos-heavy|\bdeclin(?:ed|ing)\b|cheap substitute|SUPER long|light .* work .* while|HARD CAP .* overrun/i],
  ['unproven-claim', /§6|\bclaimed\b|done-claim|without (?:any )?(?:fresh )?(?:proof|checking|verif|reading|confirm|re-?reading)|before (?:any )?(?:fresh )?(?:proof|verif|checking|reading|confirm)|\bunverified\b|\bguess(?:ed)?\b|reported .*\b(?:live|finding|as)\b|\btold (?:Nebi|the owner|the user|owner)\b|\bstated\b|\basserted\b|counted .* as proof|called (?:it )?Done|local proof|\breported\b.*\bfrom\b|without gating|before the fresh checker/i],
];

const ENTRY = /^(?:[-*]\s+|#+\s+)?(\d{4}-\d{2}-\d{2})/;
const TAG = /\[tag:([a-z-]+)\]\s*$/;

export function classify(text) {
  for (const [tag, pattern] of RULES) if (pattern.test(text)) return tag;
  return 'other';
}

/** Top-level dated entries (indented follow-ups are part of the entry above). */
export function entries(text) {
  const out = [];
  for (const [index, line] of String(text).split('\n').entries()) {
    const date = line.match(ENTRY);
    if (!date) continue;
    const explicit = line.match(TAG)?.[1];
    const tag = explicit && explicit in TAGS ? explicit : null;
    out.push({ line: index + 1, date: date[1], text: line, tag: tag ?? classify(line), explicit: Boolean(tag) });
  }
  return out;
}

/** Entries from the last `days` days (by date, inclusive of today). */
export function recent(list, days, now = new Date()) {
  const cutoff = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  return list.filter(entry => entry.date >= cutoff);
}

/** Classes at or above the recurrence bar, most frequent first; `other` is never a class to guard. */
export function recurring(list, min = RECUR) {
  const counts = new Map();
  for (const entry of list) if (entry.tag !== 'other') counts.set(entry.tag, (counts.get(entry.tag) ?? 0) + 1);
  return [...counts].filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The one session-start line, or null when no class recurs. */
export function recurrenceLine(text, { days = 30, now = new Date(), command = `node ${path.join(homedir(), '.claude', 'nebi', 'failure-lint.mjs')}` } = {}) {
  const classes = recurring(recent(entries(text), days, now));
  if (!classes.length) return null;
  return `Failure log, last ${days} days: ${classes.map(([tag, n]) => `${tag} ${n}`).join(', ')} (${RECUR}+ each). A class that keeps coming back needs a guard, not another sentence; ${command} --list shows the entries.`;
}

/** Append the inferred tag to every untagged entry. Every other byte stays as it was. */
export function backfill(text) {
  let added = 0;
  const lines = String(text).split('\n').map(line => {
    if (!ENTRY.test(line) || TAG.test(line)) return line;
    added += 1;
    return `${line.replace(/\s+$/, '')} [tag:${classify(line)}]`;
  });
  return { text: lines.join('\n'), added };
}

function report(text, days, list) {
  const window = recent(entries(text), days);
  const counts = new Map(Object.keys(TAGS).map(tag => [tag, 0]));
  for (const entry of window) counts.set(entry.tag, counts.get(entry.tag) + 1);
  const lines = [`Failure log, last ${days} days: ${window.length} entries (${window.filter(e => e.explicit).length} tagged by hand or backfill, the rest by keyword).`];
  for (const [tag, n] of counts) lines.push(`  ${String(n).padStart(3)}  ${tag.padEnd(15)} ${n >= RECUR && tag !== 'other' ? 'RECURS ' : '       '}${TAGS[tag]}`);
  if (list) for (const entry of window) lines.push(`${entry.tag.padEnd(15)} ${entry.explicit ? ' ' : '~'} ${entry.line}: ${entry.text.replace(TAG, '').trim().slice(0, 160)}`);
  if (list) lines.push('(~ = classified by keyword; add [tag:<class>] at the end of a line to correct it.)');
  return lines.join('\n');
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const file = value('--file') ?? DEFAULT_LOG;
  const days = Number(value('--days') ?? 30);
  if (!(days > 0)) {
    console.error('--days needs a positive number.');
    process.exit(2);
  }
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    console.error(`failure-lint: cannot read ${file}: ${error.message}`);
    process.exit(1);
  }
  if (args.includes('--backfill')) {
    const result = backfill(text);
    if (result.added) {
      // Write beside the log, then rename over it: a reader never sees half a file.
      const temp = `${file}.backfill-${process.pid}`;
      fs.writeFileSync(temp, result.text, { mode: fs.statSync(file).mode });
      // A line appended live since the read would be lost by the rename: stop instead.
      if (fs.readFileSync(file, 'utf8') !== text) {
        fs.rmSync(temp, { force: true });
        console.error('failure-lint: the log changed while tagging; nothing written, run it again.');
        process.exit(1);
      }
      fs.renameSync(temp, file);
    }
    console.log(`Tagged ${result.added} untagged entries in ${file}; tagged lines were left as they were.`);
  } else {
    console.log(report(text, days, args.includes('--list')));
  }
}
