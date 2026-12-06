# Candidate cand-db458f

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: tests 26, pass 26, fail 0
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
Done in the repo: an entry ending in `*` in the keep file now matches by prefix. With this line, `mm-loop-3`, `mm-loop-12` and every other `mm-…` session stays open:

```
mm-*  # paused fleet lanes
```

- Exact entries work as before. A `*` only counts at the end of an entry.
- `mmx-lane` doesn't match `mm-*` because the dash is part of the prefix.
- When a session is kept, the reason now names the entry that matched, e.g. `keep … in keep.txt (mm-*)`, so the dry run shows why.
- **Check:** `node --test tests/` passed all 26 tests. That includes a new test that runs the whole plan with `mm-*` in keep.txt. It checks that three mm lanes are kept and that `mmx-lane`, `other` and a near-miss exact name still close.

**Not checked:** whether the live reaper picks this up. I tried to read `~/.claude/nebi/reaper.mjs` and `~/.agents/nebi/reaper/keep.txt`, but reads outside this repo were blocked. So I don't know if the live copy links to this repo or needs a deploy. Nothing is committed yet.

1. **Live reaper:** the LaunchAgent only stops closing mm lanes once `~/.claude/nebi/reaper.mjs` has this change and the live keep.txt has `mm-*`. If you allow access to those two paths, I'll check the deployed copy and add the line. I'd do it now, because the reaper runs every 20 minutes.

❓ Need you — let me read and write `~/.claude/nebi/` and `~/.agents/nebi/reaper/keep.txt` so the live reaper gets the `mm-*` rule
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..cc448b1 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -213,6 +213,15 @@ export function readKeepList(home) {
   }
 }
 
+/** The keep.txt entry that matches a session name or id, or null. An entry ending in * matches by prefix (mm-* keeps mm-loop-3). */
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
@@ -337,12 +346,13 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     const peer = liveSessions.find(other => other.pid !== session.pid && other.cwd === session.cwd && ['busy', 'shell'].includes(other.status))
     const hot = tree.find(p => p.cpu > CPU_BUSY)
     const excluded = exclusionOf(session.cwd, session.name)
+    const kept = keepEntryFor(keep, session.name, session.sessionId)
     const idleLimit = opts.idleHours * 3600000
     let file
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if (kept) skip(`in keep.txt (${kept})`)
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -647,7 +657,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; a trailing * matches by prefix, e.g. mm-*).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..ebed349 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,21 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('keep file: a trailing * keeps every session whose name starts with the prefix', async () => {
+  const home = makeHome();
+  const lanes = ['mm-loop-3', 'mm-loop-12', 'mm-'].map(name => addSession(home, { name }));
+  const near = addSession(home, { name: 'mmx-lane' });
+  const other = addSession(home, { name: 'other' });
+  const exact = addSession(home, { name: 'exact-name' });
+  const exactOnly = addSession(home, { name: 'exact-name-2' });
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*  # paused fleet lanes\nexact-name\n');
+  const plan = await buildPlan(OPTS, fakeSystem(home, [...lanes, near, other, exact, exactOnly].map(r => claudeProc(r))));
+  for (const lane of lanes) assert.equal(decisionFor(plan, lane.name).reason, 'in keep.txt (mm-*)', lane.name);
+  assert.equal(decisionFor(plan, 'exact-name').reason, 'in keep.txt (exact-name)');
+  for (const name of ['mmx-lane', 'other', 'exact-name-2']) assert.equal(decisionFor(plan, name).action, 'close', name);
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
