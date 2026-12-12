# Tool A/B gate

Before a new agent-facing tool, wrapper or skill joins nebi-skill, prove it beats what Opus does without it.
This rig runs the same real tasks with the tool allowed and with it forbidden, and scores the output
files only (never the agent's own claim). It killed most of `kit` on 2026-12-12: 12/12 pass in both
arms, 7% more cost with the tool, and agents used it in 1 of 12 runs (`results-2026-12-12-kit.json`).

| File | What it is |
|---|---|
| `make_fixtures.py` | builds `tasks/<task>/in/` and `answers.json` (run with the nebi venv Python) |
| `prompts.json` | one plain request per task, as Nebi would type it |
| `constraint.txt`, `told.txt` | appended in the base arm (forbid the tool) and the told arm (use it); edit both per tool |
| `[MODEL=…] run_one.sh <task> <tool\|base\|told> <rep>` | one headless run (Opus by default) in a fresh `runs/` folder, logged as stream-json |
| `check.py` | scores every run, adds cost, time, turns and whether the tool was used; writes `results.json` |

Run (about $0.55 a run with Opus at medium effort):

```
python=~/.agents/nebi/venv/bin/python; $python make_fixtures.py
for t in $(python3 -c "import json;print(*json.load(open('prompts.json')))"); do for a in tool base told; do for r in 1 2 3; do echo "$t $a $r"; done; done; done | xargs -P 4 -L 1 ./run_one.sh
$python check.py
```

## Rules for a fair test

Lessons from the first run (2026-12-12), where the method was right but the test was thin:

1. **Write the keep rule before the runs**, in `decision.md` next to the results: what the tool's arm must beat, by how much, on what. Judge against it afterwards, not against the numbers you happen to see.
2. **Tasks must be hard enough to separate the arms.** If both arms pass every check, the test only measured cost: add harder or messier tasks (real files, bad scans, large batches, vague prompts) until the base arm fails some.
3. **At least 3 runs per task and arm.** Report pass rate and pass^k (passes every time), and treat a cost gap under about 10% as noise.
4. **Test the model that will use it.** Run an Opus arm and a Sonnet arm when sub-agents or scouts are the users (`MODEL=claude-sonnet-5-5 ./run_one.sh ...`); weaker models gain most from tools.
5. **Separate "is it good" from "is it found".** Add a third arm that is told to use the tool. Good-but-unfound is a routing problem; not-good-even-when-told is a cut.
6. **Installs get their own arm.** To credit an engine or dependency, run an arm without it (a PATH that hides it) instead of inferring from use.
7. **Read a few transcripts of each arm** for why it won or lost; the numbers say what, the transcripts say why.

Keep the tool only if it clears the rule you wrote first, and agents pick it up without being told (or the routing fix is cheap and proven). Change the tasks, answers and checks for the tool under test; keep the rules.
`tasks/`, `runs/` and `results.json` are generated: do not commit them.
