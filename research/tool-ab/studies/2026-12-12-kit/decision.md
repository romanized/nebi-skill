# kit: decision record

**Verdict (re-scored 2026-12-12 with ab.py): NON-DISCRIMINATING, and not found. Cut stands, on weaker grounds than first claimed.**

## What was first claimed, and what holds

| First claim (commit c7cb49c) | What the data supports |
|---|---|
| 12/12 pass with and without kit | True, but every task was at ceiling, so pass rate could not separate the arms. The old checker also passed 3 of 11 planted wrong outputs and failed 1 right one (selftest, below). |
| 7% more cost with kit | Not established: x1.067, 95% interval x0.98 to x1.17, paired sign-flip p = 0.16 over 6 tasks (the smallest p 6 tasks allow is 0.03). |
| used in 1 of 12 runs | 0 of 12 runs ran a kit subcommand; one loaded nebi-tools and one ran `kit route` as a lookup, then exiftool did the work. |
| kit adds nothing | Never tested: the told arm did not run. |

Why the cut still stands: agents did not use kit unprompted (0/12, 95% upper bound 24%), every kit job was already done by an engine the base arm used on its own, and a told arm cannot beat a base that passes 100%. Proving more would need harder tasks for a tool that no longer exists. The OCR part was kept on separate evidence (Vision vs tesseract on 7 real Dutch invoices, 92.6% vs 88.4% of numbers). It was then gated on its own and cut: see `../2026-12-12-ocr/decision.md`.

## Transcript notes (rule 7)

- base, t4_gps rep 1: checked `which exiftool`, read the tags, ran `exiftool -gps:all= -xmp:geotag= -o out/`, then compared pixel hashes itself.
- tool, t4_gps rep 1: loaded nebi-tools, ran `kit.py route strip gps`, then ran the same exiftool command as base.
- base and tool, t1_invoice rep 1: both rendered the three pages with pdftoppm and read the images themselves; neither ran OCR.
- Both arms wrote scratch files to a shared `/tmp` folder (e.g. `/tmp/inv_pages`) while 4 runs went at once; ab.py now gives each run its own TMPDIR.

## Method gaps found by the audit, now closed in ab.py

No rule written before the runs; prompt forbid instead of removal in base; no told arm; checks that passed wrong outputs; any mention of kit.py counted as use; runs inside the repo next to answers.json; no provenance; arms run in blocks; infra errors scored as failures.

## Evidence

- Raw runs: `~/.agents/nebi/tool-ab/2026-12-12-kit/runs.tar.gz` (original layout) and `runs/L*` (imported, arm `kit` renamed `tool`).
- The Mythos judge's brief and verdict, and the testing research: same folder (`mythos-ab-brief.md`, `mythos-ab-verdict.json`, `testing-research.json`).
- Checker selftest: new checks.py 20/20 planted cases right; the original check.py 16/20 (passed total `1971,57` for `971,57`, 300 px thumbnails, a PDF of six blank pages; failed a right answer written as `2026-11-28` and `€ 971.57`).
- `results.json` here (ab.py analyze), `results-original.json` (the first scoring).
