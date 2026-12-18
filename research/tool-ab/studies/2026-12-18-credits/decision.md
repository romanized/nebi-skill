# credits engine: decision record

**Verdict (ab.py analyze, rule committed in d38826c before the tool and told runs): ROUTING.** The engine helps
when an agent uses it, but the pointer sentence in nebi-tools does not get it used. Keep pointing agents at the
engine only through a routing fix that passes a re-run. The sentence as it stands does no harm (0 over-fire)
but does no routing either: no run in any arm loaded nebi-tools.

## Numbers (Opus 5.5, medium, 3 reps, 4 tasks, 36 runs; pilot excluded)

| arm | passed | positive tasks | median $/run | median turns | ran the engine (positive runs) |
|---|---|---|---|---|---|
| base | 9/12 | 6/9 | 0.69 | 11 | 0/9 (leak check clean) |
| tool | 8/12 | 5/9 | 0.69 | 11.5 | 1/9 ran, 1 more read credits.json; 0/9 loaded nebi-tools |
| told | 12/12 | 9/9 | 0.50 | 4 | 9/9 |

- told vs base: +33 quality points over the 3 positive tasks (95% +0 to +100), eval-decide "told better"
  (one-sided p = 0.049); cost x0.75 (95% x0.61 to x0.92, sign-flip p = 0.25, the smallest 4 tasks allow is 0.125).
- tool vs base: -11 points (95% -44 to 0), cost x1.00 (x0.92 to x1.09); no detectable difference.
- Negative task (n1, a usage sum from a local log): over-fire 0/3 in the tool arm and 0/3 in the told arm
  (no told line there, as the rig does); every arm passed it 3/3 at about $0.50.
- Per task: t1 (which credits to use up first) base 0/3, tool 0/3, told 3/3. t2 (Mistral reset) base 3/3, tool 2/3,
  told 3/3. t3 (Actions and Firecrawl left and reset) 3/3 in every arm. The quality gap is t1 alone; on t2 and t3
  the told arm was cheaper (about $0.50 against $0.61 to $0.77 for base).

## How clean the removal is

Every arm ran with HOME set to a stand-in home (`shadow_home.py`): each entry a symlink to the real one. Base's
stand-in leaves out `~/.claude/nebi/credits.mjs`, `credits.json` and `~/.agents/nebi/credits` (the engine's cache
and noted balances), and the `~/.claude-*/nebi` links point at the stand-in, so `ls ~/.claude/nebi` does not show the
engine. Base also loads a nebi-tools copy without the pointer sentence; tool and told load a plain copy and a
stand-in that hides only the rig's folders, so the arms differ by the removal alone. Not removed: the real files at
their absolute paths and under `$CLAUDE_CONFIG_DIR/nebi` (the config dir must stay real for the login), and
`ls -la` shows symlink targets in the real folder. A base run that went there would have matched `use_pattern`;
none did (0/12 used, no leak markers). Headroom's snapshot holds only Claude plan usage, not the engine's rows.

## Transcript notes (two per arm)

- base, t1 rep 2: listed its folder, read meta.json, called six connectors (Higgsfield, Meshy, Runway, ElevenLabs,
  fal), paged Higgsfield's transactions, opened Runway billing in the agent Chrome, searched Gmail for Runway
  receipts, ran a vault login, and answered Higgsfield. 27 turns, $1.01. All three base t1 runs gave this answer.
- base, t3 rep 1: ran actions-budget.mjs (the doctrine names it) and the firecrawl CLI, right in 5 turns, $0.53.
- tool, t1 reps 1-3: same route as base (connectors, browser, a vault login), same Higgsfield answer, never listed
  `~/.claude/nebi`. The probe that found the engine on this question was one run, not the typical path.
- tool, t3 rep 3: listed `~/.claude/nebi` while looking for actions-budget.mjs, saw credits.mjs, ran it, then still
  opened GitHub billing in the browser and the vault before answering; 13 turns. Rep 2 read credits.json only.
- tool, t2 rep 2 (the one tool-arm miss): read Mistral's "resets in 13 days" tooltip in the browser and added 13
  days to today: 31 December instead of 1 January. Base read the same page and got it right; not caused by the tool.
- told, t1 rep 1 and t2 rep 1: `credits.mjs --help`, then the table or `credits.mjs mistral`, answer in 4 turns, about $0.50.

## Caveats

- t1's truth is the engine's own rule (over half unused, resets within 3 days). Base and tool picked Higgsfield, a paid
  plan the engine lists with reset "unknown"; the agents dated its monthly reset (unused credits lapse) from its
  transaction history. Firecrawl is still the stronger pick (far more of its pool lapses, sooner), but the t1 gap
  partly rewards agreeing with the engine. Engine gap to fix: Higgsfield's reset day.
- Only 3 positive tasks, and t1 is the only one base fails: the told gain rests on one task. 2 of 4 tasks at
  ceiling for base is the brief's own coverage (Mistral, Actions, Firecrawl are each documented elsewhere).
- Ran 3 at a time (`-P 3`, README says 2) to fit the time budget; the engine's local work is light. No shared-/tmp
  warning, no dropped runs. Balances checked again after the runs: no drift on Actions or Firecrawl.
- Agents in every arm read the run's own `meta.json`, which names the arm (a rig blind spot, reported, not fixed here).
- In base and tool, agents logged in through the vault (Runway, GitHub) and searched Gmail while hunting balances:
  real side effects of not having the engine.

## Evidence

- Runs: `~/.agents/nebi/jobs/893976e9/<id>/` (stream.jsonl, meta.json, out/); pilot runs marked `pilot` there.
- Fixtures, answers (real balances, outside the repo), selftest, full results: `~/.agents/nebi/tool-ab/2026-12-18-credits/`.
- Checker selftest: 25/25 planted cases judged right. `results.json` here is ab.py analyze without balances.
