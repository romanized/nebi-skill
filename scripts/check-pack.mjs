#!/usr/bin/env node
// Offline structural checks for this pack's deliberately simple frontmatter.
// This is not a general YAML parser or a measurement of model behavior.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTriggers } from '../claude-home/nebi/run-trigger-evals.mjs';

// Codex is parked (claude-home/CLAUDE.md §1), so codex-home/AGENTS.md may lag
// claude-home/CLAUDE.md. Set this to false when Codex is back to enforce the
// date and section parity between the two cores again.
export const CODEX_PARKED = true;

export const CLAUDE_BINDINGS = 'claude-home/skills/nebi-orchestration/references/models-and-effort.md';
const MODEL_NAME = /\b(?:GPT-\d|Opus|Sonnet|Haiku|Fable|Mythos|gpt-\d)/i;

export function checkPack(root = fileURLToPath(new URL('../', import.meta.url)), { codexParked = CODEX_PARKED } = {}) {
  const errors = [];
  const metrics = [];
  const require = (condition, message) => { if (!condition) errors.push(message); };
  const skillsDir = path.join(root, 'claude-home/skills');
  const dirs = fs.readdirSync(skillsDir).sort();
  for (const dir of dirs) {
    const base = path.join(skillsDir, dir);
    const raw = fs.readFileSync(path.join(base, 'SKILL.md'), 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    require(fm, `${dir}: missing frontmatter`);
    if (!fm) continue;
    // Fail explicitly on unsupported syntax rather than silently miscounting it.
    const entries = fm[1].split(/\r?\n/).filter((line) => line.trim()).map((line) => line.match(/^(name|description): (.+)$/));
    require(entries.every(Boolean) && entries.length === 2, `${dir}: use plain name and description frontmatter; extend this checker before changing schema`);
    const fields = Object.fromEntries(entries.filter(Boolean).map((m) => [m[1], m[2].startsWith('"') ? JSON.parse(m[2]) : m[2]]));
    require(fields.name === dir && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(dir) && dir.length <= 64, `${dir}: invalid or mismatched name`);
    require(fields.description?.length > 0 && fields.description.length <= 1024, `${dir}: description must be 1–1024 characters`);
    const descriptionEntry = entries.find((m) => m?.[1] === 'description');
    require(descriptionEntry?.[2].startsWith('"'), `${dir}: description needs YAML quoting (use a JSON string)`);
    const body = raw.slice(fm[0].length);
    require(body.trim() && body.split('\n').length < 500, `${dir}: empty or oversized body`);
    require(!MODEL_NAME.test(body), `${dir}: model binding in shared skill`);
    for (const match of body.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^(?:https?:|#)/.test(target)) continue;
      require(fs.existsSync(path.resolve(base, target.split('#')[0])), `${dir}: missing reference ${target}`);
    }
    const corpus = JSON.parse(fs.readFileSync(path.join(base, 'evals/evals.json'), 'utf8'));
    require(corpus.skill_name === dir && Array.isArray(corpus.evals) && corpus.evals.length > 0, `${dir}: invalid behavioral corpus`);
    const ids = new Set();
    for (const c of corpus.evals ?? []) {
      require(Number.isInteger(c.id) && !ids.has(c.id), `${dir}: invalid or duplicate case ID ${c.id}`);
      ids.add(c.id);
      require(c.name && c.prompt && c.expected_output && c.expectations?.length && c.expectations.every((v) => typeof v === 'string' && v.trim()), `${dir}: incomplete case ${c.id}`);
      for (const file of c.files ?? []) require(fs.existsSync(path.resolve(base, file)), `${dir}: missing eval fixture ${file}`);
    }
    const triggers = parseTriggers(fs.readFileSync(path.join(base, 'evals/triggers.md'), 'utf8'));
    require(triggers.mustFire.length > 0 && triggers.mustNotFire.length > 0, `${dir}: missing trigger polarity`);
    const prompts = [...triggers.mustFire, ...triggers.mustNotFire];
    require(new Set(prompts).size === prompts.length, `${dir}: duplicate/conflicting trigger prompt`);
    metrics.push({ skill: dir, listingChars: dir.length + (fields.description?.length ?? 0), bodyLines: body.split('\n').length, triggers: prompts.length, behaviorCases: corpus.evals.length });
  }
  if (!codexParked) {
    const cores = ['claude-home/CLAUDE.md', 'codex-home/AGENTS.md'].map((file) => fs.readFileSync(path.join(root, file), 'utf8'));
    // The Claude bindings table and its date live in nebi-orchestration's models-and-effort reference.
    const bindings = fs.readFileSync(path.join(root, CLAUDE_BINDINGS), 'utf8');
    const dates = [cores[0] + bindings, cores[1]].map((raw) => raw.match(/as of\s+\*\*(\d{4}-\d{2}-\d{2})\*\*/)?.[1]);
    require(dates.every(Boolean) && new Set(dates).size === 1, 'Harness binding review dates differ or are missing');
    const headings = cores.map((raw) => [...raw.matchAll(/^## (\d+[a-z]?)[.\s]/gm)].map((m) => m[1]).join(','));
    require(new Set(headings).size === 1, 'Harness core section IDs differ');
  }
  // Model names live only in the harness cores and CLAUDE_BINDINGS (CLAUDE.md §1): the other always-on or shared surfaces
  // (agents, path rules, output styles) stay role-based, like the skills above.
  for (const dir of ['agents', 'rules', 'output-styles']) {
    const base = path.join(root, 'claude-home', dir);
    for (const file of fs.existsSync(base) ? fs.readdirSync(base).filter((f) => f.endsWith('.md')).sort() : []) {
      require(!MODEL_NAME.test(fs.readFileSync(path.join(base, file), 'utf8')), `${dir}/${file}: model binding in shared surface`);
    }
  }
  // Patch and merge leftovers (a SKILL.md.orig once shipped) would deploy next to the live file.
  const leftovers = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return leftovers(full);
    return /\.(?:orig|rej)$/.test(entry.name) ? [path.relative(root, full).split(path.sep).join('/')] : [];
  });
  for (const dir of ['claude-home', 'codex-home', 'mods']) {
    if (fs.existsSync(path.join(root, dir))) for (const file of leftovers(path.join(root, dir))) errors.push(`${file}: patch leftover; delete it`);
  }
  const template = fs.readFileSync(path.join(root, 'claude-home/nebi/current-work.template.md'), 'utf8');
  require(template.split('\n').slice(0, 4).every((line, i) => line.startsWith(['Project:', 'Goal:', 'Last state:', 'Next step:'][i])), 'Current-work template canonical fields differ');
  return { errors, metrics, listingChars: metrics.reduce((sum, s) => sum + s.listingChars, 0) };
}

// realpath: Node builds import.meta.url from the real path, so a symlinked entry would otherwise skip the run.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkPack(process.argv[2]);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.errors.length ? 1 : 0;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
