// Nebi statusline: how many other sessions wait on Nebi, which Claude account
// this is, model, context-window %, prompt-cache time left, effort, git branch.
// Usage limits stay out: Nebi's own usage app shows them.
// Purpose: give the doctrine's dumb-zone rule (nebi-sessions skill) a live number
// instead of vibes, and say quietly when other sessions wait on Nebi, without any mod.
// The waiting count is plain text ("3 waiting"): no names, no wait times, no badge.
// Reads Claude Code's session JSON from stdin (fields per
// code.claude.com/docs/en/statusline); deploy re-runs it every 5 s. Beacon rules
// follow mods/CONTRACT.md ("Session beacon files"). Never throws: a broken
// statusline must never break the CLI. Node (no jq dependency on Windows).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

const MOD_STALE_MS = 90_000;                // a mod beacon past its heartbeat
const HOOK_STALE_MS = 12 * 60 * 60 * 1000;  // a Stop-hook beacon
const HOLD_STALE_MS = 15 * 60 * 1000;       // a Red Button hold
const MAX_FILE_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;              // transcript tail the cache meter reads
const CACHE_1H_MS = 60 * 60 * 1000;
const CACHE_5M_MS = 5 * 60 * 1000;
const CACHE_WARN_MS = 10 * 60 * 1000;       // under this the cache meter turns yellow
const AGENT_LIVE_MS = 90_000;               // a sub-agent transcript this fresh counts as working
const HIT_SHOWN_BELOW = 0.8;                // a normal turn's hit rate stays hidden
const NAME_MAX = 24;
// The launcher's account list (claude-profile, claude-accounts): config folder and name per account.
const ACCOUNTS_FILE = path.join(".agents", "nebi", "accounts.json");
// Without that list: the four built-ins of account-registry.mjs, shown by letter. Kept here, not
// imported, because a lone copy of this file must still run (tests: "a copy run alone").
const FALLBACK_ACCOUNTS = {
  a: { configDir: null, label: "A" },
  b: { configDir: "~/.claude-max2", label: "B" },
  c: { configDir: "~/.claude-team", label: "C" },
  d: { configDir: "~/.claude-team2", label: "D" },
};

const RESET = "\x1b[0m";

// Beacon and route text comes from other sessions and repos: keep only what a person can see.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}]/gu;
function clean(text, max) {
  if (typeof text !== "string") return "";
  const safe = text.replace(ESCAPES, "").replace(/\s+/g, " ").replace(UNSEEN, "").trim();
  const points = [...safe];
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : safe;
}

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function readJson(file) {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null; // missing, half-written or garbled: the next refresh retries
  }
}

function age(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}

// One <sessionId>.json (v1 or v2) to its kind, or null when stale.
function beaconKind(data, now) {
  if (data.version !== 1 && data.version !== 2) return null;
  const writer = data.version === 1 ? "mod" : data.writer;
  const updatedAt = num(data.updatedAt);
  const heartbeatAt = num(data.heartbeatAt);
  if (writer === "mod") {
    if (heartbeatAt === undefined || now - heartbeatAt > MOD_STALE_MS) return null;
  } else if (writer === "hook") {
    if (updatedAt === undefined || now - updatedAt > HOOK_STALE_MS) return null;
  } else {
    return null;
  }
  return data.kind;
}

// One <sessionId>.hold.json: Red Button holds a call, so that session needs Nebi.
function holdLive(data, now) {
  const heldAt = num(data.heldAt);
  return data.version === 1 && heldAt !== undefined && now - heldAt <= HOLD_STALE_MS;
}

/** Ids of live peer sessions that need Nebi, from the shared beacon folder, this session excluded. */
export function waitingPeers(home, ownId, now) {
  const dir = path.join(home, ".claude", "nebi", "beacons");
  let files;
  try { files = fs.readdirSync(dir); } catch { return new Set(); }
  const waiting = new Set();
  for (const file of files) {
    const hold = file.endsWith(".hold.json");
    if (!file.endsWith(".json")) continue;
    const id = file.slice(0, -(hold ? ".hold.json" : ".json").length);
    if (!id || id === ownId) continue;
    const data = readJson(path.join(dir, file));
    if (!data || data.sessionId !== id) continue;
    if (hold ? holdLive(data, now) : beaconKind(data, now) === "need") waiting.add(id);
  }
  return waiting;
}

// Every Claude account on this Mac as { dir, name }, from the launcher's list.
function readAccounts(home) {
  const listed = readJson(path.join(home, ACCOUNTS_FILE))?.accounts;
  const entries = listed && typeof listed === "object" ? listed : FALLBACK_ACCOUNTS;
  return Object.entries(entries).flatMap(([id, entry]) => {
    if (!entry || typeof entry !== "object") return [];
    const own = typeof entry.configDir === "string" && entry.configDir ? entry.configDir : "~/.claude";
    const dir = path.resolve(own.replace(/^~(?=\/|$)/, home));
    return [{ dir, name: clean(entry.label, NAME_MAX) || id.toUpperCase() }];
  });
}

// The config folder of the session whose id Claude Code's per-process registry
// (<config>/sessions/<pid>.json) holds, or null when no account's registry names it.
function registryDir(accounts, sessionId) {
  if (!sessionId) return null;
  for (const { dir } of accounts) {
    let files;
    try { files = fs.readdirSync(path.join(dir, "sessions")); } catch { continue; } // no such account here
    for (const file of files) {
      const data = file.endsWith(".json") ? readJson(path.join(dir, "sessions", file)) : null;
      if (data?.sessionId === sessionId) return dir;
    }
  }
  return null;
}

// "3 waiting" in plain text when other sessions need Nebi; nothing when none do.
const waitingSegment = (waiting) => (waiting.size ? `${waiting.size} waiting` : null);

// The last lines of a file; the first one is dropped when the tail cuts it mid-entry.
function readTail(file, bytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString("utf8", 0, read).split("\n");
    return length < size ? lines.slice(1) : lines;
  } finally {
    fs.closeSync(fd);
  }
}

// The newest real API response, { at, ttlMs }, or null before the first one.
// Every response restarts the cache clock, a pure cache read too; the tier comes
// from the newest entry that wrote cache, and 1h when none in the tail did.
function cacheClock(lines) {
  let at;
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; } // blank, garbled or half-written
    const message = entry?.message;
    if (entry?.type !== "assistant" || entry.isSidechain === true || message?.model === "<synthetic>") continue;
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time)) continue;
    at ??= time;
    const written = message?.usage?.cache_creation;
    if (num(written?.ephemeral_1h_input_tokens) > 0) return { at, ttlMs: CACHE_1H_MS };
    if (num(written?.ephemeral_5m_input_tokens) > 0) return { at, ttlMs: CACHE_5M_MS };
  }
  return at === undefined ? null : { at, ttlMs: CACHE_1H_MS };
}

// The nebi-keepwarm mod's file for this session, or null: when it last renewed
// the main thread's cache (`warmAt`) and whether another ping will come (`armed`).
function keepwarm(home, sessionId, now) {
  if (!sessionId || /[\\/]/.test(sessionId)) return null;
  const data = readJson(path.join(home, ".claude", "nebi", "keepwarm", `${sessionId}.json`));
  if (!data || data.version !== 1 || data.sessionId !== sessionId) return null;
  const warmAt = num(data.warmAt);
  return { warmAt: warmAt !== undefined && warmAt <= now ? warmAt : undefined, armed: data.armed === true };
}

// Sub-agents writing right now: transcripts under <session>/subagents/ touched
// in the last AGENT_LIVE_MS. Their requests never renew the main thread's cache.
function liveAgents(transcript, now) {
  let files;
  const dir = path.join(transcript.replace(/\.jsonl$/, ""), "subagents");
  try { files = fs.readdirSync(dir); } catch { return 0; }
  let live = 0;
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    try { if (now - fs.statSync(path.join(dir, file)).mtimeMs <= AGENT_LIVE_MS) live++; } catch { /* gone */ }
  }
  return live;
}

// "cache 47m" green, yellow under 10 min, dim "cache cold" once expired; the last
// request's hit rate joins only when it fell under 80%, so a rebuild stands out.
// A nebi-keepwarm ping counts as a request and "↻" says another will come;
// "· 2 agents" says sub-agents are working while this clock runs down.
function cacheSegment(d, now, home) {
  const file = d?.transcript_path;
  if (typeof file !== "string" || !file) return null;
  const clock = cacheClock(readTail(file, TAIL_BYTES));
  if (!clock) return null;
  const warm = keepwarm(home, typeof d?.session_id === "string" ? d.session_id : "", now);
  const at = Math.max(clock.at, warm?.warmAt ?? 0);
  const agents = liveAgents(file, now);
  const busy = agents ? ` · ${agents} agent${agents === 1 ? "" : "s"}` : "";
  const left = at + clock.ttlMs - now;
  if (left <= 0) return `\x1b[2mcache cold${RESET}${busy}`;
  const color = left >= CACHE_WARN_MS ? "\x1b[32m" : "\x1b[1;33m"; // bold: Latte's yellow is pale
  const usage = d?.context_window?.current_usage;
  const hits = num(usage?.cache_read_input_tokens) ?? 0;
  const total = hits + (num(usage?.cache_creation_input_tokens) ?? 0) + (num(usage?.input_tokens) ?? 0);
  const rate = total > 0 ? hits / total : 1;
  const hit = rate < HIT_SHOWN_BELOW ? ` · ${Math.floor(rate * 100)}% hit` : "";
  const armed = warm?.armed && clock.ttlMs === CACHE_1H_MS ? " ↻" : "";
  return `${color}cache ${age(left)}${armed}${hit}${RESET}${busy}`;
}

// This session's config folder. The status-line child may not inherit
// CLAUDE_CONFIG_DIR; then the account whose session registry names it, else ~/.claude.
function configDir(env, home, sessionId, accounts) {
  const own = env.CLAUDE_CONFIG_DIR;
  if (own) return path.resolve(own.replace(/^~(?=\/|$)/, home));
  return registryDir(accounts, sessionId) ?? path.join(home, ".claude");
}

// The account's name in bold ("Team 2"); a folder no list names shows its own name.
function accountSegment(config, accounts) {
  const name = accounts.find((a) => a.dir === config)?.name
    ?? clean(path.basename(config).replace(/^\.claude-?/, ""), NAME_MAX);
  return name ? `\x1b[1m${name}${RESET}` : null;
}


function main() {
  let d = {};
  try { d = JSON.parse(fs.readFileSync(0, "utf8")); } catch { /* no/blank stdin */ }
  const home = os.homedir();
  const now = Date.now();
  const sessionId = typeof d?.session_id === "string" ? d.session_id : "";
  const dir = d?.workspace?.current_dir || d?.cwd;
  const accounts = readAccounts(home);
  const config = configDir(process.env, home, sessionId, accounts);

  const parts = [];
  const step = (fn) => { try { const part = fn(); if (part) parts.push(part); } catch { /* skip this part */ } };

  // Other sessions waiting on Nebi (both accounts share the beacon folder)
  step(() => waitingSegment(waitingPeers(home, sessionId, now)));

  // Which Claude account this session runs on, early so a narrow pane keeps it
  step(() => accountSegment(config, accounts));

  // Model, without the "(1M context)" tail
  step(() => d?.model?.display_name?.replace(/\s*\(1M context\)\s*$/i, ""));

  // Context window % — display utilization only; session decisions belong to
  // nebi-sessions and task context, not a fixed statusline threshold.
  step(() => {
    const pct = d?.context_window?.used_percentage;
    if (typeof pct !== "number") return null;
    const p = Math.round(pct);
    // Color only helps scan utilization; it does not prescribe a handoff.
    let color = "\x1b[32m";                 // green
    if (p >= 75) color = "\x1b[31m";        // red   — past the danger line
    else if (p >= 55) color = "\x1b[33m";   // yellow— approaching dumb zone
    return `${color}ctx ${p}%${RESET}`;
  });

  // Prompt cache: how long this session stays cheap to continue (nebi-keepwarm pings included)
  step(() => cacheSegment(d, now, home));

  // Reasoning effort (ultracode reports as xhigh)
  step(() => d?.effort?.level);

  // Git branch, last (best-effort, fast, silent on failure / non-repo)
  if (dir) step(() => {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: dir, stdio: ["ignore", "pipe", "ignore"], timeout: 800,
    }).toString().trim();
    return branch ? `⎇ ${branch}` : null;
  });

  process.stdout.write(parts.join(" · "));
}

try { main(); } catch { /* prime directive: never break the CLI */ }
process.exit(0);
