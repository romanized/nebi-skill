#!/usr/bin/env node
// feedback-capture.mjs — UserPromptSubmit hook for Claude Code and Codex.
// Wired by deploy.mjs. Saves the user's own complaints about agent behavior,
// ideas they drop and repos they name for integration into
// ~/.agents/nebi/feedback/inbox.jsonl, which nebi-maintenance triages. The Stop
// hook adds agent concessions ("You're right", "My fault"), which follow real
// complaints, and consent inferences ("taking this as your yes"). The failure log depended on the agent remembering to write it;
// this capture does not. It is silent: nothing is added to the model's context
// and a prompt is never blocked. Patterns come from the user's own transcripts
// and stay tight so normal instructions do not turn the inbox into a message log.
// Set NEBI_FEEDBACK_CAPTURE=off for probes and test runs. Headless runs (claude -p) are
// skipped: their prompts are agent briefs, not Nebi's words (g8-1).
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVAL_RUN, HARNESS, HARNESS_HOME, HEADLESS, PLUGIN_SIDECALL } from './runtime.mjs';

export const INBOX = path.join(path.dirname(HARNESS_HOME), '.agents', 'nebi', 'feedback', 'inbox.jsonl');

// Longer messages are usually pasted briefs, logs or documents: only their
// opening and closing words are read as the user's own reaction.
const MAX_CHARS = 1500;
const EDGE_CHARS = 600;

const COMPLAINT = [
  /\bi (?:already |just )?(?:told|asked) you\b/i,
  /\bi'?ve (?:asked|told) you\b/i,
  /\b(?:like|as) i (?:said|asked)\b/i,
  /\bwhy (?:did|didn'?t|don'?t|won'?t) you\b/i,
  /\bwhy are you (?:still|using|doing|asking|adding|ignoring|making)\b/i,
  /\byou (?:didn'?t|did not|ignored|forgot|skipped|missed|ruined|messed|broke|still haven'?t|(?:clearly )?haven'?t listened)\b/i,
  /\byou (?:keep|never) (?:ignoring|forgetting|skipping|missing|asking|adding|breaking|doing that|listen|read|use|follow)\b/i,
  /\b(?:that'?s |this is )?not what i (?:asked|wanted|meant|said)\b/i,
  /\b(?:it was better before|before (?:it )?was better|nothing is different|literally no difference|have you even)\b/i,
  /\bwhat have you (?:really )?(?:done|changed|updated|improved)\b/i,
  /\bstill (?:broken|wrong|the same|not (?:fixed|working|done))\b/i,
  /\bstop (?:doing that|asking me|adding|making|being)\b/i,
  /\b(?:do it yourself|you can (?:easily )?do (?:this|it) yourself|why am i (?:supposed|the one))\b/i,
  /\b(?:you'?re so unclear|you are so unclear|i don'?t get it|too much text|pissing me off|making me mad)\b/i,
  /\b(?:is|looks|sounds|reads|feels)(?: like)? (?:ai[- ])?slop\b/i,
  /\b(?:took?|taking) (?:some )?inspiration\b/i,
  /\b(?:waarom (?:heb|doe|deed|ben) je|ik (?:zei|had (?:al )?gezegd)|nog steeds niet|niet wat ik (?:vroeg|bedoelde)|je (?:hebt|doet) (?:het )?weer)\b/i,
];
const IDEA = [
  /^(?:idea|idee|note to self|for later)\s*[:\-]/i,
  /\b(?:it would be (?:nice|great|cool)|would be (?:nice|great) if|i wish (?:you|it|we)|in the future (?:we|you)|remember (?:this|that) for (?:later|next time))\b/i,
  /\b(?:zou (?:mooi|leuk|handig) zijn|in de toekomst)\b/i,
];
// A public repo or catalog link next to integrate wording: the user naming something to install.
const NAMED_LINKS = /\b(?:https?:\/\/)?(?:github\.com\/[\w.-]+\/[\w.-]+(?:\/[\w./#-]*)?|skills\.sh\/[\w./-]+)/gi;
const NAMED_VERB = /\b(?:install|integrate|add|use|set up|setup|implement|try)\b/i;
// A bare owner/repo ("integrate kajisho5/ffmpeg-skill") counts only with install/integrate
// shortly before it, and never when it looks like a file path.
const BARE_REPO = /(?:^|[\s(`'"])([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*[A-Za-z0-9])(?=[\s).,`'"!?:;]|$)/g;
const STRONG_VERB = /\b(?:install|integrate)\b/i;
const FILE_LIKE = /\.(?:[cm]?[jt]sx?|json|md|py|liquid|css|scss|html|ya?ml|toml|lua|luau|txt|mp4|mov|webm|png|jpe?g|webp|gif|svg|mp3|wav|pdf)$/i;
// Agent replies that concede a mistake almost always follow a real complaint.
const CONCESSION = /^(?:you'?re (?:right|correct)|fair(?:\s*[—–.,:!-])|my (?:fault|mistake|bad)|that'?s on me|i was wrong|good catch)/i;
// A reply that reads the user's words as a yes: "I'm taking this as your yes and starting the
// Lizenzero sign-up" (2026-12-06, after an objection). Mythos review: 4 of 4 real hits, 0 of 3 false.
export const CONSENT = /\b(?:taking|take|treating|treat|reading|read|counting|count)\s+(?:this|that|it|your\s+\w+(?:\s+\w+)?)\s+as\s+(?:a\s+|your\s+|the\s+)?(?:yes|go|go-ahead|go ahead|approval|confirmation|consent|green light|sign-off|okay|ok)\b/i;
const QUOTED = /"[^"\n]+"|“[^”\n]+”|„[^“”\n]+[“”]|«[^»\n]+»/;
// The words before the match must be the reply's own voice at a clause start. That drops a
// negation ("I'm not taking this as a yes") and a report about others ("replies treating your
// objection as a yes", a real false hit).
const OWN_LEAD = /(?:^[\s>*_#\d.)-]*|[,;:(—–]\s*[*_]*|\s-\s+|\b(?:i|i'm|im|i am|i'll|i will|i'd|we|we're|we'll|so|and|then|now|ok|okay|going to|gonna)\s+)(?:(?:just|also|still|simply|therefore|\w+ly)\s+)?$/i;

// Blocks the harness injects into a prompt (background task results, reminders) are not
// the user's words. An unclosed block (cut off by truncation) runs to the end of the text.
// Text the harness injects into a prompt, not Nebi's words: another session's message counted as his
// complaint 16 times by 2026-12-01.
const HARNESS_BLOCK = /<(task-notification|system-reminder|cross-session-message|in-app-browser-context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

/** Drop harness blocks, quoted lines and code so a notification, pasted log or diff cannot trigger capture. */
function ownWords(text) {
  return text
    .replace(HARNESS_BLOCK, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, ' ')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
    .trim();
}

const links = (text) => [...new Set(text.match(NAMED_LINKS) ?? [])];
const bareRepos = (text) => [...text.matchAll(BARE_REPO)]
  .filter((m) => STRONG_VERB.test(text.slice(Math.max(0, m.index - 80), m.index)))
  .map((m) => m[1])
  .filter((name) => /[A-Za-z]/.test(name.split('/')[0]) && !FILE_LIKE.test(name) && !name.includes('github.com'));
/** Repo links and bare owner/repo names the user named, from the full text (before any truncation). */
const named = (text) => [...new Set([...links(text), ...bareRepos(text)])].slice(0, 10);

export function classify(prompt) {
  if (typeof prompt !== 'string') return null;
  let text = ownWords(prompt);
  // Slash commands and sharpened prompt artifacts are instructions, not reactions.
  if (!text || text.startsWith('/') || /^## Goal\b/.test(text) || /\n## Constraints\b/.test(text)) return null;
  if (text.length > MAX_CHARS) text = `${text.slice(0, EDGE_CHARS)}\n${text.slice(-EDGE_CHARS)}`;
  if (COMPLAINT.some((re) => re.test(text))) return 'complaint';
  if ((links(text).length && NAMED_VERB.test(text)) || bareRepos(text).length) return 'named';
  if (IDEA.some((re) => re.test(text))) return 'idea';
  return null;
}

/** Mask common secret and contact shapes; public repo links are kept separately and left intact. */
export function redact(text) {
  const kept = links(text);
  let masked = text;
  kept.forEach((link, i) => { masked = masked.split(link).join(`\u0000${i}\u0000`); });
  masked = masked
    // A password Nebi pastes: after a label, a long token mixing letters, digits and symbols, and a
    // Google app password (four groups of four letters) when the text talks about a password.
    .replace(/\b(password|passwd|pwd|wachtwoord|passcode)(\s*(?:is|:|=)\s*)\S+/gi, '$1$2[secret]')
    .replace(/(?<!\S)(?=\S*[A-Za-z])(?=\S*\d)(?=\S*[!@#$%^&*()?])\S{16,}/g, '[secret]')
    .replace(/\b[a-z]{4}(?: [a-z]{4}){3}\b/g, (group, at, all) => (/pass|wachtwoord/i.test(all) ? '[secret]' : group))
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9_-]{10,}/g, '[secret]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[secret]')
    .replace(/\b[A-Za-z0-9+_-]{32,}\b/g, '[secret]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,4}\b/g, '[phone]')
    .replace(/\b0[1-9](?:[\s-]?\d){8}\b/g, '[phone]');
  kept.forEach((link, i) => { masked = masked.split(`\u0000${i}\u0000`).join(link); });
  return masked.slice(0, 500);
}

function lastRecord() {
  if (!existsSync(INBOX)) return null;
  const lines = readFileSync(INBOX, 'utf8').trimEnd().split('\n');
  try { return JSON.parse(lines[lines.length - 1]); } catch { return null; }
}

function append(input, kind, text, repos = []) {
  const last = lastRecord();
  // Only an immediate repeat in the same session is a duplicate.
  if (last && last.kind === kind && last.text === text && last.session === (input.session_id ?? null)) return;
  mkdirSync(path.dirname(INBOX), { recursive: true });
  const record = {
    ts: new Date().toISOString(), harness: HARNESS, session: input.session_id ?? null,
    cwd: input.cwd ?? null, kind, text,
  };
  if (repos.length) record.links = repos;
  // Owner-only on creation: the inbox holds the user's own words.
  appendFileSync(INBOX, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** Called by the Stop hook: record a reply that concedes a mistake (first line only). */
export function recordConcession(input) {
  if (process.env.NEBI_FEEDBACK_CAPTURE === 'off' || PLUGIN_SIDECALL || EVAL_RUN || HEADLESS) return;
  const raw = input.last_assistant_message ?? input.lastAssistantMessage ?? '';
  const message = typeof raw === 'string' ? raw.trim() : '';
  if (!CONCESSION.test(message)) return;
  append(input, 'concession', redact(message.split('\n')[0]).slice(0, 200));
}

/**
 * The sentence in which a reply reads the user's words as a yes, or null. A question asks
 * instead of inferring, a quoted or code mention only names the phrase, and a sentence that
 * quotes the user's own words already shows the yes.
 */
export function inferredConsent(text) {
  if (typeof text !== 'string' || !CONSENT.test(text)) return null;
  const prose = text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n');
  for (const sentence of prose.split(/(?<=[.!?])\s+|\n+/)) {
    const match = sentence.match(CONSENT);
    // A quote in the sentence is either the phrase being named or the user's own yes.
    if (!match || QUOTED.test(sentence) || /\?[\s*_]*$/.test(sentence)) continue;
    if (OWN_LEAD.test(sentence.slice(0, match.index).replace(/’/g, "'"))) return sentence.trim();
  }
  return null;
}

/** Called by the Stop hook with the sentence inferredConsent found, so consent becomes a weekly rate. */
export function recordConsent(input, sentence) {
  if (process.env.NEBI_FEEDBACK_CAPTURE === 'off' || PLUGIN_SIDECALL || EVAL_RUN) return;
  if (typeof sentence !== 'string' || !sentence) return;
  append(input, 'consent', redact(sentence).slice(0, 200));
}

const RECENT_DAYS = 7;
const RECENT_LIMIT = 3;
const RECENT_CHARS = 140;

const resolved = (value) => { try { return realpathSync.native(path.resolve(value)); } catch { return path.resolve(value); } };

/** One plain line, cut on a word boundary near `max` characters. */
function clip(text, max = RECENT_CHARS) {
  const flat = text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const space = flat.lastIndexOf(' ', max);
  return `${flat.slice(0, space > max / 2 ? space : max).replace(/[\s.,;:!?-]+$/, '')}…`;
}

/**
 * For session start: the newest complaints of the last week whose cwd lies in `project`
 * (inside its git checkout, or the same folder without a repo), as "date: text" lines.
 * Old entries that were only harness noise are skipped. Fails open to [].
 */
export function recentComplaints(project, now = Date.now()) {
  try {
    if (!project?.checkout || !existsSync(INBOX)) return [];
    const since = now - RECENT_DAYS * 86_400_000;
    const inProject = (cwd) => {
      const dir = resolved(cwd);
      return dir === project.checkout || (project.isGit && dir.startsWith(`${project.checkout}${path.sep}`));
    };
    const found = [];
    for (const line of readFileSync(INBOX, 'utf8').split('\n')) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.kind !== 'complaint' || typeof entry.text !== 'string' || typeof entry.cwd !== 'string') continue;
      const time = Date.parse(entry.ts);
      if (!(time >= since) || !inProject(entry.cwd)) continue;
      const text = entry.text.replace(HARNESS_BLOCK, ' ').trim();
      // Text that held a harness block must still read as a complaint on its own.
      if (!text || (text !== entry.text.trim() && classify(text) !== 'complaint')) continue;
      found.push({ time, line: `${new Date(time).toISOString().slice(0, 10)}: ${clip(text)}` });
    }
    return found.sort((a, b) => b.time - a.time).slice(0, RECENT_LIMIT).map((item) => item.line);
  } catch {
    return [];
  }
}

function main() {
  if (process.env.NEBI_FEEDBACK_CAPTURE === 'off' || PLUGIN_SIDECALL || EVAL_RUN || HEADLESS) return;
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const prompt = input.prompt ?? input.user_prompt ?? '';
  const kind = classify(prompt);
  if (!kind) return;
  const own = ownWords(prompt);
  append(input, kind, redact(own), named(own));
}

// Node builds import.meta.url with fs.realpathSync, so the entry check must too.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {
    /* fail-safe: capture is best effort and must never block a prompt */
  }
  process.exit(0);
}
