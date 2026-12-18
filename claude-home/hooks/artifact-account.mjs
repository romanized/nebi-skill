#!/usr/bin/env node
// artifact-account.mjs: after a claude.ai artifact is published, tells the lead which Claude
// account owns it, so the link goes to Nebi with "open it signed in to <account>".
// Why: Nebi runs four Claude accounts. A new artifact is private to the account that published
// it, so his browser showed "Sign in to view this page" and he could not tell which login it
// wanted (10 Dec 2026). On 18 Dec he said the links still do not work for him across accounts, so
// the note now asks for a local file first. Wired by deploy.mjs into PostToolUse for the claude-artifacts publish
// tools. Reads only the account's email and organization from the active config folder.
// Fail-safe: any error or a missing login prints nothing and exits 0.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntry } from './runtime.mjs';

export const PUBLISH_TOOLS = /^mcp__claude-artifacts__(publish_files|publish_version|edit_version|create_from_type)$/;

/** The active account's login, from $CLAUDE_CONFIG_DIR/.claude.json or ~/.claude.json. */
export function activeAccount(env = process.env, home = os.homedir()) {
  const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
  const login = JSON.parse(readFileSync(file, 'utf8')).oauthAccount ?? {};
  if (!login.emailAddress) return null;
  const profile = env.CLAUDE_CONFIG_DIR ? path.basename(env.CLAUDE_CONFIG_DIR).replace(/^\./, '') : 'claude';
  return { email: login.emailAddress, org: login.organizationName ?? '', profile };
}

/** The note for a publish call, or null when the call is not a publish or failed. */
export function note(payload, account) {
  if (!account || !PUBLISH_TOOLS.test(payload?.tool_name ?? '')) return null;
  const result = JSON.stringify(payload.tool_response ?? '');
  if (!/claude\.ai\/artifact\//.test(result)) return null;
  return `Artifact account: this page belongs to the claude.ai login ${account.email}` +
    `${account.org ? ` (${account.org})` : ''}, profile ${account.profile}. A new artifact is private to that login, ` +
    'so when you give Nebi the link, say on the same line which login to open it with. ' +
    'He reads pages as local files (18 Dec 2026): save this page under ~/Documents/Claude-pages/ too and give that path first; ' +
    'the link is the extra for sharing. If he is following from another device, send the page file with SendUserFile.';
}

if (isEntry(import.meta.url)) {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const text = note(payload, activeAccount());
    if (text) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }));
    }
  } catch { /* fail-safe: say nothing */ }
  process.exit(0);
}
