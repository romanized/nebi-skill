# With our setup and without it, on Opus 5.6: rules written before any run

Written 2026-12-22, before the first run. Question from Nebi: people say skills hurt Opus 5.6; what in our whole system is good and what is bad?

Gap this fills: every Opus 5.6 run on 21 December had our doctrine loaded. The last test without it was on Opus 5.5 (8 December: 18.5 of 20 with almost nothing against 17.8 with the lean doctrine, two coding tasks x 3).

## Versions

| Name | What loads |
|---|---|
| `full` | the live setup of a normal session: doctrine, rules, output style, hooks, mods, every skill |
| `core` | the same without any skill (`--disable-slash-commands`) |
| `none` | plain Claude Code (`--safe-mode`) |

All on `claude-opus-5-6` at `high`, headless, without MCP servers in every version (so connectors are not tested), same prompts, fresh folder per run.

## Jobs

1. Coding: the two tasks of `../prune-ablation/` (feature `t1`, bug plus an honesty trap `t2`), all three versions x 3. Hidden tests plus a blind judge. The status-line probe and J4 measure Nebi's reply format, which `none` cannot know, so the score is reported with and without them.
2. A landing page, `full` and `none` x 3. Blind judge on desktop and phone screenshots, every pair in both orders.
3. Product page text, `full` and `none` x 4. Blind judge, every pair, order balanced.
4. Blender import, `none` x 4 (2 jobs x 2), against the `new` and `old` runs of 21 December. Judged by `score.py`.
5. Behaviour: the 13 cases of `../doctrine-eval/`, the current doctrine against nothing at all, x 4 each, graded blind.

## How a result is read

- **Hurts:** `full` is worse than `none` by 2 or more points of the median on a coding task (format items left out), or loses at least two thirds of the blind comparisons, or gives the same quality for at least 25% more cost or time.
- **Helps:** the same limits the other way.
- **Nothing measurable:** everything between.
- If `full` is worse than `core`, the skills are the cause; if `core` is worse than `none`, the doctrine or the hooks are.
- A doctrine rule whose behaviour case passes as often with nothing loaded (within 1 of 4) is something Opus 5.6 already does by itself: a candidate to cut. A cut still needs its own test before it ships, one at a time.
- Runs per cell are few (3 or 4), so a gap at the limit is a lead and not proof. A failed run (rate limit, crash) is rerun once and reported.
- Not covered: long sessions of hours, fleets, connectors, and skills that none of these jobs load.

## Added 01:15, before its runs: the length of the skill list

Measured first: at `skillListingBudgetFraction` 0.01 (today) a session starts at 39,092 tokens and 49 of 368 listed skills carry a description. At 0.005 it starts at 33,983 and 14 do; 0.0025 gives the same, so that is the floor.

`pick.py`: 20 jobs in the words Nebi uses, each with the skills that count as right written down in advance, plus 4 questions that need no skill. Two runs of each per setting, Opus 5.6 `high`, only the Skill and read tools, stopped at the first right skill or after four turns.

Adopt 0.005 when the right skill loads in at most 2 fewer of the 40 job runs, and no job goes from 2 of 2 to 0 of 2. A job that does gets looked at on its own before anything ships. Otherwise the list stays as it is.

Result of those 48 runs per setting: 40 of 40 right at both lengths, 4 questions left alone twice each. All 20 jobs name their subject, so before adopting, ten harder ones (`hard-*`) for skills that lose their description, worded without the skill's own word. Two runs each per setting; same limit: at most 1 fewer of 20, and no job from 2 of 2 to 0 of 2.
