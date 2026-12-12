# Tool A/B gate

Before a new agent-facing tool, wrapper or skill joins nebi-skill, prove it beats what the agent does
without it, in Nebi's real setup. Score output files with code, never the agent's own claim.
`ab.py --help` has the commands; `studies/2026-12-12-kit/` is the worked example, including what the
first version of this rig got wrong (`decision.md`).

## A study

`studies/<date>-<tool>/` holds:

| File | What it is |
|---|---|
| `study.json` | the question, the tool's patterns (`pattern` = any mention, `use_pattern` = a real use), the arms, runs (models, effort, reps), and the keep `rule`. Committed **before** any non-pilot run: `ab.py run` refuses otherwise |
| `prompts.json` | one request per task, as Nebi would type it: vague, Dutch or English, no hints the tool exists to know |
| `make_fixtures.py <data>` | builds `<data>/tasks/<task>/in/` and `<data>/answers.json` |
| `checks.py` | `check(task, out, in, answers) -> [(name, ok)]`; strict values, exact file sets, outputs that still look like the source |
| `make_selftest.py <data>` | plants `pass_*` and `fail_*` outputs per task; `ab.py selftest` must judge all of them right before any run |
| `decision.md` | written after: the verdict, two transcript notes per arm, and where the evidence lives |

Arms: `base` without the tool (`"how": "remove"` with an `env`, e.g. a PATH that hides it, beats `"how": "prompt"`, a forbid line, which also steers agents away from the whole skill), `tool` as Nebi's setup is, `told` with a line saying to use it. Same prompt text otherwise.

## Order of work

1. `ab.py fixtures <study>`, then `ab.py selftest <study>`: fix checks.py until every planted case is judged right.
2. `ab.py run <study> --pilot`: base arm, one rep. If base passes everything, the tasks are too easy: make them messier (real files, bad scans, big batches, vague prompts) until base fails some, unless the question is cost only.
3. Write the rule in `study.json`, commit it, then `ab.py run <study>`: all arms, 3 reps, order shuffled, each run in its own folder outside the repo.
4. `ab.py analyze <study>`, read two transcripts per arm, write `decision.md`, commit `results.json`.
5. When sub-agents (Sonnet) will use the tool, run a Sonnet pass too (`--model claude-sonnet-5-5`): weaker models gain most from tools.

## Verdicts

`KEEP` (beats base by the rule and agents use it unprompted), `ROUTING` (better when told, not found: keep only with a routing fix that passes a re-run), `CUT` (even its best arm stays inside the margins, 95% intervals), `NOT FOUND` (unused, quality untested: run the told arm), `NON-DISCRIMINATING` (base passed everything), `INCONCLUSIVE` (add tasks, not reps), `INVALID` (a run touched answers, checks or other runs). Quality uses `scripts/eval-decide.mjs`; cost uses an exact paired sign-flip test and a task-then-run bootstrap. The task is the unit: 6 tasks allow p = 0.03 at best.

## Not this rig

Clean-room quality of a plugin (no user config): `claude plugin eval`, Anthropic's built-in with/without harness. Its graders are regex, file exists, tool use and an LLM judge, so file-content checks stay here. Containers per trial: Harbor (saved in the register). Description and routing tuning: `claude-home/nebi/run-trigger-evals.mjs`.
