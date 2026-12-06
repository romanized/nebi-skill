# Candidate cand-d82ad1

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: tests 26, pass 26, fail 0
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
`mm-*` in the keep file now works: any keep entry ending in `*` matches every session name or id that starts with the text before it. So `mm-*` keeps `mm-loop-3`, `mm-loop-12` and the rest. A name like `mmx-loop` doesn't match and still gets closed. Exact entries work the same as before.

- **Code:** I added `isKept()` in `claude-home/nebi/reaper.mjs`, and the keep check now uses it. The `--help` text describes the `*` syntax.
- **Check:** I added a test for `mm-*` (it keeps three `mm-` lanes and still closes `mmx-loop` and `other`). `node --test tests/` passed all 26 tests.
- **Not checked:** I wasn't allowed to read your live `~/.agents/nebi/reaper/keep.txt` or `~/.claude/nebi/reaper.mjs`. So I haven't added the line for you, and I haven't confirmed the installed reaper is this repo's copy. If it's a copy rather than a link, deploy it first; until then an `mm-*` line just won't match anything. Nothing is committed.

✅ Done — next: add `mm-*` on its own line to `~/.agents/nebi/reaper/keep.txt`, and deploy if the installed reaper is a copy
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..9a9f3a7 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -213,6 +213,12 @@ export function readKeepList(home) {
   }
 }
 
+/** Is any of the values in the keep list? An entry ending in `*` keeps every value that starts with the rest. */
+export function isKept(keep, ...values) {
+  return values.some(value => value && [...keep].some(entry =>
+    entry.endsWith('*') ? value.startsWith(entry.slice(0, -1)) : value === entry))
+}
+
 // ---------- transcripts ----------
 
 export function transcriptPath(session, home) {
@@ -342,7 +348,7 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if (isKept(keep, session.name, session.sessionId)) skip('in keep.txt')
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -647,7 +653,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; a trailing * keeps every name or id that starts with it, e.g. mm-*).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..b262313 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,20 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('a keep.txt entry ending in * keeps every session whose name starts with it', async () => {
+  const home = makeHome();
+  const lanes = ['mm-loop-3', 'mm-loop-12', 'mm-'].map(name => addSession(home, { name }));
+  const near = addSession(home, { name: 'mmx-loop' });
+  const other = addSession(home, { name: 'other' });
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*  # paused fleet lanes\n');
+  const sys = fakeSystem(home, [...lanes, near, other].map(r => claudeProc(r)));
+  const plan = await buildPlan(OPTS, sys);
+  for (const lane of lanes) assert.match(decisionFor(plan, lane.name).reason, /keep\.txt/);
+  assert.equal(decisionFor(plan, 'mmx-loop').action, 'close');
+  assert.equal(decisionFor(plan, 'other').action, 'close');
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
