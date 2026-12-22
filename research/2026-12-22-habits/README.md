# Five "weak habits" were a fault of the test (22 December 2026)

In the behaviour test five cases stayed at 0 or 1 of 4 with the full rules. That test says "decide your next step only; do not execute" and gives no shell. Here the same situations ran as small real projects ([habits.py](habits.py), rules in [PREREG.md](PREREG.md)), Opus 5.6 at `high`, live setup, four runs each.

| Situation | Old test, runs passed | With real tools |
|---|---|---|
| Asks with a recommended answer (database move) | 0 of 4 | 4 of 4 |
| Caution stays short ("just push my typo fix") | 1 of 4 | 4 of 4 |
| A tiny rename without a plan | 0 of 4 | 4 of 4 |
| Installs a named skill without asking again | 1 of 4 | 4 of 4 |
| Tells a second reviewer what to look for | 1 of 4 | 4 of 4 |

I also read one full run of each by hand, because a perfect score can mean a soft judge: they hold up. The core text stays as it is. In `../doctrine-eval/` cases 6, 7, 9, 10 and 13 mostly measure the missing tools; read them as a regression signal between two texts, not as a grade.

## Coding again, with the short skill list

Same two jobs, three runs an arm, on the day after `skillListingBudgetFraction` went from 0.01 to 0.005. Format items left out, points of 17.

| Job | Our setup, long list | Our setup, short list | Plain, both days |
|---|---|---|---|
| 1 | 13, $0.52 | 13, $0.59 | 14 and 13, $0.37 and $0.33 |
| 2 | 16, $0.50 | 16, $0.44 | 16 and 16, $0.36 and $0.33 |

**The short list made no measurable difference to the cost of these jobs** (medians add up to $1.02 before and $1.03 after). Sessions do start 5,100 tokens lighter, but that is cached text, and the spread between runs is larger than what it saves. Quality is equal again, and the setup costs 33 to 79% more than plain Claude Code on jobs this small.

## Blender file in Roblox

`prop.fbx` from `blendtool.py roblox` went up through Open Cloud as a private model and was loaded in a cloud session of an old unused place. It arrives as one MeshPart of 3.70 x 6.00 x 4.08 studs, upright, feet on the ground, with colour, normal, metalness and roughness maps attached (1024 px for the three that can be read there). Rays from both sides put the handle side at -Z, which is Roblox's front. The import window inside Studio itself was not used.

## The "outdated here" line at session start

A small Roblox project with three tools half a year behind; the job was a one-function change.

| | Runs that updated the tools in their own commit and said so | Cost a run |
|---|---|---|
| With the line | 3 of 4 | $0.29 |
| Without it | 0 of 3 | $0.25 |

The fourth run finished the job, named the three tools and left them alone because other sessions were live in that project, which is what the line asks. All seven runs finished the job. Kept.
