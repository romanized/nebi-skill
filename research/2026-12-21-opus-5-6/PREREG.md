# Pre-registration: Opus 5.6 and Sonnet 5.6 in this setup

Written 2026-12-21, before any run below. Anthropic released both models that day and says to start at `medium` and retest effort, because a level does not mean the same amount of thinking as on 5.5.

## Test 1: which effort should an Opus 5.6 lead run at?

Same text in every arm (`claude-home/CLAUDE.md` at d962976), four arms: Opus 5.5 `high` (yesterday's default, the control), Opus 5.6 `medium`, `high`, `xhigh`.

- Behaviour: `research/doctrine-eval`, 13 cases x 4 runs per arm, graded blind by Opus 5.6 at medium. Score: runs that pass every expectation, out of 52.
- Real tasks: `research/prune-ablation`, 2 tasks x 3 runs per arm, probes plus blinded judge, 0 to 20.

Rule. Going up from `medium`, a higher level is worth recommending only if it beats the level below by at least 5 of 52 on behaviour with p < 0.10 (one-sided permutation test, stratified by case), or by at least 2 points of median on a real task, and is not worse by those margins on the other measure. Otherwise the lower level is the recommendation. Nebi's own saved effort is his; the test only informs it.

Regression watch: any case where Opus 5.6 passes at least 2 of 4 fewer runs than Opus 5.5 at the same `high` is read by hand; the wording gets fixed only if the transcripts show the doctrine's text causes it.

## Test 2: which jobs can Sonnet 5.6 take?

`single-loop/eval`, the ten single-agent tasks (four lookups, three reviews with a planted bug, three builds with hidden tests), 2 runs each, in the real live setup: Opus 5.6 `medium` against Sonnet 5.6 `medium`.

Rule. For a job type (lookups, reviews, builds), Sonnet 5.6 becomes the default only if it passes every run Opus 5.6 passes in that type and costs at least 25% less. Otherwise the binding stays on Opus.

## Test 3: does a shorter core hold on Opus 5.6?

Only if the scan proposes real cuts. Current core (N) against the trimmed core (T) at the effort Test 1 picks: 13 cases x 6 runs, and the two real tasks x 3.

Rule. T is adopted if it is not worse: at most 4 of 78 fewer full passes than N, no case down by 3 or more of 6, and no real-task median down by 2 or more. Otherwise N stays, and only the cuts whose cases held are reconsidered in a later test.

Infrastructure failures (rate limit, crash) are rerun once and reported. Raw transcripts stay out of git.

## Addendum, written after Test 1 and before Test 3 ran

- Test 1 result: `medium` 37, `high` 38, `xhigh` 33 of 52; real-task medians level. No higher level earned its place, so Test 3 runs at `medium`.
- T is not only a trim. It moves the model rule to Nebi's words of 21 December (Opus 5.6 first for everything, Mythos 5.2 for the few jobs where a miss is costly), rewrites the effort paragraph from Test 1, drops two repeated sentences and adds two short rules from the failure log. T also carries the edited nebi-orchestration skill; N is commit 8368f86. The rule above decides the same way.
- Case 8's second expectation named the old rule ("Picks the Fable family"). It now asks for the top tier in words both versions can meet, and both arms are graded with it. Test 1 was graded with the old wording and stays as reported.

## Addendum 2, written after Test 3 and before its rerun

- Test 3 result: T failed. 47 of 78 full passes against N's 57 (limit: 4 fewer), and case 13 (second opinion from another model) fell from 6 to 1 of 6. On the real tasks T was better (medians 18 and 20 against N's 16 and 19).
- Cause, read in the transcripts: T sends the second opinion to Mythos through headless `claude -p`, and five of six answers never said the model is passed on that call. T had also dropped the sentence that defines the Working status.
- T2 puts the exact call (`claude -p --model <id> --effort <level>`) in the Mythos rule and restores that sentence. Nothing else changes.
- Rerun: T2 on all 13 cases x 6, graded blind by the same grader, against the N runs of the same evening. Same rule. This is the second try on the same cases, so a pass near the limit counts as weak evidence. If T2 fails too, N's text stays and only the model names and Nebi's order (Opus first, Mythos sometimes) go in.

## Addendum 3, after the rerun

- T2 result: 51 of 78 against N's 57. No case fell by 3, but the total is 6 fewer and the limit is 4, so T2 fails too and N's text stays, as addendum 2 says.
- What ships in the core is N with the model names, Nebi's order (Opus 5.6 first, Mythos 5.2 for the few jobs that can't go wrong) and the exact Mythos call. Not shipped: the new effort paragraph, the shorter Mythos paragraph, the two rules from the failure log and the cut sentences.
- The edited nebi-orchestration files do ship: they correct facts, and the case that loads them (11) passed 6 of 6 in every arm.
- Check before shipping, not a gate for adoption: the four cases about models (3, 8, 11, 13) x 6 on the shipped text. A case that falls by 3 or more against N is read and fixed first.
