#!/usr/bin/env node
// workflow-lint.mjs — Claude Code PreToolUse hook on the Workflow tool.
// Wired by deploy.mjs with matcher Workflow. Reads the script (the `script`
// input, or the file a `scriptPath` names; a saved workflow run by `name` is
// skipped) and, when agent() calls set no agentType or no effort in their
// options, adds one advisory line. It never blocks: a workflow agent without an
// agentType starts at 75–78k tokens of context against 46.7k for nebi-builder
// and 6–7k for nebi-scout and nebi-checker, and one without effort records none
// (44% of sub-agent tokens on 2026-12-06). Calls whose options cannot be read
// (a variable, a spread) are not counted. Fail-safe: any error → exit 0, no output.
// Set NEBI_WORKFLOW_LINT=off to silence it. model-receipt.mjs reuses agentCalls().
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVAL_RUN, PLUGIN_SIDECALL } from './runtime.mjs';

// Larger scripts are not hand-written workflows; reading them is not worth the hook's time.
const MAX_SCRIPT_CHARS = 512 * 1024;

/**
 * Blank string, template and comment text (keeping offsets and newlines) so a
 * prompt that says "agent(" or "effort" is never read as code. Template
 * `${…}` expressions stay code. Also returns each plain string literal's text.
 */
export function maskScript(src) {
  const out = src.split('');
  const literals = [];
  const blank = (from, to) => { for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  const open = []; // brace depth at each `${` still open
  let depth = 0;
  // Scan template text from j to the closing backtick or the next `${`.
  const template = (j, wholeLiteral) => {
    const start = j;
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '`') {
        if (wholeLiteral) literals.push(src.slice(start, j));
        blank(start, j);
        return j + 1;
      }
      if (src[j] === '$' && src[j + 1] === '{') { blank(start, j); open.push(depth); return j + 2; }
      j += 1;
    }
    blank(start, src.length);
    return src.length;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      const stop = end < 0 ? src.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      literals.push(src.slice(i + 1, j));
      blank(i + 1, j);
      i = j + 1;
    } else if (c === '`') {
      i = template(i + 1, true);
    } else if (c === '}' && open.length && depth === open.at(-1)) {
      open.pop();
      i = template(i + 1, false);
    } else {
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      i += 1;
    }
  }
  return { code: out.join(''), literals };
}

const PAIRS = { '(': ')', '[': ']', '{': '}' };

/** Split masked text at top-level commas, returning [start, end) offsets of each part. */
function topLevelParts(code, from, to) {
  const parts = [];
  const stack = [];
  let start = from;
  for (let k = from; k < to; k += 1) {
    const c = code[k];
    if (PAIRS[c]) stack.push(PAIRS[c]);
    else if (c === stack.at(-1)) stack.pop();
    else if (c === ',' && stack.length === 0) { parts.push([start, k]); start = k + 1; }
  }
  parts.push([start, to]);
  return parts.filter(([a, b]) => code.slice(a, b).trim() !== '');
}

/** Offset of the bracket closing the one at `at`, or -1. */
function closing(code, at) {
  const stack = [];
  for (let k = at; k < code.length; k += 1) {
    const c = code[k];
    if (PAIRS[c]) stack.push(PAIRS[c]);
    else if (c === stack.at(-1)) { stack.pop(); if (stack.length === 0) return k; }
  }
  return -1;
}

const KEY = /^\s*(?:(['"])([\w$]+)\1|([\w$]+))\s*(:|$)/;
const STRING_VALUE = /^\s*(['"`])([^'"`\\$]*)\1\s*$/;
const TEMPLATE_VALUE = /^\s*`([^`\\]*)`\s*$/;
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Source of a regex matching every label a label value can produce ('plan', `read:${id}`), or null. */
function labelPattern(value) {
  const plain = value.match(STRING_VALUE);
  if (plain) return `^${escapeRegex(plain[2])}$`;
  const template = value.match(TEMPLATE_VALUE);
  return template ? `^${template[1].split(/\$\{[^}]*\}/).map(escapeRegex).join('.*')}$` : null;
}

/**
 * Every agent(prompt, options) call in a workflow script, with what its options
 * say: `readable` is false when they are not an inline object (a variable or a
 * call); `spread` when the object spreads another; `keys` holds its own keys,
 * `model` and `agentType` the names it gives as plain strings (null when absent or computed)
 * and `label` a regex source for the labels it can carry (null when unknown).
 */
export function agentCalls(src) {
  const { code } = maskScript(src);
  const calls = [];
  for (const match of code.matchAll(/(?<![\w$.])agent\s*\(/g)) {
    if (/\bfunction\s*$/.test(code.slice(Math.max(0, match.index - 12), match.index))) continue;
    const openAt = match.index + match[0].length - 1;
    const closeAt = closing(code, openAt);
    if (closeAt < 0) continue;
    const [, options] = topLevelParts(code, openAt + 1, closeAt);
    const call = { readable: true, spread: false, keys: new Set(), model: null, agentType: null, label: null };
    calls.push(call);
    if (!options) continue;
    const text = code.slice(options[0], options[1]).trim();
    if (!text.startsWith('{') || !text.endsWith('}')) { call.readable = false; continue; }
    const objOpen = code.indexOf('{', options[0]);
    const objClose = closing(code, objOpen);
    for (const [a, b] of topLevelParts(code, objOpen + 1, objClose)) {
      if (code.slice(a, b).trim().startsWith('...')) { call.spread = true; continue; }
      const prop = src.slice(a, b); // the source keeps quoted key names the mask blanked
      const key = prop.match(KEY);
      if (!key) continue;
      const name = key[2] ?? key[3];
      call.keys.add(name);
      if (key[4] !== ':') continue;
      const value = prop.slice(key[0].length);
      if (name === 'model') call.model = value.match(STRING_VALUE)?.[2] ?? null;
      if (name === 'agentType') call.agentType = value.match(STRING_VALUE)?.[2] ?? null;
      if (name === 'label') call.label = labelPattern(value);
    }
  }
  return calls;
}

/** The script a Workflow call runs: inline `script`, else the file `scriptPath` names. */
export function workflowScript(input) {
  if (typeof input?.script === 'string') return input.script;
  if (typeof input?.scriptPath === 'string' && input.scriptPath) {
    const text = readFileSync(input.scriptPath, 'utf8');
    return text.length <= MAX_SCRIPT_CHARS ? text : null;
  }
  return null; // a saved workflow (`name`) was linted when it was written
}

// Agent definitions that set effort in their own frontmatter (claude-home/agents/*.md):
// a call to one of them without effort does not inherit the session level (g2-13).
const OWN_EFFORT = new Set(['nebi-scout', 'nebi-checker']);

/** The advisory line for one script, or null when every readable call names both. */
export function lintLine(src) {
  const calls = agentCalls(src).filter((call) => call.readable && !call.spread);
  const noType = calls.filter((call) => !call.keys.has('agentType')).length;
  const noEffort = calls.filter((call) => !call.keys.has('effort') && !OWN_EFFORT.has(call.agentType)).length;
  if (!noType && !noEffort) return null;
  const missing = [
    noType ? `${noType} set no agentType` : '',
    noEffort ? `${noEffort} set no effort` : '',
  ].filter(Boolean).join(' and ');
  return `Workflow lint: of ${calls.length} agent() call${calls.length === 1 ? '' : 's'}, ${missing}. ` +
    'Without agentType a workflow agent starts at about 75k tokens of context (nebi-builder 47k, nebi-scout and nebi-checker 6-7k); ' +
    'without effort it takes the session level, or its own model\'s default when that model differs. Advisory only: add agentType and effort to each call\'s options when you next edit the script.';
}

function main() {
  if (EVAL_RUN || PLUGIN_SIDECALL || process.env.NEBI_WORKFLOW_LINT === 'off') return;
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (input?.tool_name !== 'Workflow' || input.agent_id) return;
  const src = workflowScript(input.tool_input);
  if (!src || src.length > MAX_SCRIPT_CHARS) return;
  const line = lintLine(src);
  if (!line) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: line } }) + '\n');
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try { main(); } catch { /* fail-safe: never block a workflow */ }
  process.exit(0);
}
