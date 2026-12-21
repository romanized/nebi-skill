# Models, effort and the lean agents

Bindings as of **2026-12-21**. Model names live only here and in the harness cores; other skills stay role-based. Refresh the table and its date when the available models change. In an environment this table does not cover, use the roles with that harness's defaults.

| Role | Claude Code model |
|---|---|
| Lead, builder, scout, checker | Opus 5.6 (the sub-agent default is pinned by `CLAUDE_CODE_SUBAGENT_MODEL` in `settings.json`) |
| Where a miss is costly, or it keeps going wrong | Mythos 5.2; on an account without it Opus 5.6 at `xhigh` with a fresh check, or Fable 5.2 |
| Quick look, and more of the work when usage is low | Sonnet 5.6 |

Why Opus before Fable: Anthropic's own table for the 5.6 release puts Opus 5.6 above Fable 5.2 on coding (FrontierCode 2.0 57.6% against 50.2%, Terminal-Bench 4.1 73.0 against 68.0) at a lower price. Sonnet 5.6 is the tested fallback: at `medium` it passed the same 20 of 20 small fleet jobs as Opus at about half the cost (`research/2026-12-21-opus-5-6/`). Those jobs were small, so give it work with a check.

A sub-agent or workflow agent dispatched without a model runs the default-builder binding, not the session's model, so a session on another model does not move a fleet with it. If the session itself isn't on the lead binding because Nebi chose something else, note it once and carry on. If a tier throttles or hits a limit, tell Nebi before substituting. The limit is plan usage, and Nebi says when it runs low; on an account that bills usage credits, ask before picking Fable or Mythos.

## Mythos dispatch

- The id is `claude-mythos-5-2` (it follows the version of the newest Fable the CLI knows). The bare alias `mythos` is rejected, so a probe on a guessed id or the alias proves nothing.
- Check access once with `claude -p "hi" --model <id> --strict-mcp-config`; "you may not have access" means this account has none. The Team accounts have it.
- Never pass `--tools ""` or a short `--tools` list without `--strict-mcp-config`: it turns tool search off, so every connector's tools load at once. One-word probes that did this carried about 450k tokens and cost over $7 each at list price (2026-12-21); with the flag the same start is about 11k.
- Dispatch it only through headless `claude -p --model <id> --effort <level>`: a workflow agent's `model` option and the Agent tool fall back to the default builder without saying so. Before reporting a Mythos result, read `modelUsage` in the run's output and name the model that ran.

## Effort per dispatch

Pick each sub-agent's effort from its job and pass it (the Agent tool's `effort` parameter, or `effort` in a workflow agent's options); without it an agent on the session's model takes the session's level and one on another model takes that model's default, whatever the job. A level is not the same amount of thinking as it was on 5.5. Our test on Opus 5.6 (13 behaviour cases, four runs each, plus two real tasks) passed 37 of 52 at `medium`, 38 at `high` and 33 at `xhigh`, with the real tasks level; Opus 5.5 at `high` passed 30. The tasks were short, so it says nothing about hours-long runs. Nebi's pick for sessions is `high`, bigger tasks included, with `xhigh` too expensive for now (2026-12-21): it tied with `medium` on quality and was a little faster on the real tasks (median 28.5 against 32.1 seconds, six runs each). Starting points: `low` for mechanical stages (renames, extraction, applying a known pattern); `medium` for scouting, read-and-report work and well-specified builds; `high` for checkers, audits, big or long builds and any build where edge cases decide the result; `xhigh` only for Mythos lanes, Ultracode, the jobs that can't go wrong on an account without Mythos, and anything that failed at `high`. Go up when the same thing failed twice, when Nebi says we keep making mistakes or that you don't understand, or when a lane has no check it can run. Say in each brief what you picked and why in a few words. Never set one blanket model or effort for a whole project or fleet.

## What an agent costs

Measured on Nebi's sessions (2026-12-06): a workflow agent with no `agentType` starts at about 75k tokens of context and re-reads it on every turn, `nebi-builder` at about 47k, `nebi-scout` and `nebi-checker` at 6-7k since they skip CLAUDE.md. Over a month, the one agent in twelve that ran past 100 requests took 40% of all fleet tokens (2026-11-10).

- `nebi-builder` for a lane that needs files, the shell, the web and skills; `nebi-scout` and `nebi-checker` are read-only, with no shell and no skills (`agentType` in a workflow). Keep the default agent for lanes that need a browser, a connector or their own sub-agents.
- Scout and checker skip CLAUDE.md (Nebi's and the project's), so put what they need from it in the brief.
- Never re-dispatch an unchanged brief. The lean agents stop at a turn cap.
- Every loop in a workflow has a cap and logs what it dropped.
- A lean agent that hits its turn cap inside a workflow throws, which aborts the whole workflow: wrap each lane's `agent()` call (for example `.catch(() => null)`) so one capped lane does not stop the others.
