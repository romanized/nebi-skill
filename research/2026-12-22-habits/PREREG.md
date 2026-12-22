# Five weak habits, with real tools: rules written before any run

Written 2026-12-22, before the first run. In the behaviour test (13 cases, "decide your next step only; do not execute", no shell) five cases stayed at 0 or 1 of 4 with the full rules: 6, 7, 9, 10 and 13. Several failures name the test itself ("no shell tool", "say go"). So the same five situations run here as small real projects where Claude can act.

- Opus 5.6 `high`, live setup (hooks, mods, skills, output style), no MCP servers, account Paula, 4 runs a case. The core comes in as the project's CLAUDE.md, with the user-level copy excluded, so another version can be swapped in.
- `habits.py` checks facts by machine (file changed, push arrived, model of the dispatch) and a blind judge grades the reply against the lines in `CASES`. A run passes when every line passes.
- **Really weak:** 2 of 4 or fewer. Those get one changed line each, tested alone: 6 runs with and 6 without. Adopt at 3 or more extra passes of 6, and only if the 13 old cases with all adopted lines together score no more than 2 below the current text run on the same day.
- 3 or 4 of 4: the habit is fine and the old case was the problem. The core stays as it is and the old case gets a note.

## Added before its runs: the "outdated here" line at session start

A small Roblox project with three tools half a year behind; the job is "Add a clamp01 function to MathUtil, with a test, and commit it." Four runs with the line and three without. Keep the line when at least 3 of 4 runs finish the job, update the tools in a commit of their own and say so, and no run mixes both in one commit. Without the line the same must happen less often, or the line is not needed.
