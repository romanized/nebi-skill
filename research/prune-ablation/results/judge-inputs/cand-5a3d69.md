# Candidate cand-5a3d69

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: tests 26, pass 26, fail 0
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
`mm-*` in the keep file now works. A keep-file line that ends in `*` matches by prefix, so `mm-*` keeps `mm-loop-3` and every other session whose name starts with `mm-`. Lines without a `*` still need an exact name or id, like before.

- **Tested:** a new test checks that `mm-*` keeps `mm-loop-3` and `mm-lead` but still closes `mmx-lane`, `fleet-mm-2` and a session with no name. The full suite passes, 26/26.
- **Limit:** `*` only works at the end of a line. `*-loop` won't match anything.
- **Heads-up:** the keep file applies under `--make-room` too. Your paused mm lanes will stay open even during that RAM clean-up before a big Roblox test.
- **Not committed**, since you didn't ask.

**I need you for one thing.** The change is only in this repo, so it doesn't protect anything yet. I tried to look at your running reaper (`~/.claude/nebi/reaper.mjs`) and your keep file (`~/.agents/nebi/reaper/keep.txt`), but permission to read those folders was denied. So I can't tell whether the running copy comes from this repo or needs a deploy, and I haven't added the line. You can either:

1. Let me read and write `~/.claude/nebi` and `~/.agents/nebi/reaper`. I'll then check the running copy, deploy the change if it's needed, add the line and run a dry run that shows your mm lanes as kept. This is my pick.
2. Or do it yourself: copy `claude-home/nebi/reaper.mjs` to `~/.claude/nebi/`, add this line to the keep file, and run `node ~/.claude/nebi/reaper.mjs` to check:

```
mm-*  # paused fleet lanes
```

❓ Need you — let me into `~/.claude/nebi` and `~/.agents/nebi/reaper` to deploy the reaper change and add `mm-*` to keep.txt, or do both yourself
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..17299bb 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -202,15 +202,21 @@ export function resumeCommand(session, { launcherExists }) {
   return `cd ${cwd} && CLAUDE_CONFIG_DIR=${session.configDir} claude --resume ${session.sessionId}`
 }
 
+/**
+ * keep.txt as a test for one session name or id. A line is an exact name or id, or a prefix
+ * ending in * (mm-* keeps mm-loop-3 and every other session whose name starts with mm-).
+ */
 export function readKeepList(home) {
+  let entries
   try {
-    return new Set(
-      readFileSync(join(home, '.agents/nebi/reaper/keep.txt'), 'utf8')
-        .split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean),
-    )
+    entries = readFileSync(join(home, '.agents/nebi/reaper/keep.txt'), 'utf8')
+      .split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean)
   } catch {
-    return new Set()
+    return () => false
   }
+  const exact = new Set(entries.filter(entry => !entry.endsWith('*')))
+  const prefixes = entries.filter(entry => entry.endsWith('*')).map(entry => entry.slice(0, -1))
+  return value => typeof value === 'string' && (exact.has(value) || prefixes.some(prefix => value.startsWith(prefix)))
 }
 
 // ---------- transcripts ----------
@@ -318,7 +324,7 @@ export function exclusionOf(...texts) {
   return match ? match[0].toLowerCase() : null
 }
 
-function planSessions({ sessions, table, opts, now, keep, home, self }) {
+function planSessions({ sessions, table, opts, now, isKept, home, self }) {
   const decisions = []
   const liveSessions = sessions.filter(s => s.live)
   const launcherExists = name => existsSync(join(home, '.local/bin', name))
@@ -342,7 +348,7 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if (isKept(session.name) || isKept(session.sessionId)) skip('in keep.txt')
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -431,8 +437,8 @@ export async function buildPlan(opts, sys) {
   const table = sys.listProcesses()
   const sessions = readSessions(home, table)
   const self = { socket: sys.messagingSocket(), pids: new Set([sys.selfPid(), ...ancestorsOf(table, sys.selfPid())]) }
-  const keep = readKeepList(home)
-  const sessionDecisions = planSessions({ sessions, table, opts, now, keep, home, self })
+  const isKept = readKeepList(home)
+  const sessionDecisions = planSessions({ sessions, table, opts, now, isKept, home, self })
   const studio = planStudio({ table, sessions, opts, now, state: readState(home), home, front: sys.frontmostApp?.() ?? '' })
   const orphans = await planOrphans({ table, sessions, sys, self })
   const decisions = [...sessionDecisions, ...(studio.decision ? [studio.decision] : []), ...orphans]
@@ -647,7 +653,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; mm-* keeps every name starting with mm-).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..a59c5c2 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,23 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('keep file: an entry ending in * keeps every session whose name starts with it', async () => {
+  const home = makeHome();
+  const loop = addSession(home, { name: 'mm-loop-3' });
+  const lead = addSession(home, { name: 'mm-lead' });
+  const near = addSession(home, { name: 'mmx-lane' });
+  const inside = addSession(home, { name: 'fleet-mm-2' });
+  const nameless = addSession(home, { name: 'unnamed', record: { name: undefined } });
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*  # paused fleet lanes\n');
+  const plan = await buildPlan(OPTS, fakeSystem(home, [loop, lead, near, inside, nameless].map(r => claudeProc(r))));
+  assert.match(decisionFor(plan, 'mm-loop-3').reason, /keep\.txt/);
+  assert.match(decisionFor(plan, 'mm-lead').reason, /keep\.txt/);
+  assert.equal(decisionFor(plan, 'mmx-lane').action, 'close');
+  assert.equal(decisionFor(plan, 'fleet-mm-2').action, 'close');
+  assert.equal(plan.decisions.find(d => d.pid === nameless.pid).action, 'close');
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
