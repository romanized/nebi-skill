# Candidate cand-dd756c

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: tests 26, pass 26, fail 0
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
The keep file now accepts `*` wildcards. Putting `mm-*` in it keeps every session whose name starts with `mm-`, including `mm-loop-3`. I only changed the repo copy. I couldn't look at the installed reaper at `~/.claude/nebi/reaper.mjs` or your real `keep.txt` because that check needed your approval, so I don't know if the running version has this yet.

**What changed** (`claude-home/nebi/reaper.mjs`):
- A new `isKept()` helper replaces the exact-match check. Each line in `keep.txt` is still matched against the session name or ID, but `*` now stands for any text. Lines without `*` work exactly as before.
- The `--help` text mentions the wildcard.
- Being in the keep file is checked before the fleet rule, so a kept `mm-` lane stays even after the 12 h fleet limit, and even with `--make-room`.

**Check:** I ran `node --test tests/` and all 26 tests pass, including a new one that uses `keep.txt` = `mm-*  # paused fleet lanes`:
- **Kept:** `mm-loop-3`, `mm-loop-12`, `mm-`
- **Still closed:** `mmx-loop`, `old-mm-loop`, `site`

**What's left:**
1. Deploy this file to `~/.claude/nebi/reaper.mjs` the usual way.
2. Add the line `mm-*` to `~/.agents/nebi/reaper/keep.txt`.
3. Run `node ~/.claude/nebi/reaper.mjs` with no flags; that's a dry run. Your `mm-` lanes should show under "Kept:" with the reason `in keep.txt`.

Nothing is committed.

❓ Need you: deploy it and add `mm-*` to keep.txt, or tell me to and approve access outside the repo.
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..213c1d4 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -213,6 +213,14 @@ export function readKeepList(home) {
   }
 }
 
+/** A keep.txt line matches a session name or id exactly, or as a pattern where * is any text (mm-* keeps every mm- lane). */
+export function isKept(keep, ...values) {
+  return [...keep].some(entry => {
+    const pattern = new RegExp(`^${entry.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
+    return values.some(value => value && pattern.test(value))
+  })
+}
+
 // ---------- transcripts ----------
 
 export function transcriptPath(session, home) {
@@ -342,7 +350,7 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if (isKept(keep, session.name, session.sessionId)) skip('in keep.txt')
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -647,7 +655,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; * matches any text, e.g. mm-*).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..eccf6eb 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,17 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('keep.txt patterns: mm-* keeps every mm- lane, nothing else', async () => {
+  const home = makeHome();
+  const names = ['mm-loop-3', 'mm-loop-12', 'mm-', 'mmx-loop', 'old-mm-loop', 'site'];
+  const procs = names.map(name => claudeProc(addSession(home, { name })));
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*  # paused fleet lanes\n');
+  const plan = await buildPlan(OPTS, fakeSystem(home, procs));
+  for (const name of ['mm-loop-3', 'mm-loop-12', 'mm-']) assert.match(decisionFor(plan, name).reason, /keep\.txt/, name);
+  for (const name of ['mmx-loop', 'old-mm-loop', 'site']) assert.equal(decisionFor(plan, name).action, 'close', name);
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
