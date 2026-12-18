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

## Round 2: the doctrine line (2026-12-18, tool arm only)

The routing fix: `~/.claude/CLAUDE.md` section 6 now tells agents to start with `node ~/.claude/nebi/credits.mjs`
for what is left and when it resets (6d6b31a). The nebi-tools sentence is unchanged. Only the tool arm ran again
(Opus 5.5, medium, 3 reps, 3 at a time). It is compared with round 1's base runs, unchanged, under the same rule.

| arm | passed | positive tasks | engine ran (positive) | over-fire (negative) | median $/run | median turns |
|---|---|---|---|---|---|---|
| base (round 1) | 9/12 | 6/9 | 0/9 | - | 0.69 | 11 |
| tool (round 1) | 8/12 | 5/9 | 1/9 | 0/3 | 0.69 | 11.5 |
| tool (round 2) | 12/12 | 9/9 | 9/9 | 0/3 | 0.55 | 4 |

- ab.py analyze, round-2 tool vs round-1 base: +33 quality points (95% +0 to +100). eval-decide "tool better"
  (one-sided p = 0.049). Cost x0.83 (95% x0.67 to x1.00). **Verdict: KEEP** ("the tool arm beats base by the rule and
  agents used it unprompted"). As in round 1, the whole quality gap comes from t1, where every tool run now picked Firecrawl.
- No run loaded nebi-tools. The doctrine line alone did the routing: every positive run ran `credits.mjs` as its
  first or second command.

**Plain verdict: yes, the doctrine line gets the engine used unprompted (9/9, against 1/9 without it). The line
should stay.** The nebi-tools sentence adds nothing on these tasks; keep it only as the place that documents `--record`.

Transcript notes:
- tool r2, t1 reps 1 and 3: `credits.mjs --json`, then the answer, in 3 turns for $0.55. Rep 2 also asked Runway's
  connector, because the engine shows Runway's reset as unknown; same answer, $0.63.
- tool r2, t2 rep 1: `credits.mjs --json`, filtered to the Mistral rows, answered in 4 turns. Rep 2 read the
  engine, then checked Mistral's admin page because the row says "check the page" (11 turns, still right).

Caveats:
- The doctrine reaches every arm. Claude Code reads it from `$CLAUDE_CONFIG_DIR/CLAUDE.md`, not from HOME, and the
  base stand-in links the real file as well. A future base re-run would see a line that names a file it cannot
  find, so it is no longer "without the tool". Round-1 base predates the line, so it is a fair comparison here.
- The rounds ran a few hours apart. Engine data changed in between (Higgsfield now has a reset date at 27% left,
  not marked spend-first), and the nebi-tools kit was copied again from the live skill. t1's right answer still held
  (checked against `credits.mjs --json --refresh` before the runs), so answers.json and checks.py are unchanged.
- From round 2, ab.py writes the arm into meta.json only after the run ends (b5cf5c8). Round-2 runs could not read
  their arm (checked in three runs while they ran); round-1 runs could.
- Evidence: round-2 runs in `~/.agents/nebi/jobs/k2/893976e9/`, data in `~/.agents/nebi/tool-ab/round2/2026-12-18-credits/`
  (its run-roots list `jobs/k3/893976e9`, links to the 12 round-1 base runs). `results-round2.json` here.
