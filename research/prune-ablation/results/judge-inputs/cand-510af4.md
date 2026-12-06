# Candidate cand-510af4

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: , busy, the calling session, keep file, bg kind (3.046042ms)
✔ keep file: a trailing * keeps every session whose name starts with the prefix (3.436625ms)
 claude-home/nebi/reaper.mjs | 15 ++++++++++++---
 tests/reaper.test.mjs       | 11 +++++++++++
 2 files changed, 23 insertions(+), 3 deletions(-)
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
I've made `mm-*` work in the keep file, but only in this repo. The sandbox stopped me from looking at `~/.claude/nebi/reaper.mjs`, `~/.agents/nebi/reaper/keep.txt` and the LaunchAgent. So I don't know if your live reaper runs this repo's copy. If `~/.claude/nebi/reaper.mjs` is a copy rather than a link, it keeps closing your mm lanes until you redeploy.

**What changed** (`claude-home/nebi/reaper.mjs`):
- A keep-file line that ends in `*` now matches any session whose name (or id) starts with the text before the `*`. Lines without a `*` still need an exact match, as before.
- A kept session now shows which line kept it, e.g. `keep … in keep.txt (mm-*)`, so a dry run shows it working.
- The `--help` text mentions the `*` form.

**Behaviour to know:**
- Only a `*` at the end works. A line like `*-loop` is treated as an exact name and matches nothing.
- Matching is case-sensitive, so `MM-loop` is not kept.
- A line that is just `*` keeps every session.

**Check:** I added a test where the keep file contains `mm-* # paused fleet lanes`. `mm-loop-3`, `mm-loop-12` and `mm-` are kept; `mmx-loop`, `xmm-loop` and `mm` still close. `node --test tests/` ran 26 tests, all passed, including the new one and the existing keep-file test. I haven't committed anything.

**Your side:** add a line `mm-*` to `~/.agents/nebi/reaper/keep.txt`, then redeploy the script if your live one is a copy. To confirm, run `node ~/.claude/nebi/reaper.mjs` (it's a dry run by default) and look for `in keep.txt (mm-*)` next to your mm lanes.

❓ Need you: add `mm-*` to keep.txt, and redeploy the reaper if the live one is a copy
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..0ef1843 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -213,6 +213,15 @@ export function readKeepList(home) {
   }
 }
 
+/** The keep.txt entry that protects one of these values: an exact name or id, or a prefix ending in * (mm-* keeps mm-loop-3). */
+export function keepEntryFor(keep, ...values) {
+  for (const entry of keep) {
+    const prefix = entry.endsWith('*') ? entry.slice(0, -1) : null
+    if (values.some(value => value && (prefix === null ? value === entry : value.startsWith(prefix)))) return entry
+  }
+  return null
+}
+
 // ---------- transcripts ----------
 
 export function transcriptPath(session, home) {
@@ -338,11 +347,11 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     const hot = tree.find(p => p.cpu > CPU_BUSY)
     const excluded = exclusionOf(session.cwd, session.name)
     const idleLimit = opts.idleHours * 3600000
-    let file
+    let file, kept
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if ((kept = keepEntryFor(keep, session.name, session.sessionId))) skip(`in keep.txt (${kept})`)
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -647,7 +656,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; a trailing * keeps every name starting with it, e.g. mm-*).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..b3420aa 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,17 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('keep file: a trailing * keeps every session whose name starts with the prefix', async () => {
+  const home = makeHome();
+  const lanes = ['mm-loop-3', 'mm-loop-12', 'mm-'].map(name => addSession(home, { name }));
+  const others = ['mmx-loop', 'xmm-loop', 'mm'].map(name => addSession(home, { name }));
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*  # paused fleet lanes\n');
+  const plan = await buildPlan(OPTS, fakeSystem(home, [...lanes, ...others].map(r => claudeProc(r))));
+  for (const { name } of lanes) assert.equal(decisionFor(plan, name).reason, 'in keep.txt (mm-*)', name);
+  for (const { name } of others) assert.equal(decisionFor(plan, name).action, 'close', name);
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
