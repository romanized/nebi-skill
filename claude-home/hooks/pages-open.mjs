#!/usr/bin/env node
// pages-open.mjs: Stop hook. When a reply names a local page or an artifact, that page opens by itself in
// Nebi's Chrome, the way a first artifact publish does. Wired by deploy.mjs into hooks.Stop.
// Why: pages are saved locally since 18 Dec 2026 (an artifact opens only for the account that published it),
// and "open this yourself" was the part Nebi kept tripping over (19 Dec 2026).
// A page opens again only after it changed, at most three per reply, and never from a headless or eval run.
// Fail-safe: any error prints nothing and exits 0.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_RUN, HEADLESS, PLUGIN_SIDECALL, isEntry } from './runtime.mjs';
import { ROOT, isNews, openPage } from '../nebi/pages.mjs';
import { copyOf } from './artifact-account.mjs';

const MAX_PAGES = 3;

/** The page files a reply names, in its order: a path in backticks may hold spaces, a bare one ends at the first. */
export function pagesIn(text, { root = ROOT, home = os.homedir(), copy = copyOf } = {}) {
  const folders = [root, root.replace(home, '~')].map((dir) => dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const found = text.matchAll(new RegExp(`\`((?:${folders})/[^\`\\n]+?\\.html)\`|((?:${folders})/[^\\s\`"'<>()]+?\\.html)|claude\\.ai/(?:code/)?artifact/([\\w-]+)`, 'g'));
  const files = [...found].map(([, quoted, bare, artifact]) => (artifact ? copy(artifact) : (quoted ?? bare).replace(/^~/, home)));
  return [...new Set(files.filter(Boolean).map((file) => path.normalize(file)))].slice(0, MAX_PAGES);
}

if (isEntry(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const isQuiet = HEADLESS || EVAL_RUN || PLUGIN_SIDECALL || process.env.NEBI_VERIFY === '1' || process.platform !== 'darwin';
    const pages = isQuiet ? [] : pagesIn(String(input.last_assistant_message ?? '')).filter(isNews);
    // Last one first, so the page the reply names first ends up in front.
    for (const file of pages.reverse()) await openPage(file, { cwd: input.cwd });
  } catch { /* fail-safe: say nothing */ }
  process.exit(0);
}
