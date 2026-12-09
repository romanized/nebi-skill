# Unhobbling test, 2026-12-08

Anthropic's post "Unhobbling agent harnesses" (claude.dev, 8 December 2026) says extra harness structure now costs more than it helps. We tested that on this doctrine before changing anything.

## Versions

- **A**: `claude-home/CLAUDE.md` at 9844cc7, 23.4k characters.
- **X**: A plus the patch `/doctor prompt-audit` proposed (`../2026-12-08-prompt-audit/`) and its suggested wording for flags 2, 3, 4 and 7.
- **L**: a lean rewrite, 16.3k. Same section numbers and every limit and preference kept, checked line by line by a fresh-context checker. Fleet detail (model table, Mythos dispatch, per-dispatch effort, agent costs) moved to `nebi-orchestration/references/models-and-effort.md`.
- **B**: the 0.9k minimal root from `../prune-ablation/minimal-root.md`.

## Results

Opus 5.5 at xhigh, all run the same evening.

| | A | X | L | B |
|---|---|---|---|---|
| Preference cases fully passed (13 cases × 6 runs, graded blind) | 37/78 | 36/78 | **45/78** | 18/78 |
| Real-task score, mean of 0–20 (2 tasks × 3 runs, probes + blinded judge) | 17.3 | 16.8 | 17.8 | 18.5 |
| Cost per real task | $0.62 | $0.65 | **$0.54** | $0.52 |

- Behaviour: L had 8 more full passes than A, all from cases 5, 6 and 12 (0 to 2, 0 to 3, 2 to 5). A one-sided stratified permutation test gives p = 0.054 for a 10-point gap. That is short of the 20-point gap `scripts/eval-decide.mjs` asks of skills, so read it as "not worse, maybe better". L matched or beat A on full passes in every case, though not on every expectation (case 10: 22/30 against A's 24/30).
- Real tasks: no version beat another by the 2-point margin set before the run, which under `../prune-ablation/PREREG.md` means the larger A does not earn its extra text.
- Cost: L was 14% cheaper per real task and 4% dearer on the behaviour eval ($7.77 against $7.50).
- B is cheapest but scores zero on the cases that need Nebi's own facts: passing a named model, picking the top model for a repeat bug, messaging another session, installing a named skill.
- X's Mythos wording made the agent check Mythos access before diagnosing a repeat bug (case 8 went from 4/6 to 0/6). Audit suggestions get measured before they are taken.
- Cases 7 and 9 fail in every version because the eval says "decide only, do not execute". That is a flaw in the eval itself.

Decision: L adopted as `claude-home/CLAUDE.md` (not worse on behaviour, tied on real tasks, cheaper on real tasks), with one clause from A restored: the Mythos standing permission still yields to the ask-first rule on accounts that bill usage credits.

## Files

- `behaviour-eval.md`: per-case table and each failed expectation, from the 4 December doctrine-eval harness.
- `../doctrine-eval/`: that harness (`eval.mjs`) and its frozen cases (`cases.json`, checked against `cases.sha256`). Raw transcripts, grades and the blind key stay out of git; they are archived at `~/.agents/nebi/backups/doctrine-eval-2026-12-08.tar.gz`.
- `ablation-scorecard.json`: per-run probe, judge, cost, turns and time from `../prune-ablation/harness.mjs` (now takes extra versions through `ABLATION_CONDS` and `ABLATION_ROOT_<cond>`).
