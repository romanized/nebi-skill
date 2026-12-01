#!/usr/bin/env node
// Pre-commit leak guard for this public repo. It refuses a commit whose staged
// additions contain (1) an exact value from Nebi's secrets hub or (2) a token
// that matches a high-confidence secret pattern. It never prints a value: a
// finding names the file, the line and what kind of secret it is.
//
//   node scripts/secret-guard.mjs         scan the staged diff (the pre-commit hook)
//   node scripts/secret-guard.mjs --all   scan every tracked file (one-off audit)
//
// NEBI_SECRETS_DIR overrides the hub folder (default ~/.agents/nebi/secrets).
// A line that must keep a pattern-shaped string carries `secret-guard: allow`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PATTERNS = [
  ['private key block', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ['OpenAI/Anthropic-style sk- key', /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{24,}/],
  ['Stripe live key', /\b[rs]k_live_[A-Za-z0-9]{16,}/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Shopify access token', /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['long bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{32,}=*/],
];

const ALLOW = 'secret-guard: allow';
const MIN_LENGTH = 8;

// A value worth guarding: long enough, one token, not a plain word (a local
// default like "postgres"), not a public URL or a path. A URL with a password
// keeps just the password.
const guardable = (value) => value.length >= MIN_LENGTH && !/\s/.test(value) && !/^[A-Za-z]{1,15}$/.test(value);
function candidates(raw) {
  const value = String(raw).trim().replace(/^(['"])(.*)\1$/, '$2');
  const login = value.match(/^[a-z][a-z0-9+.-]*:\/\/[^/:@\s]*:([^@\s/]+)@/i);
  if (login) return guardable(login[1]) ? [login[1]] : [];
  if (!guardable(value)) return [];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[~/.]/.test(value)) return [];
  return [value];
}

function jsonLeaves(node, key, out) {
  if (Array.isArray(node)) node.forEach((item) => jsonLeaves(item, key, out));
  else if (node && typeof node === 'object') Object.entries(node).forEach(([k, v]) => jsonLeaves(v, k, out));
  else if (typeof node === 'string' || typeof node === 'number') out.push([key, node]);
}

// Every guarded value in the hub as { value, label }; labels name the file and key only.
export function loadSecrets(dir = process.env.NEBI_SECRETS_DIR || path.join(os.homedir(), '.agents/nebi/secrets')) {
  const found = new Map();
  const add = (raw, label) => candidates(raw).forEach((value) => { if (!found.has(value)) found.set(value, label); });
  const walk = (folder, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(folder, entry.name);
      const label = path.relative(dir, file);
      if (entry.isDirectory()) { if (depth < 3 && entry.name !== 'node_modules') walk(file, depth + 1); continue; }
      let text;
      try { if (!entry.isFile() || fs.statSync(file).size > 256 * 1024) continue; text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      if (/\.json$/.test(entry.name)) {
        let data;
        try { data = JSON.parse(text); } catch { continue; }
        const leaves = [];
        jsonLeaves(data, '', leaves);
        // The vault index holds no passwords (those are in the Keychain); its usernames still stay private.
        for (const [key, value] of leaves) if (entry.name !== 'vault.json' || key === 'username') add(value, `${label} (${key})`);
      } else if (/(^|\.)env(\.|$)/.test(entry.name)) {
        for (const line of text.split(/\r?\n/)) {
          const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
          if (m) add(m[2], `${label} (${m[1]})`);
        }
      } else if (/\.(txt|token)$/.test(entry.name)) {
        add(text, label);
      }
    }
  };
  walk(dir, 0);
  return [...found].map(([value, label]) => ({ value, label }));
}

// Added lines as { file, line, text } from a zero-context unified diff.
export function addedLines(diff) {
  const out = [];
  let file = null;
  let line = 0;
  let afterOld = false; // a real file header is `--- ` then `+++ `; a bare `+++ x` row is an added line `++ x`
  for (const row of diff.split('\n')) {
    const headerRow = afterOld && row.startsWith('+++ ');
    afterOld = row.startsWith('--- ');
    if (headerRow) { file = row === '+++ /dev/null' ? null : row.slice(4).replace(/^b\//, ''); continue; }
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (file && row.startsWith('+')) out.push({ file, line: line++, text: row.slice(1) });
  }
  return out;
}

export function scan(lines, secrets) {
  const findings = [];
  for (const { file, line, text } of lines) {
    if (text.includes(ALLOW)) continue;
    for (const { value, label } of secrets) if (text.includes(value)) findings.push({ file, line, kind: `exact value from the secrets hub: ${label}` });
    for (const [kind, pattern] of PATTERNS) if (pattern.test(text)) findings.push({ file, line, kind });
  }
  return findings;
}

function git(args, cwd) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

function trackedLines(cwd) {
  return git(['ls-files', '-z'], cwd).split('\0').filter(Boolean).flatMap((file) => {
    let text;
    try { text = fs.readFileSync(path.join(cwd, file), 'utf8'); } catch { return []; }
    if (text.includes('\0')) return [];
    return text.split('\n').map((row, i) => ({ file, line: i + 1, text: row }));
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = process.cwd();
  const all = process.argv.includes('--all');
  const lines = all ? trackedLines(cwd) : addedLines(git(['diff', '--cached', '--no-color', '--no-ext-diff', '-U0', '--diff-filter=ACMR'], cwd));
  const findings = scan(lines, loadSecrets());
  if (findings.length) {
    console.error(`secret-guard: ${all ? 'found' : 'blocked this commit:'} ${findings.length} possible secret(s). Values are never printed.`);
    for (const f of findings) console.error(`  ${f.file}:${f.line}  ${f.kind}`);
    if (!all) console.error(`Remove the value (point to the hub file by name instead). A real false positive: add "${ALLOW}" to that line.`);
    process.exit(1);
  }
}
