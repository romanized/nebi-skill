#!/usr/bin/env node
// disk-check: warns before the Mac's disk fills up and lists the agent leftovers that filled it.
//
// Usage: node ~/.claude/nebi/disk-check.mjs [--scan] [--json] [--days N] [--low-gb N]
//        node ~/.claude/nebi/disk-check.mjs --install | --uninstall | --status
//
// Every run reads free space (instant). A run scans for leftovers when --scan is given, when the last
// scan is 7 days old, or when space is low; the scan writes ~/.agents/nebi/disk/report.md. Below the
// low mark (50 GB) a macOS banner goes out, at most once a day. It never deletes anything: Nebi reads
// the report, or asks a session to clean, and approves what goes.
//
// Leftovers, each untouched for --days (14): Claude scratch folders in /private/tmp/claude-<uid>/s,
// git worktrees that worktrees.mjs plans to remove (its own safety rules), and `.proof` folders in
// repos. The big rebuildable caches are listed by size whatever their age.
//
// Gotcha (2026-12-16): sizes come from `du`, which counts APFS clones in full. Agent worktrees and
// Chrome's code_sign_clone copies share their blocks, so 460 GB of Chrome copies freed 2 GB. Sizes
// here are "up to"; the free-space figure is the true one.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LABEL = 'com.nebi.disk-check';
const DAY_MS = 86_400_000;
const SCAN_EVERY_MS = 7 * DAY_MS;
const WARN_EVERY_MS = DAY_MS;
const CACHES = ['.cache/uv', '.npm', 'Library/Caches', 'Library/WebKit/org.webkit.Playwright'];

export const diskDir = home => join(home, '.agents', 'nebi', 'disk');

// ---------- pure parts ----------

/** What this run does: scan for leftovers, and whether a low-space banner goes out. */
export function plan({ freeGb, lowGb, now, state, forceScan }) {
  const low = freeGb < lowGb;
  const scan = forceScan || low || !(now - (state.scannedAt ?? 0) < SCAN_EVERY_MS);
  const warn = low && !(now - (state.warnedAt ?? 0) < WARN_EVERY_MS);
  return { low, scan, warn };
}

const gb = kb => kb / 1_048_576;
const fmt = kb => (gb(kb) >= 1 ? `${gb(kb).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);

/** The report Nebi reads: free space, then each leftover group, largest first. */
export function report({ freeGb, lowGb, days, groups, at }) {
  const lines = [
    `# Disk check, ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')}`,
    '',
    `Free: ${freeGb.toFixed(0)} GB${freeGb < lowGb ? ` (below the ${lowGb} GB mark)` : ''}.`,
    `Sizes are "up to": du counts shared APFS clones in full. Nothing here was deleted.`,
  ];
  const total = groups.reduce((sum, g) => sum + g.items.reduce((s, i) => s + i.kb, 0), 0);
  lines.push(`Listed below: up to ${fmt(total)}.`, '');
  for (const group of groups) {
    const items = [...group.items].sort((a, b) => b.kb - a.kb);
    const sum = items.reduce((s, i) => s + i.kb, 0);
    lines.push(`## ${group.title} (${items.length}, up to ${fmt(sum)})`, group.note.replace('{days}', String(days)));
    for (const item of items.slice(0, 25)) lines.push(`- ${fmt(item.kb)}  ${item.path}`);
    if (items.length > 25) lines.push(`- … and ${items.length - 25} more`);
    if (items.length === 0) lines.push('- none');
    lines.push('');
  }
  lines.push('To clean: ask a Claude session "clean the disk leftovers in ~/.agents/nebi/disk/report.md" and approve what goes.');
  return { text: `${lines.join('\n')}\n`, totalKb: total };
}

// ---------- the machine ----------

function realSys() {
  const home = process.env.HOME;
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
  return {
    home,
    now: () => Date.now(),
    uid: () => process.getuid(),
    // The stable Homebrew link, not the versioned Cellar path that a brew upgrade removes.
    node: existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath,
    path: process.env.PATH ?? '/usr/bin:/bin',
    freeGb: () => {
      const s = statfsSync(existsSync('/System/Volumes/Data') ? '/System/Volumes/Data' : home);
      return (s.bavail * s.bsize) / 1e9;
    },
    // Kilobytes in a folder, or 0 when it cannot be read.
    sizeKb: dir => {
      try { return Number(run('du', ['-xsk', dir]).split('\t')[0]) || 0; } catch { return 0; }
    },
    // True when anything in the folder changed after `since` (ms).
    touchedSince: (dir, since) => {
      try { return run('find', [dir, '-newermt', `@${Math.floor(since / 1000)}`, '-print', '-quit']).trim() !== ''; } catch { return true; }
    },
    list: dir => {
      try { return readdirSync(dir).map(name => join(dir, name)); } catch { return []; }
    },
    find: (root, args) => {
      try { return run('find', [root, ...args]).split('\n').filter(Boolean); } catch { return []; }
    },
    worktreePlan: () => {
      try {
        const script = join(dirname(fileURLToPath(import.meta.url)), 'worktrees.mjs');
        return JSON.parse(run(process.execPath, [script, 'list', '--json']));
      } catch { return null; }
    },
    readJson: file => {
      try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    },
    write: (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); },
    notify: (title, message) => {
      try {
        run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message]);
      } catch { /* a banner is best effort */ }
    },
    exec: (cmd, args) => run(cmd, args),
  };
}

/** The leftover groups: old scratch folders, removable worktrees, old .proof folders, big caches. */
export function scan(sys, days) {
  const since = sys.now() - days * DAY_MS;
  const old = dir => !sys.touchedSince(dir, since);
  const sized = paths => paths.map(path => ({ path, kb: sys.sizeKb(path) }));

  const scratch = sys.list(`/private/tmp/claude-${sys.uid()}/s`).filter(old);
  const plan = sys.worktreePlan();
  const entries = Array.isArray(plan) ? plan : Array.isArray(plan?.worktrees) ? plan.worktrees : [];
  const worktrees = entries.filter(w => w?.action === 'remove' && typeof w.path === 'string').map(w => w.path);
  const proofs = sys.find(join(sys.home, 'Documents', 'GitHub'), ['-maxdepth', '4', '-type', 'd', '-name', '.proof', '-not', '-path', '*/node_modules/*']).filter(old);
  const caches = CACHES.map(rel => join(sys.home, rel)).filter(p => existsSync(p));

  return [
    { title: 'Claude scratch folders', note: 'Untouched for {days} days; their sessions are gone or idle.', items: sized(scratch) },
    { title: 'Git worktrees safe to remove', note: plan === null ? 'worktrees.mjs could not run; none listed.' : 'Per worktrees.mjs: clean and merged or pushed. `node ~/.claude/nebi/worktrees.mjs tidy --apply` removes them, branches kept.', items: sized(worktrees) },
    { title: '.proof screenshot folders', note: 'Agent verification screenshots untouched for {days} days. Keep any scripts inside; delete the images.', items: sized(proofs) },
    { title: 'Rebuildable caches', note: 'Any age. Safe to clear when no session is installing or running browser tests.', items: sized(caches) },
  ];
}

export function run(sys, opts) {
  const dir = diskDir(sys.home);
  const stateFile = join(dir, 'state.json');
  const state = sys.readJson(stateFile) ?? {};
  const now = sys.now();
  const freeGb = sys.freeGb();
  const decided = plan({ freeGb, lowGb: opts.lowGb, now, state, forceScan: opts.scan });
  const next = { ...state, checkedAt: now, freeGb: Math.round(freeGb) };
  let summary = `free ${freeGb.toFixed(0)} GB`;

  if (decided.scan) {
    const made = report({ freeGb, lowGb: opts.lowGb, days: opts.days, groups: scan(sys, opts.days), at: now });
    sys.write(join(dir, 'report.md'), made.text);
    next.scannedAt = now;
    next.leftoverGb = Math.round(gb(made.totalKb));
    summary += `, leftovers up to ${next.leftoverGb} GB (report.md)`;
  }
  if (decided.warn) {
    const tail = next.leftoverGb ? ` Old agent leftovers: up to ${next.leftoverGb} GB.` : '';
    sys.notify('Disk almost full', `${freeGb.toFixed(0)} GB free.${tail} Ask Claude to clean the disk leftovers.`);
    next.warnedAt = now;
  }
  sys.write(stateFile, `${JSON.stringify(next, null, 2)}\n`);
  return { ...decided, summary };
}

// ---------- launchd ----------

const templatePath = () => join(dirname(fileURLToPath(import.meta.url)), 'launchd', `${LABEL}.plist`);
const agentPath = home => join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
const xml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderPlist(template, { node, script, home, path }) {
  const values = { NODE: node, SCRIPT: script, HOME: home, PATH: path, LOG: join(diskDir(home), 'launchd.log') };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`unknown placeholder {{${key}}} in the plist template`);
    return xml(values[key]);
  });
}

function install(sys) {
  const file = agentPath(sys.home);
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(diskDir(sys.home), { recursive: true });
  const script = fileURLToPath(import.meta.url);
  writeFileSync(file, renderPlist(readFileSync(templatePath(), 'utf8'), { node: sys.node, script, home: sys.home, path: sys.path }));
  const domain = `gui/${sys.uid()}`;
  try { sys.exec('launchctl', ['bootout', `${domain}/${LABEL}`]); } catch { /* not loaded yet */ }
  sys.exec('launchctl', ['bootstrap', domain, file]);
  return file;
}

function uninstall(sys) {
  const file = agentPath(sys.home);
  try { sys.exec('launchctl', ['bootout', `gui/${sys.uid()}/${LABEL}`]); } catch { /* not loaded */ }
  rmSync(file, { force: true });
  return file;
}

// ---------- command line ----------

function parse(argv) {
  const opts = { scan: false, json: false, days: 14, lowGb: 50, install: false, uninstall: false, status: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--scan') opts.scan = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--days') opts.days = Number(argv[++i]);
    else if (arg === '--low-gb') opts.lowGb = Number(argv[++i]);
    else if (arg === '--install') opts.install = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--status') opts.status = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!(opts.days > 0) || !(opts.lowGb > 0)) throw new Error('--days and --low-gb take a positive number');
  return opts;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parse(process.argv.slice(2));
  const sys = realSys();
  if (opts.install) console.log(`LaunchAgent ${LABEL} installed and loaded: ${install(sys)}`);
  else if (opts.uninstall) console.log(`LaunchAgent ${LABEL} removed: ${uninstall(sys)}`);
  else if (opts.status) console.log(JSON.stringify(sys.readJson(join(diskDir(sys.home), 'state.json')) ?? {}, null, 2));
  else {
    const result = run(sys, opts);
    console.log(opts.json ? JSON.stringify(result) : `${new Date().toISOString()} ${result.summary}${result.warn ? ', banner sent' : ''}`);
  }
}
