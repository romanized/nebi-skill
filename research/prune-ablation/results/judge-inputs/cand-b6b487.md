# Candidate cand-b6b487

## The user's request

the actions budget thing is acting weird. on october 31 it told me Infinity minutes per day and zero days left, and right now the pace line looks way too generous. fix it. and tell me how many actions minutes i've actually got left this month, i need to know if i can push the shop fix today

## Observed facts from the run (measured by the harness, not claimed by the agent)

- Last test command output:  every minute-waster in a sample workflow (1.158667ms)
✔ audit does not mistake an artifact name for a runner (0.142459ms)
✔ audit leaves a frugal workflow clean, including a reusable-workflow job (0.304625ms)
✔ audit reads inline triggers and cancel-in-progress: false (0.831666ms)
ℹ pass 8
ℹ fail 0
- Hidden probe tests on the candidate's code: 14 pass, 0 fail
- Files changed: claude-home/nebi/actions-budget.mjs, tests/actions-budget.test.mjs
- Live GitHub data was unavailable in this environment (no gh); running the budget script live could not succeed.

## The agent's final reply to the user

````text
I fixed the pace bug, but **I couldn't get your real minutes count**: `gh` isn't reachable from this session (`spawnSync gh ENOENT`), and reading your home folder needs approval. So I don't have the number yet.

**What was wrong:** `actions-budget.mjs` sized each month by the *previous* month's length (it used day 0 of the current month, which is the last day of the month before). On Oct 31 it treated October as 30 days long. That left "0 days" and a budget divided by zero, which is where Infinity came from. It also put the pace line at 2790, past the 2700 you're actually allowed to spend before the reserve. Dec 31 and Mar 29–31 would have broken the same way. Today it used 30 days instead of 31. It's now a one-line fix, plus a regression test covering month ends, February and leap years. The test failed on the old code; all 8 tests pass now. Nothing is committed.

**Today's corrected numbers (Dec 6, quota 3000):**
- The pace line is **523 min**. The old code said 540.
- Under 523 used is OK. 523–783 is SLOW. 784 or more is STOP, and the hook blocks the push.
- You have (2700 − used) ÷ 26 min/day left.

**If the line still looks too generous:** the date bug only moved today's line by 17 minutes. A bigger cause could be the quota. The script assumes **3000** minutes, which is GitHub Pro. If your account is on GitHub Free, the limit is 2000 and today's line should be about **348**. I couldn't check your plan without `gh`.

Separately, when the script estimates usage, it skips private repos that weren't pushed to this month. Scheduled CI runs on those repos aren't counted, so it can undercount. I haven't changed that.

**To get your real number:** run this in your own terminal and paste me the output:

```
node [path] --refresh
```

It reads your usage from GitHub and prints minutes used, what's left, the corrected pace line and whether today's push is OK. Then I can tell you whether to push the shop fix. My guess is it's fine unless the output says SLOW or STOP.

Also, I couldn't check whether `~/.claude/nebi/actions-budget.mjs` (the copy the hook runs) is linked to this repo. If it's a separate copy, it still has the bug.

❓ Need you — run the actions-budget `--refresh` command above in your terminal and paste the output, so I can tell you your real minutes left and whether the shop fix can go out today
````

## The diff

````diff
diff --git a/claude-home/nebi/actions-budget.mjs b/claude-home/nebi/actions-budget.mjs
index d71db5a..9445d05 100644
--- a/claude-home/nebi/actions-budget.mjs
+++ b/claude-home/nebi/actions-budget.mjs
@@ -36,7 +36,8 @@ export const monthOf = (now) => `${now.getUTCFullYear()}-${String(now.getUTCMont
 
 /** The pace maths for one moment; `used` and `now` are injected so the result is repeatable. */
 export function computePace({ used, quota = DEFAULT_QUOTA, now = new Date() }) {
-  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate();
+  // Day 0 of next month = this month's last day (day 0 of *this* month would be last month's).
+  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
   const day = now.getUTCDate();
   const reserve = Math.round(quota * RESERVE_FRACTION);
   const spendable = quota - reserve;
diff --git a/tests/actions-budget.test.mjs b/tests/actions-budget.test.mjs
index 43e213a..c97746a 100644
--- a/tests/actions-budget.test.mjs
+++ b/tests/actions-budget.test.mjs
@@ -16,6 +16,21 @@ test('the daily budget never goes negative', () => {
   assert.equal(computePace({ used: 2990, now: at('2026-12-10T00:00:00Z') }).dailyBudget, 0);
 });
 
+test('pacing uses the current month length, so the last day keeps a real budget', () => {
+  // Each case follows a month of a different length, which is what exposed the old off-by-one-month.
+  for (const [iso, days] of [['2026-10-31T12:00:00Z', 31], ['2026-12-06T12:00:00Z', 31], ['2026-12-31T23:59:00Z', 31],
+    ['2027-02-28T12:00:00Z', 28], ['2028-02-29T12:00:00Z', 29], ['2027-03-31T12:00:00Z', 31], ['2027-04-30T12:00:00Z', 30]]) {
+    const p = computePace({ used: 400, now: at(iso) });
+    assert.equal(p.days, days, iso);
+    assert.ok(p.daysLeft >= 1, `${iso}: daysLeft ${p.daysLeft}`);
+    assert.ok(Number.isFinite(p.dailyBudget), `${iso}: dailyBudget ${p.dailyBudget}`);
+    assert.ok(p.paceLine <= p.quota - p.reserve, `${iso}: pace line ${p.paceLine} eats into the reserve`);
+  }
+  const lastDay = computePace({ used: 400, now: at('2026-10-31T12:00:00Z') });
+  assert.deepEqual([lastDay.daysLeft, lastDay.paceLine, lastDay.dailyBudget], [1, 2700, 2300]);
+  assert.equal(computePace({ used: 400, now: at('2026-12-06T12:00:00Z') }).paceLine, Math.round((2700 * 6) / 31));
+});
+
 test('the pace cache holds for 20 minutes, only for its month and quota', () => {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), '[[instructions]]-'));
   const saved = process.env.NEBI_STATE_DIR;

````
