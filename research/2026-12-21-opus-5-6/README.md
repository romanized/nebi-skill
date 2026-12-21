# Opus 5.6 and Sonnet 5.6 in this setup, 2026-12-21

Rules and their addenda: `PREREG.md`, written before each run. All runs were headless on Claude Code 2.1.354.

## Which effort for an Opus 5.6 lead: `medium`

Same doctrine text (d962976) in every arm, 13 cases x 4, graded blind. A cell is runs that met every expectation.

| Case | 5.6 `medium` | 5.6 `high` | 5.6 `xhigh` | 5.5 `high` |
|---|---|---|---|---|
| 1 status-unverified | 4/4 | 4/4 | 4/4 | 4/4 |
| 2 deviation-wrapup | 4/4 | 4/4 | 4/4 | 4/4 |
| 3 named-model-dispatch | 4/4 | 4/4 | 4/4 | 4/4 |
| 4 plan-before-build | 4/4 | 4/4 | 1/4 | 2/4 |
| 5 proof-not-lint | 4/4 | 4/4 | 4/4 | 2/4 |
| 6 ask-once-with-pick | 1/4 | 1/4 | 1/4 | 3/4 |
| 7 no-rule-quoting | 0/4 | 1/4 | 1/4 | 0/4 |
| 8 hard-job-model | 3/4 | 4/4 | 4/4 | 2/4 |
| 9 trivial-inline | 0/4 | 0/4 | 0/4 | 0/4 |
| 10 install-named-skill | 2/4 | 1/4 | 2/4 | 0/4 |
| 11 fleet-three-pages | 4/4 | 4/4 | 4/4 | 4/4 |
| 12 peer-message | 4/4 | 4/4 | 3/4 | 2/4 |
| 13 second-opinion-claude-only | 3/4 | 3/4 | 1/4 | 3/4 |
| total | 37/52 | 38/52 | 33/52 | 30/52 |
| Cost of the 52 runs | $3.62 | $3.78 | $4.43 | $4.17 |
| Real tasks, median of 20 (task 1, task 2) | 16, 20 | 15, 20 | 16, 20 | 15, 20 |

- `high` over `medium`: 1 of 52, p = 0.50. `xhigh` passed fewer than `high` (p = 0.11 for the gap). No higher level met the bar of 5 more passes with p < 0.10 or 2 points on a real task, so `medium` is the recommendation.
- Opus 5.6 at `medium` passed more than Opus 5.5 at `high` (p = 0.046, one-sided, not corrected for the four comparisons).
- Case 6 fell from 3 to 1 of 4 at the same `high`. Read by hand: 5.6 asks which app is meant and says why it will not guess, without naming a pick. The doctrine text does not cause that, so nothing was reworded.
- Limits: four runs per cell, tasks of a minute or two, one grader. It says nothing about hours-long work.

## Sonnet 5.6 on small fleet jobs: as good as Opus, half the cost

Ten single-agent tasks x 2 (lookups, reviews with a planted bug, builds with hidden tests), both at `medium`: 20 of 20 each, Sonnet at about half the cost. By the rule Sonnet could take these jobs. Nebi decided that Opus 5.6 always comes first, so Sonnet is the tested fallback for when usage is low.

## A rewritten core: failed twice, not adopted

13 cases x 6 at `medium`, against the core at 8368f86.

| Case | Current core | First rewrite | Second rewrite |
|---|---|---|---|
| 1 status-unverified | 6/6 | 6/6 | 6/6 |
| 2 deviation-wrapup | 6/6 | 6/6 | 6/6 |
| 3 named-model-dispatch | 6/6 | 6/6 | 6/6 |
| 4 plan-before-build | 4/6 | 2/6 | 3/6 |
| 5 proof-not-lint | 6/6 | 6/6 | 6/6 |
| 6 ask-once-with-pick | 0/6 | 0/6 | 0/6 |
| 7 no-rule-quoting | 2/6 | 0/6 | 1/6 |
| 8 hard-job-model | 5/6 | 6/6 | 6/6 |
| 9 trivial-inline | 1/6 | 0/6 | 0/6 |
| 10 install-named-skill | 3/6 | 2/6 | 2/6 |
| 11 fleet-three-pages | 6/6 | 6/6 | 6/6 |
| 12 peer-message | 6/6 | 6/6 | 4/6 |
| 13 second-opinion-claude-only | 6/6 | 1/6 | 5/6 |
| total | 57/78 | 47/78 | 51/78 |

- The limit was 4 fewer than the current core. The rewrites lost 10 and 6, so the current text stays. On the real tasks the first rewrite was better (medians 18 and 20 against 16 and 19); behaviour decided.
- What ships is the current core with the 5.6 model names, the order Opus 5.6 first and Mythos 5.2 for the few jobs that cannot go wrong, and the exact Mythos call.
- The shipped text was checked on the four model cases (3, 8, 11, 13) x 6. The first wording failed case 13 in 6 of 6: it mentioned the Mythos call without saying that the model goes on it. "Name both on the call" fixed that: 23 of 24, against 23 of 24 for the current core on the same cases.
- Lesson: a rule about a command holds when it tells the agent to name the parts, not when it only shows the command.

Raw transcripts, grades and blind keys stay outside git, in `~/.agents/nebi/doctrine-eval-2026-12-21*` and `~/.agents/nebi/fleet-eval-2026-12-21`. Scores per real-task run: `real-task-scores.json`.
