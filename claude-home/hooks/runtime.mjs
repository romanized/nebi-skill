// Shared hooks derive their runtime from their deployed location. Never route
// Codex state through Claude's home, even when both clients run concurrently.
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installedHome = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HARNESS = path.basename(installedHome) === '.codex' ? 'codex' : 'claude';
// Direct source execution is used by the isolated fixtures and manual probes.
export const HARNESS_HOME = path.basename(installedHome) === 'claude-home'
  ? path.join(homedir(), '.claude') : installedHome;
export const NEBI_DIR = path.join(HARNESS_HOME, 'nebi');
export const LEDGER_DIR = path.join(NEBI_DIR, 'ledgers');

// A headless model call a plugin makes for its own bookkeeping (TokenEconomizer sets
// TE_SIDECALL=1 on its `claude -p` judge and fact proposer) is not a user session:
// hooks that record, capture or nudge skip it.
export const PLUGIN_SIDECALL = process.env.TE_SIDECALL === '1';
// An eval run (single-loop/eval/run.mjs sets NEBI_EVAL=1) keeps the injected context and
// the proof nudge, so routing stays real, but records nothing: no checkpoint, no skill
// usage, no inbox line, no hook fallback beacon (the nebi-beacon mod still writes its own).
export const EVAL_RUN = process.env.NEBI_EVAL === '1';
// A headless run (claude -p, the Agent SDK) hands its caller only the last message, so a Stop
// nudge answered with a short addendum would replace the real answer. (2026-12-06: 148 such
// sessions in three days held no typed prompt, and 34 of them were nudged.) Every hook that
// speaks at Stop ends its text with HEADLESS_NOTE in such a run.
export const HEADLESS = /^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '');
export const HEADLESS_NOTE =
  ' This is a headless run: its caller receives only your last message, so end with the full final reply, not an addendum.';

/**
 * True when the module at `metaUrl` is the script Node was started with. Node builds
 * import.meta.url with fs.realpathSync, so argv[1] is resolved the same way (a symlinked
 * ~/.claude still counts). An argv[1] that is no real path, as when the module is imported
 * from stdin (`node -`), means it was not the entry: false, never a throw.
 */
export function isEntry(metaUrl) {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(metaUrl); } catch { return false; }
}

export function safeSessionId(value) {
  return String(value || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}

// A writer killed between openSync and the finally leaves its .lock behind. The
// recorded pid (or, when no pid reads, the lock's own age) says whether that
// writer can still run; a lock whose writer is gone is broken once, then the
// usual "being updated" error stands for a live one.
const LOCK_STALE_MS = 60_000;
function staleLock(lock) {
  let info;
  try { info = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { info = null; }
  const startedAt = Date.parse(info?.startedAt ?? '');
  if (Number.isFinite(startedAt) && Date.now() - startedAt > LOCK_STALE_MS) return true;
  const pid = info?.pid;
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
    return false; // EPERM also means the pid exists, just not ours to signal
  }
  try { return Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { return false; }
}

/** Run action() while holding file's exclusive lock, removing the lock afterwards. */
export function locked(file, action) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const busy = () => new Error(`File is being updated by another writer: ${lock}. Nothing was changed. Retry after the other writer finishes; a crashed writer's lock is broken automatically once its recorded PID is gone.`);
  let fd;
  try { fd = fs.openSync(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!staleLock(lock)) throw busy();
    fs.rmSync(lock, { force: true });
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (retry) { if (retry.code === 'EEXIST') throw busy(); throw retry; }
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return action();
  } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
}
