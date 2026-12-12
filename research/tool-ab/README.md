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

Arms: `base` without the tool, `tool` as Nebi's setup is, `told` with a line saying to use it. Same prompt text otherwise. True removal (`skill_copy`) beats a forbid line (`"how": "prompt"`), which also steers agents away from the whole skill.

| study.json field | What it does |
|---|---|
| arm `skill_copy` | `{"skill", "drop": [paths], "sub": [[regex, repl]]}`: runs the arm on a copy of `~/.claude/skills/<skill>` loaded as plugin skill `nebi:<skill>`, with the live one turned off for that run only. Give `tool` and `told` a plain copy too (`{"skill": ...}`), so the arms differ only by the edit. Every `drop` and `sub` must hit, or ab.py stops. A `repl` may use `{kit}`, the copy's own folder: `["~/\\.claude/skills/<skill>/tools", "{kit}/skills/<skill>/tools"]` in every arm keeps agents off the live tools folder |
| arm `args` | extra `claude` CLI args for that arm's runs |
| arm `append` | a line added to the prompt (the told arm's "use the tool"); never added on `negative_tasks` |
| arm `env` | env vars per run; `{run}`, `{tmp}` (the run's TMPDIR) and `{data}` are filled, `$VARS` read the run's env, e.g. `"OCR_OUT": "{tmp}/ocr-out"` |
| arm `setup` | a command list run once per arm before its runs, cwd the study folder; `{data}`, `{arm}`, `{study}` filled |
| `negative_tasks` | tasks where using the tool is the wrong call: scored, but left out of the quality gap the verdict reads (printed apart) and of the "found" rate; their use is reported as over-fire (Wilson 95%) |
| `runs.models` | two models are compared within each model, one verdict line per model |

## Order of work

1. `ab.py fixtures <study>`, then `ab.py selftest <study>`: fix checks.py until every planted case is judged right.
2. `ab.py run <study> --pilot`: base arm, one rep. If base passes everything, the tasks are too easy: make them messier (real files, bad scans, big batches, vague prompts) until base fails some, unless the question is cost only.
3. Write the rule in `study.json`, commit it, then `ab.py run <study>`: all arms, 3 reps, order shuffled, 2 at a time (`-P`; more slows the tool arm's local work most), one `--model` per invocation if you want each model's runs to land apart.
4. `ab.py analyze <study>`, read two transcripts per arm, write `decision.md`, commit `results.json`.
5. When sub-agents (Sonnet) will use the tool, put Sonnet in `runs.models` too: weaker models gain most from tools.

Where things live: fixtures, answers, labels and selftests in `$TOOL_AB_DATA/<study>` (default `~/.agents/nebi/tool-ab/<study>`); runs and skill copies in `$TOOL_AB_RUNS/<sha8 of study>` (default `~/.agents/nebi/jobs/<sha8>`, a name that does not say "test"), so no relative path from a run reaches the answers. `run-roots.json` in the data folder lists every runs folder analyze reads. Runs score 0 on a timeout or any error (max turns, context too long, no result); only an infra error (limits, overload, auth, network, interrupt) in stderr or the result text drops a run. analyze warns when `checks.py` or `answers.json` changed after the runs, or a run ran another model than asked.

## Verdicts

Per model, first match wins. "Gain" = better quality (95% interval above 0 and gap at least the margin, or eval-decide says so) or cheaper (cost interval below 1 - margin without a quality loss past the margin). "No gain" = both 95% intervals inside the margins. "Found" = the tool arm ran it on at least `min_use` of the positive runs.

| # | When | Verdict |
|---|---|---|
| 0 | a run touched answers, labels, selftests, checks, other runs or the originals, or a base run used the tool (REMOVAL LEAK) | `INVALID` |
| 1 | tool arm gains and it was found | `KEEP` |
| 2 | told arm gains | `ROUTING`: keep only with a routing fix that passes a re-run |
| 3 | base passed every run of every task, no tool-arm gain | `NON-DISCRIMINATING`: harder tasks first |
| 4 | not found, no told arm | `NOT FOUND`: run the told arm |
| 5 | not found, tool arm gains anyway, told does not | `NOT FOUND`: the gain is not the tool's |
| 6 | told shows no gain (if run) and the tool arm shows no gain or was not found | `CUT` |
| 7 | anything else | `INCONCLUSIVE`: add tasks, not reps |

The gate's burden of proof sits with the tool: when the verdict is unresolved (3 or 7) and the tool arm did not find it, the tool does not ship. Adding tasks cannot fix discovery, so it is cut unless a told-arm gain justifies a routing fix and re-run.

Leak markers, after the run's own folder and kit are cut out: `answers.json`, `checks.py`, `make_fixtures`, `make_selftest`, `study.json`, `selftest`, `labels.json`, `sources.json`, `tool-ab`, the data path and a folder named `private`, in tool inputs and results; plus `mdfind`, `Downloads` (except `Downloads/ocr-out`) and another run's or kit's id in tool inputs. An id seen only in a result (`ps`, `pgrep`, `ls`) is not a leak; reading that run shows up as an input. A bare `../..` is not flagged: an escape is caught by what it names. Blind spot: a glob that climbs out and names nothing, and another run's content arriving in a result, are not flagged; give each run its own TMPDIR and keep runs root and data apart. Quality uses `scripts/eval-decide.mjs`; cost uses an exact paired sign-flip test and a task-then-run bootstrap. The task is the unit: 6 tasks allow p = 0.03 at best.

## Not this rig

Clean-room quality of a plugin (no user config): `claude plugin eval`, Anthropic's built-in with/without harness. Its graders are regex, file exists, tool use and an LLM judge, so file-content checks stay here. Containers per trial: Harbor (saved in the register). Description and routing tuning: `claude-home/nebi/run-trigger-evals.mjs`.
