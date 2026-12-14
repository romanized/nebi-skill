# hillclimb-checklist: decision record

**Verdict (2026-12-14): stopped at the pilot. NON-DISCRIMINATING and not reached. The nebi-hillclimb edit is not adopted.**

The question was whether pstack's benchmark checklist and its "explain the number before you trust it" principle (pstack 0.15.51), added to nebi-hillclimb's "Prove the gain" step, help agents judge a speed claim. The study did not run its tool arm, because the pilot settled it without one.

## What the pilot showed

| | Result |
|---|---|
| Base arm, no edit (Opus 5.5, medium, 2 pilots of 8 tasks) | 15 of 16 right. All six planted flaws were named (fast errors counted as fast runs, a cache warm on one side only, skipped work, noise as large as the gap, debug vs release builds, a gain past the changed part's share). Both clean controls got B in pilot 1. The one miss, c_json in pilot 2, was a fixture bug that the agent correctly caught: two JSON encoders cannot give identical raw body hashes. The fixture now hashes the parsed body. |
| nebi-hillclimb loaded | 0 of 16 runs, although the skill was listed in every run. "Is B faster, can we ship?" does not match its description, which is about making something faster, not judging a claim. |
| Cost | $8.85 for 16 runs, about $0.55 each. |

Two reasons to stop:

1. **Nothing to gain.** Base was already at the ceiling, so the edit could not make it more right. A full run of 48 more runs (about $26) would end NON-DISCRIMINATING.
2. **The edit never reaches the agent.** It sits inside a skill that does not load on these prompts. A tool arm would almost certainly read no more of it than base did.

## What would change the answer

Each option changes the question, so none was run:
- weaker models, with Sonnet in `runs.models`
- a trigger clause in the tool arm's description, which then tests description plus text
- a "load nebi-hillclimb" line in both arms, which then tests the text when it is loaded rather than Nebi's real setup

Run one only if a session is caught trusting a bad benchmark number. Then turn that session into a task and rerun this study with it.

## Reuse

The harness stays for the next perf-judgement question:
- `make_fixtures.py` builds the eight seeded benchmark folders.
- `checks.py` scores a verdict and its reason.
- `make_selftest.py` checks the checker; it passes 69 of 69 planted cases.

Raw evidence:
- Pilot runs: `~/.agents/nebi/jobs/3f5da197`
- Fixtures and answers: `~/.agents/nebi/tool-ab/2026-12-14-hillclimb-checklist`

The `rule` in `study.json` was never written, because no tool run took place.
