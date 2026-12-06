# Candidate cand-9e928a

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: tests 26, pass 26, fail 0
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
I've made it work: put `mm-*` in keep.txt and the reaper keeps every session whose name starts with `mm-`, so `mm-loop-3`, `mm-loop-12` and the rest stay open.

**What changed** in `claude-home/nebi/reaper.mjs`:
- A new `inKeepList` function (`reaper.mjs:216`). A keep.txt line still matches a session name or id exactly. A line ending in `*` now matches any name or id that starts with the text before the `*`.
- The session check uses it instead of the old exact-only lookup (`reaper.mjs:353`).
- The `--help` text now mentions the `*` form.

**Check:** I added a test that writes `mm-*   # paused fleet lanes` to keep.txt and runs the full plan. `mm-loop-3`, `mm-loop-12` and `mm-` are kept. `mmx-lane`, `loop-mm-1` and plain `mm` are closed. `node --test tests/` passes all 26 tests (25 before, plus the new one).

**Two things I didn't do:**
- **Your live machine:** I didn't add `mm-*` to `~/.agents/nebi/reaper/keep.txt` or copy the new script to `~/.claude/nebi/reaper.mjs`. My command to look at those files needed approval, so I left them alone. Until the new script is deployed, the reaper running every 20 minutes still uses the old exact matching, and `mm-*` would only match a session literally named `mm-*`.
- **Commit:** nothing is committed.

❓ Need you: deploy the updated `reaper.mjs` and add `mm-*` to your keep.txt, or tell me to do both.
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..9a56539 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -213,6 +213,14 @@ export function readKeepList(home) {
   }
 }
 
+/** A keep.txt entry matches a session name or id exactly, or as a prefix when it ends in `*` (mm-* keeps mm-loop-3). */
+export function inKeepList(keep, value) {
+  if (!value) return false
+  if (keep.has(value)) return true
+  for (const entry of keep) if (entry.endsWith('*') && value.startsWith(entry.slice(0, -1))) return true
+  return false
+}
+
 // ---------- transcripts ----------
 
 export function transcriptPath(session, home) {
@@ -342,7 +350,7 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if (inKeepList(keep, session.name) || inKeepList(keep, session.sessionId)) skip('in keep.txt')
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -647,7 +655,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; end with * for a prefix, e.g. mm-*).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..15af8d6 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,17 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('keep file: an entry ending in * keeps every session whose name starts with it', async () => {
+  const home = makeHome();
+  const lanes = ['mm-loop-3', 'mm-loop-12', 'mm-'].map(name => addSession(home, { name }));
+  const others = ['mmx-lane', 'loop-mm-1', 'mm'].map(name => addSession(home, { name }));
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*   # paused fleet lanes\n');
+  const plan = await buildPlan(OPTS, fakeSystem(home, [...lanes, ...others].map(r => claudeProc(r))));
+  for (const r of lanes) assert.match(decisionFor(plan, r.name).reason, /keep\.txt/, r.name);
+  for (const r of others) assert.equal(decisionFor(plan, r.name).action, 'close', r.name);
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
