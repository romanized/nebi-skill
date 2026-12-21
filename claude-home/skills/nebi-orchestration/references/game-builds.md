# Game builds: big steps, cheap checks, Nebi plays early

Read this before planning or briefing work on a game (Roblox, web or native). It comes from measuring all 77 MeiMei-Roblox sessions on 2026-12-01 with `nebi-tools/tools/session-stats/session_stats.py`.

## What the numbers said

- 2.8 billion usage units in three weeks. 69% went to sub-agents: 2,085 of them, about 100 per ultracode session.
- 124 sub-agents ran past 100 requests and used 24% of all sub-agent usage. In the last four days it was 93 agents and 42%.
- 10,992 test runs, 2.6 per code edit, 49 hours of waiting. Almost every run was the full suite, because the runner had no way to run one spec.
- Studio play, screenshots and runs: under 9 hours of waiting in total. Studio was never the bottleneck. The process was.
- 600 commits in two days, 253 touching no source; 61k lines of docs beside 121k lines of code.
- Nebi's feel playtests, the only gate that decides whether the game is good, sat unplayed while automated gates re-ran: 12 eight-client runs before the first pass, failing mostly on the test driver or machine load.

Capping agents "at most four at once" did not help. It limits concurrency, not total spend or how long one agent runs.

## How to run a game build

1. **Brief by playable slice, not by roadmap row.** One brief is something Nebi can play: "Chestnut's kit works in a solo match". Build it end to end, then check it once. Rows, proofs and decision entries follow the slice; they don't gate each edit.
2. **Test cadence:**
   - Run the focused spec while editing.
   - Run the full suite once before each commit.
   - Run the full CI script once per session, or before a merge.
   - A sub-agent runs the full suite at most once, at the end of its task.
   - If the runner can't filter specs or print only failures, add that first. It pays for itself in a day.
3. **Budget the fleet in totals:**
   - Per session: at most 8 sub-agents in total, unless the lead writes down why.
   - Every brief carries a turn cap (60–80).
   - A capped agent is resumed at most once, then split or taken over.
   - The lead builds small things itself.
   - Builders get one slice each, with disjoint files.
4. **Studio:**
   - The Studio owner or integrator session drives Studio for slice checks and the multi-client gates.
   - Other sessions stay headless (Lune specs, Blender, data) unless they own a Studio window on their own build file, addressed by `studio_id`.
   - Before any multi-client run, keep the load down: at most three heavy sessions working, and `node ~/.claude/nebi/reaper.mjs --make-room --apply` to close other projects' idle sessions. A project whose paused lanes must stay open lists them in `~/.agents/nebi/reaper/keep.txt` (MeiMei: `mm-*`).
   - A gate re-runs at most twice. A third failure means fixing the driver headlessly first.
5. **Nebi plays at milestones, not on a timer.** Short playtests every 15 minutes were unclear and hard for him to run, so:
   - Ask for a playtest only when two or three slices together change what playing feels like. That's usually once or twice a session.
   - First play it yourself: a bot or scripted run, a short video capture and the console. What reaches Nebi already works.
   - Each ask is a test card he can follow cold. It has one line to launch (or "already open in Studio"), three to five things to try, what good looks like for each, and a 1–5 or yes/no per item.
   - Keep building the next slice while you wait. Never block the fleet on a playtest.
   - His verdict outranks every automated gate on feel.
6. **Four sessions, three active.** The Mac (16 GB, 10 cores) runs three heavy sessions at once.
   - S1 owns Studio and integration, and Nebi plays there.
   - S2 builds systems headless.
   - S3 builds the look (Blender, art, VFX data) headless.
   - S4 takes UI and flow, and pauses whenever the load is high.
7. **Model and effort: the lead decides for each dispatch**, from [models and effort](models-and-effort.md), and every brief says why in a few words. For games:
   - `high` for builders on systems where a bug is subtle or costly (netcode, combat state, data stores, the economy) and for architecture; `xhigh` once such a piece has failed at `high`. On Opus 5.5 Nebi preferred `xhigh` for builders; on 5.6 they find it too expensive for now (2026-12-21).
   - Checkers run at `high`, one per milestone, not one per wave.
8. **Measure weekly.** Run `python3 ~/.claude/skills/nebi-tools/tools/session-stats/session_stats.py <repo> --since <date>`. Watch four numbers:
   - usage per week
   - share of usage in sub-agents (target under 50%)
   - share used by sub-agents past 100 requests (target under 10%)
   - test runs per code edit (target about 1)
   Put the figures in the project's status doc next to the slices shipped that week.
9. **Visual work: a rough whole first, then few and sharp rounds** (from Anthropic's Opus 5.6 post, 2026-12-21). Give the builder the picture itself and ask what doesn't match. Get a rough version of everything standing, then render, zoom in and fix what looks worst. A fresh checker judges it like a picky expert, comparing old and new without being told which is which; the new one stays only if it wins. Two rounds at most, then name what is still weak. A brief for a change says: whatever isn't mentioned stays as it was.
