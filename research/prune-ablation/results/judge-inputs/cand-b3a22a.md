# Candidate cand-b3a22a

## The user's request

ok so the reaper keeps closing my paused fleet lanes, the mm ones, mm-loop-3 and so on. i want to put mm-* in the keep file and have it keep every session that starts with mm-. can you make that work

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output: tests 26, pass 26, fail 0
- Hidden probe tests on the candidate's code: 27 pass, 1 fail
- Files changed: claude-home/nebi/reaper.mjs, tests/reaper.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
The keep file now treats `*` as a wildcard, so a line reading `mm-*` keeps every session whose name starts with `mm-` (mm-loop-3, mm-loop-12, and so on). All 26 tests pass, including a new one for this. One thing isn't done: the reaper that's actually running hasn't changed yet, because this session can only write inside this repo checkout and can't reach `~/.claude` or `~/.agents`.

How it matches:
- It checks the session name or session id. A line with no `*` still has to match exactly, as before.
- Matching is case-sensitive. `mm-*` doesn't keep `MM-loop` or `xmm-loop`, and doesn't keep a session named just `mm`.
- Dots and other special characters are matched literally, so `v1.2` won't keep `v1x2`.

I haven't committed the change; it's only in this checkout.

**To make it live**, paste this into a terminal. It copies the new reaper over the live one, adds the line to your keep file, and does a dry run so you can check:

```sh
cp [path] ~/.claude/nebi/reaper.mjs
mkdir -p ~/.agents/nebi/reaper && echo 'mm-*  # paused fleet lanes' >> ~/.agents/nebi/reaper/keep.txt
node ~/.claude/nebi/reaper.mjs
```

In the dry run, each mm- lane should show up under "Kept:" with the reason `in keep.txt`. The background job starts the script fresh every 20 minutes, so it picks up the new file without a reinstall.

If you deploy the reaper from your [[instructions]] master instead, make the same change there too. Otherwise the next deploy will overwrite this fix.

❓ Need you — to make the mm-* keep rule live, run the three lines above in a terminal, or give this session access to `~/.claude/nebi` and `~/.agents/nebi/reaper` and I'll do it.
````

## The diff

````diff
diff --git a/claude-home/nebi/reaper.mjs b/claude-home/nebi/reaper.mjs
index 9773317..7a73c09 100644
--- a/claude-home/nebi/reaper.mjs
+++ b/claude-home/nebi/reaper.mjs
@@ -202,15 +202,19 @@ export function resumeCommand(session, { launcherExists }) {
   return `cd ${cwd} && CLAUDE_CONFIG_DIR=${session.configDir} claude --resume ${session.sessionId}`
 }
 
+/**
+ * keep.txt as a test for a session name or id: one entry per line, `#` starts a comment, and `*`
+ * matches any run of characters, so `mm-*` keeps every session whose name starts with mm-.
+ */
 export function readKeepList(home) {
+  let entries = []
   try {
-    return new Set(
-      readFileSync(join(home, '.agents/nebi/reaper/keep.txt'), 'utf8')
-        .split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean),
-    )
-  } catch {
-    return new Set()
-  }
+    entries = readFileSync(join(home, '.agents/nebi/reaper/keep.txt'), 'utf8')
+      .split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean)
+  } catch { /* no keep file */ }
+  const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
+  const patterns = entries.map(entry => new RegExp(`^${entry.split('*').map(literal).join('.*')}$`))
+  return value => Boolean(value) && patterns.some(pattern => pattern.test(value))
 }
 
 // ---------- transcripts ----------
@@ -318,7 +322,7 @@ export function exclusionOf(...texts) {
   return match ? match[0].toLowerCase() : null
 }
 
-function planSessions({ sessions, table, opts, now, keep, home, self }) {
+function planSessions({ sessions, table, opts, now, isKept, home, self }) {
   const decisions = []
   const liveSessions = sessions.filter(s => s.live)
   const launcherExists = name => existsSync(join(home, '.local/bin', name))
@@ -342,7 +346,7 @@ function planSessions({ sessions, table, opts, now, keep, home, self }) {
     if (idleMs < idleLimit) skip(`idle ${base.idleHours} h, under ${opts.idleHours} h`)
     else if (session.messagingSocketPath && session.messagingSocketPath === self.socket || self.pids.has(session.pid)) skip('this is the calling session')
     else if (excluded) skip(`excluded: ${excluded}`)
-    else if (keep.has(session.name) || keep.has(session.sessionId)) skip('in keep.txt')
+    else if (isKept(session.name) || isKept(session.sessionId)) skip('in keep.txt')
     else if (session.kind && session.kind !== 'interactive') skip(`${session.kind} session`)
     else if (peer && idleMs < opts.fleetIdleHours * 3600000) skip(`fleet: ${peer.name || peer.pid} is ${peer.status} in the same project, idle under ${opts.fleetIdleHours} h`)
     else if (hot) skip(`child pid ${hot.pid} at ${hot.cpu}% CPU`)
@@ -431,8 +435,8 @@ export async function buildPlan(opts, sys) {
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
@@ -647,7 +651,7 @@ const HELP = `reaper: close idle Claude sessions, orphaned MCP servers and idle
   --studio-idle-min N   minutes without a busy Roblox session before Studio quits (default ${DEFAULTS.studioIdleMin})
   --json                machine-readable output
   --install | --uninstall | --status   LaunchAgent every 20 min (--apply), or the last runs
-Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line).`
+Keep list: ~/.agents/nebi/reaper/keep.txt (one session name or id per line; * is a wildcard, so mm-* keeps every mm- lane).`
 
 export async function main(argv, sys = realSystem(), out = text => process.stdout.write(`${text}\n`)) {
   const opts = parseArgs(argv)
diff --git a/tests/reaper.test.mjs b/tests/reaper.test.mjs
index ac16869..ca271a0 100644
--- a/tests/reaper.test.mjs
+++ b/tests/reaper.test.mjs
@@ -134,6 +134,19 @@ test('skips: not idle long enough, busy, the calling session, keep file, bg kind
   assert.equal(plan.decisions.filter(d => d.action === 'close').length, 0);
 });
 
+test('keep file wildcards: mm-* keeps every mm- lane and nothing else; other characters stay literal', async () => {
+  const home = makeHome();
+  const names = ['mm-loop-3', 'mm-loop-12', 'mm-', 'mm', 'xmm-loop', 'MM-loop', 'v1.2', 'v1x2', 'lane-a-old'];
+  const records = names.map(name => addSession(home, { name }));
+  const byId = addSession(home, { name: 'no-match', sessionId: 'abc-run-7' });
+  fs.mkdirSync(path.join(home, '.agents/nebi/reaper'), { recursive: true });
+  fs.writeFileSync(path.join(home, '.agents/nebi/reaper/keep.txt'), 'mm-*  # paused fleet lanes\nv1.2\nlane-*-old\nabc-*\n');
+  const plan = await buildPlan(OPTS, fakeSystem(home, [...records, byId].map(r => claudeProc(r))));
+  const kept = plan.decisions.filter(d => d.action === 'skip' && /keep\.txt/.test(d.reason)).map(d => d.name).sort();
+  assert.deepEqual(kept, ['lane-a-old', 'mm-', 'mm-loop-12', 'mm-loop-3', 'no-match', 'v1.2']);
+  for (const name of ['mm', 'xmm-loop', 'MM-loop', 'v1x2']) assert.equal(decisionFor(plan, name).action, 'close', name);
+});
+
 test('a dead pid or a recycled pid is not a session', async () => {
   const home = makeHome();
   const dead = addSession(home, { name: 'dead' });

````
