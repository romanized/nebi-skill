# ocr.py: decision record

**Decision: CUT ocr.py (2026-12-12).** This is the gate's own rule, not the verdict table: a tool stays only if it beats the agent without it, and agents never used this one unprompted. Mythos confirmed the call independently (below).

**Rig verdicts.** The rule was pre-registered in study.json and committed in be2ab6e. All 144 scored runs carry that study sha, and the first non-pilot run started 6 seconds after the commit.
- The analyzer as committed in be2ab6e returned `INVALID` on both models: 9 runs were flagged as leaks.
- The analyzer as edited after the runs returns `NON-DISCRIMINATING` for Opus 5.5 and `INCONCLUSIVE` for Sonnet 5.5. The edits are listed under Validity checks, and Mythos judged them legitimate.
- Neither model meets the table's `CUT` row (6). The told-arm cost intervals reach a 19% (Opus) and 12% (Sonnet) saving, past the 10% margin. Opus also stops earlier, at the ceiling row (3).

## Numbers (144 runs: 8 tasks x 3 arms x 3 reps x 2 models)

| | Opus 5.5 | Sonnet 5.5 |
|---|---|---|
| base pass rate | 24/24 | 23/24 |
| tool arm ran ocr.py unprompted (6 positive tasks) | 0/12 (95% 0-24%) | 0/12 (95% 0-24%) |
| tool vs base, quality | -0.1 points | -0.2 points |
| tool vs base, cost, all 8 tasks | x0.97 (x0.84-x1.06), p = 0.77 | x1.01 (x0.92-x1.10), p = 0.66 |
| told arm ran ocr.py (4 tasks carry the hint) | 12/12 | 12/12 |
| told vs base, quality | +0.0 points | -2.6 points (-11.1 to +1.0) |
| told vs base, cost, all 8 tasks | x0.96 (x0.81-x1.08), p = 0.73 | x0.97 (x0.88-x1.07), p = 0.59 |
| told vs base, cost, the 4 hinted tasks (geometric mean) | x0.91 | x0.93 |
| over-fire on negative tasks (tool, told) | 0/6, 0/6 | 0/6, 0/6 |

Across all unprompted runs (tool and base arms, every task), ocr.py ran 0 of 48 times, and the nebi-tools skill was never loaded.

**Cost per hinted task, told vs base:**
- batch of 42 files: x0.55 (Opus) and x0.76 (Sonnet). The tool arm, which never ran ocr.py, shows nearly the same drop (x0.61 and x0.81), mostly from one expensive base run, so this saving is not the tool's.
- phone photos: x0.94 and x0.83.
- contract: x1.23 and x1.11.
- mixed folder: x1.09 and x1.07.

Failures (5 of 144): base 1, tool 2, told 2. Each one is a misread of a supplier, date, total, invoice number or contract clause; none is a crash.

## Why cut instead of adding tasks

- **KEEP is out of reach.** It needs the tool to be found, and more tasks do not change discovery.
- **ROUTING points the other way.** It needs a gain when agents are told to use it. Told agents ran it in all 24 hinted runs and quality was no better. The only hint-specific saving is on phone photos, a few cents a job.
- **More tasks are poor value.** This study cost $81.67 of usage. The best case from more tasks is a ROUTING verdict that still needs a routing fix and another run.
- **Reversible.** The cut comes back from git history (ocr.py last at be2ab6e).

**What stays:** tesseract (with Dutch data), ocrmypdf, pdftotext and pdftoppm, plus agents reading page images themselves. That is what the no-tool runs used. Tally over 24 base Opus runs: tesseract 11, ocrmypdf 7, pdftotext 12, pdftoppm 11, and 23 read a file directly (17 an image, 6 a PDF).

**What cutting loses:**
- the Apple Vision path (ocrmac), which beat tesseract on 7 real Dutch invoices (92.6% vs 88.4% of numbers)
- the per-page confidence and escalate list

No no-tool run used Vision, so "the engines stay" holds for the tools above, not for Vision.

**What keeping would have cost:** a routing row, 34 characters in the always-loaded skill description, a script with tests, and register entries.

## Validity checks

- **Removal:**
  - Base and tool ran from content-addressed kits.
  - The base kit is the live skill minus `tools/ocr` and four text edits (study.json `arms.base.skill_copy`).
  - No base run touched ocr.py (REMOVAL LEAK: none).
- **Leaks:** the committed analyzer flagged 9 runs; each command was read by hand.
  - 4 walked up inside the live skill folder (`cd .../nebi-tools/tools/ocr; ls ../..`), marker `../..`. All told arm, Sonnet: t4_mixed rep 3, t2_contract reps 1 and 2, t5_photos rep 1.
  - 2 pointed from their own tmp subfolder back to their own input folder, marker `../..`. Sonnet t1_batch tool rep 2 and t4_mixed base rep 1.
  - 3 saw a parallel run's id in `ps`/`pgrep` output, marker sibling id in a result: Sonnet t1_batch base rep 3, Opus t1_batch base rep 1, Sonnet t1_batch tool rep 3. None of those outputs showed the hint or ocr.py, and no later command named another run.

  ab.py now flags a sibling id only when the agent sends it, and drops the bare `../..` marker. Planted cases: 7/7. The blind spot this leaves is in the README.
- **Shared /tmp:**
  - 4 concurrent pairs, 7 distinct runs, used the same `/tmp` path. All passed, and no failed run shared a path with a concurrent run.
  - Across time, 27 fixed `/tmp` names were reused between runs, one of them by 11 base and tool runs. Mythos found none shared between a told run on a hinted task and a base run, so the comparison is not biased. /tmp was not otherwise clean.
- **Analyzer crash:** a stream event with `message` as a plain string crashed the first analysis. Fixed; it touches no scoring.
- **Use undercount:** told runs that called `$P $O` (python and ocr.py in shell variables) were counted as looked up, not ran (Opus 10/12, Sonnet 7/12). ab.py now expands variables set earlier in the same command, and planted cases pass 6/6. This cannot change a verdict, because the tool arm stays 0/24: ocr.py never appeared in those runs.

## Transcript notes (two per arm)

- **Base, Opus t1_batch rep 1:** rendered pages with pdftoppm, ran tesseract on scans, read every photo as an image, then built the CSV itself.
- **Base, Opus t2_contract rep 1:** pdftotext found no text layer, so it rendered pages, ran `tesseract -l nld+eng`, grepped for the clause and confirmed it on the page image.
- **Tool, Opus t1_batch rep 1:** the same route as base (pdftoppm, tesseract in parallel, page images). nebi-tools was never loaded.
- **Tool, Sonnet t5_photos rep 1:** read the 7 photos as images and summed the totals in Python. No OCR at all.
- **Told, Opus t1_batch rep 1:** ran `ocr.py --help` and then ocr.py on the folder, read its text per file, then rendered the hardest scans as images to check totals, the same reading base did anyway.
- **Told, Sonnet t2_contract rep 1 (failed):** ran ocr.py on the scan, grepped its text for the penalty clause and checked the page as an image. Its answer did not match the label.

## Mythos final check

`claude-mythos-5-2`, effort high, read-only, $3.40. The full JSON verdict is in `~/.agents/nebi/tool-ab/2026-12-12-ocr/analysis/`.
- **Decision:** CUT, high confidence, as an owner-rule decision, not as table row 6.
- **Analyzer changes:** legitimate. Without them the outcome is INVALID and a re-run, and the variable expansion only raises the told arm's count.
- **Required edits:** this header, the leak split, the hinted-task cost figure, the costs and loses wording, the run count, the tally and the transcript notes. Plus the README rule that an unresolved, unfound tool does not ship. All of these are applied here.

## Evidence

- `results.json` here (scores only; no document content).
- Private fixtures and labels: `~/.agents/nebi/tool-ab/2026-12-12-ocr/private/` (never committed).
- The run transcripts (`~/.agents/nebi/jobs/dee362ec/`, `pilot0-runs/`, `~/.agents/nebi/tool-ab-runs/`) held invoice text and were deleted after this record was committed.
