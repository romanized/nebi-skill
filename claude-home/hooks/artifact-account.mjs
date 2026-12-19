#!/usr/bin/env node
// artifact-account.mjs: after a claude.ai artifact is published, keeps a copy of the page on this Mac and opens
// that, then tells the lead which Claude account owns the link.
// Why: Nebi runs seven Claude accounts and an artifact opens only for the one that published it, so his browser
// showed "Sign in to view this page" (10, 18 and 19 Dec 2026). The copy is the same files, served by
// nebi/pages.mjs, and needs no login. Claude Code's own auto-open is off (CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0 in
// deploy.mjs), because it opened the locked link. When Anthropic lets accounts share, drop both.
// An artifact made from a type (slides, a document) has no page of its own to copy: its link opens instead.
// Wired by deploy.mjs into PostToolUse for the claude-artifacts publish tools. Reads only the account's email and
// organization from the active config folder. Fail-safe: any error or a missing login prints nothing and exits 0.
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_RUN, HEADLESS, isEntry } from './runtime.mjs';
import { ROOT, openLink, openPage } from '../nebi/pages.mjs';

export const PUBLISH_TOOLS = /^mcp__claude-artifacts__(publish_files|publish_version|edit_version|create_from_type)$/;

/** The active account's login, from $CLAUDE_CONFIG_DIR/.claude.json or ~/.claude.json. */
export function activeAccount(env = process.env, home = os.homedir()) {
  const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
  const login = JSON.parse(readFileSync(file, 'utf8')).oauthAccount ?? {};
  if (!login.emailAddress) return null;
  const profile = env.CLAUDE_CONFIG_DIR ? path.basename(env.CLAUDE_CONFIG_DIR).replace(/^\./, '') : 'claude';
  return { email: login.emailAddress, org: login.organizationName ?? '', profile };
}

const LINKS = process.env.NEBI_ARTIFACT_LINKS || path.join(os.homedir(), '.agents', 'nebi', 'pages', 'artifacts');
const SLUG = /^[0-9a-f-]{36}$/;

/** What the publish answered: the artifact's slug, its link and the link's id. Null when the call failed. */
export function published(payload) {
  if (!PUBLISH_TOOLS.test(payload?.tool_name ?? '')) return null;
  // The answer is JSON text inside a content block, so its quotes arrive escaped.
  const answer = JSON.stringify(payload.tool_response ?? '').replace(/\\+"/g, '"');
  const link = answer.match(/https:\/\/claude\.ai\/(?:code\/)?artifact\/([\w-]+)/);
  const slug = answer.match(/"slug":"([0-9a-f-]{36})"/)?.[1] ?? payload.tool_input?.slug;
  return link && SLUG.test(slug ?? '') ? { slug, url: link[0], id: link[1], isNew: !payload.tool_input?.slug } : null;
}

/** Brings the local copy up to date with a publish call. Returns its index.html, or null when there is nothing to show. */
export function saveCopy({ tool_name: tool, tool_input: input }, slug, root = ROOT) {
  const dir = path.join(root, 'artifacts', slug);
  const at = (name) => {
    const file = path.join(dir, name);
    if (!file.startsWith(dir + path.sep)) throw new Error(`outside the copy: ${name}`);
    return file;
  };
  const index = at('index.html');
  if (tool.endsWith('publish_files')) {
    if (input.mode === 'replace') fs.rmSync(dir, { recursive: true, force: true });
    for (const name of input.remove ?? []) fs.rmSync(at(name), { force: true });
    for (const { as, path: from } of input.files) {
      fs.mkdirSync(path.dirname(at(as)), { recursive: true });
      fs.copyFileSync(from, at(as), fs.constants.COPYFILE_FICLONE);
    }
  } else if (tool.endsWith('publish_version')) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(index, input.content);
  } else if (tool.endsWith('edit_version')) {
    const file = at(input.path ?? 'index.html');
    // Published before copies existed, or edited elsewhere since: no copy is better than a wrong one.
    if (!fs.existsSync(file)) return null;
    let text = fs.readFileSync(file, 'utf8');
    for (const { old_text: before, new_text: after } of input.edits) {
      if (text.split(before).length !== 2) { fs.rmSync(dir, { recursive: true, force: true }); return null; }
      text = text.replace(before, () => after);
    }
    fs.writeFileSync(file, text);
  }
  return fs.existsSync(index) ? index : null;
}

/** The local copy behind an artifact link's id, or null. */
export function copyOf(id, { links = LINKS, root = ROOT } = {}) {
  try {
    const index = path.join(root, 'artifacts', readFileSync(path.join(links, path.basename(id)), 'utf8'), 'index.html');
    return fs.existsSync(index) ? index : null;
  } catch { return null; }
}

/** The note for a publish call. `copy` is the local page, or null when there is none. */
export function note(account, copy) {
  const owner = `${account.email}${account.org ? ` (${account.org})` : ''}, profile ${account.profile}`;
  return copy
    ? `Artifact copy: the same page is saved at ${copy} and opens by itself in Nebi's Chrome, without a login. Give him that path; the claude.ai link opens only for the login ${owner}, so add it only when he wants to share, with that login on the same line. If he is following from another device, send the page file with SendUserFile.`
    : `Artifact account: this page belongs to the claude.ai login ${owner}. It is private to that login and has no local copy, so when you give Nebi the link, say on the same line which login to open it with.`;
}

if (isEntry(import.meta.url)) {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const page = published(payload);
    const account = page && activeAccount();
    if (account) {
      const copy = saveCopy(payload, page.slug);
      if (copy) {
        fs.mkdirSync(LINKS, { recursive: true });
        fs.writeFileSync(path.join(LINKS, page.id), page.slug);
      }
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note(account, copy) } }));
      // The first publish opens the page; later ones update it in place, and the Stop hook brings it back in front.
      if (page.isNew && !HEADLESS && !EVAL_RUN && process.platform === 'darwin') {
        if (copy) await openPage(copy, { cwd: payload.cwd });
        else openLink(page.url, payload.cwd);
      }
    }
  } catch { /* fail-safe: say nothing */ }
  process.exit(0);
}
