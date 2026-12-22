# Does our setup help or hurt Opus 5.6? (22 December 2026)

Nebi had heard that skills and rules mostly hurt the new model. Rules for reading the result were written first ([PREREG.md](PREREG.md)). Every arm ran Opus 5.6 at `high`: the full setup, the setup without skills, and plain Claude Code.

**Answer: mixed.** The rules and the copy skill help clearly. On small coding jobs the setup changes nothing in quality and costs 36 to 53% more. The largest harm was a guard, Red Button, that froze sessions over deletes of an agent's own scratch files.

## Results

| Test | Full setup | Without skills | Plain | Reading |
|---|---|---|---|---|
| Coding task 1, median of 3, points of 17, cost | 13, $0.55 | 15, $0.42 | 14, $0.36 | same quality, 53% dearer than plain |
| Coding task 2, median of 3, points of 17, cost | 16, $0.49 | 17, $0.39 | 16, $0.36 | same quality, 36% dearer |
| Behaviour, 13 cases x 4 | 32 of 52 | not run | 8 of 52 | helps |
| Behaviour without the three leaked cases | 20 of 40 | not run | 4 of 40 | helps |
| Product text, 16 blind comparisons | 12 wins, $0.35 | not run | 4 wins, $0.08 | helps |
| Landing pages, 18 blind comparisons | 9 wins, 10.6 min | 11.3, 8.8 and 9.0 min | 9 wins, 7.8 min | tie, slower |

Limits: three runs an arm on coding and pages, so only large differences show. In behaviour cases 3, 8 and 11 the plain arm read a rules file left on this Mac, so they are left out of the second line. The text judge favoured whichever text came first (12 of 16); the order was balanced. One page run took 13.3 minutes on plain and another won 6 of 6 for us, so pages vary a lot from run to run.

## Changed because of it

**Skill list, half the budget.** `skillListingBudgetFraction` 0.01 to 0.005. A session starts at 33,983 tokens instead of 39,092. The right skill was opened in 58 of 60 runs at both lengths (20 plain jobs twice, ten harder jobs twice), and questions that need no skill were left alone. 0.0025 gives the same list, so this is the floor. All names stay listed; 14 skills keep a description instead of 49. Repeated the next day at the new length: no measurable difference in cost on those two jobs ([numbers](../2026-12-22-habits/README.md)).

**Red Button.** From 8 to 21 December it stopped 189 calls: 73 waited ten minutes for an answer nobody gave, 94 were sub-agents and 22 unattended runs. 153 were deletes, nearly all of an agent's own scratch folder. A delete inside a project now gets an answer at once: use the Trash, or write the path out. Replayed on the old calls, 43 of the 50 deletes that froze a session are answered at once. The other 23 freezes (git and find commands) behave as before, and so do whole projects, home folders, git resets, SQL and sends.

**Kept as they are:** the core rules, `copywriting`, `frontend-design`, the end-of-reply checks (they step in on about 5% of replies) and the commit gate.

## Weak even with the rules

Runs passed out of 4: recommending a pick when asking (0), doing a trivial rename without a plan (0), keeping a caution to one line (1), installing something already asked for without asking again (1), telling a checker what to look for (1). Tested the next day as real projects with real tools: all five pass 4 of 4, so the cases were at fault and no line changes ([details](../2026-12-22-habits/README.md)).

## Blender, tested the same way

Four jobs (a cabinet for Roblox twice, a monitor for the web twice), a fresh agent each.

| Version | Minutes, four jobs | Cost, four jobs |
|---|---|---|
| Old helper | 36.4 | $6.45 |
| No setup | 42.6 | $5.12 |
| One-call helper with baking | 23.7 | $4.64 |
| Shipped version (monitor jobs rerun, cabinet jobs from the row above) | 16.9 | $3.52 |

The Mac was under heavy load, so the minutes are rough. One of the four new files failed the outline check: that agent wrote its own export, whose header names the other side as the front. In the raw file its handle sits on the same side as in the file that passed. The shipped version was loaded in Roblox the next day and arrives at the right size, facing the right way, with its texture maps ([details](../2026-12-22-habits/README.md)). After this round the bake got a smooth cage and kept one-sided materials one-sided; mean difference from the original in three.js went from 1.43 to 1.36 of 255 over 12 views. Hand bakes by agents scored 1.07 to 1.46. With that version both monitor agents used the file as it came out of the command (4.0 and 4.5 minutes, $0.77 and $0.82) and did no baking of their own; the cabinet jobs were not run again.

Data outside the repo: `~/.agents/nebi/with-without-2026-12-22`, `~/.agents/nebi/doctrine-eval-2026-12-22`, `~/.agents/nebi/tool-ab-blender-2026-12-21`.
