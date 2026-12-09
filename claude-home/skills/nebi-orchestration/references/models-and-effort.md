# Models, effort and the lean agents

Bindings as of **2026-11-19**. Model names live only here and in the harness cores; other skills stay role-based. Refresh the table and its date when the available models change. In an environment this table does not cover, use the roles with that harness's defaults.

| Role | Claude Code model |
|---|---|
| Lead / default builder | Opus 5.5 (the sub-agent default is pinned by `CLAUDE_CODE_SUBAGENT_MODEL` in `settings.json`) |
| Heavy builder / complex build | Opus 5.5 |
| Highest-capability thinking / audit | Mythos where the account has it, else Fable 5.2 |
| Scout / online research | Opus 5.5 (Sonnet 5.5 when usage is low) |
| Fast scan / cheap grunt | Sonnet 5.5 |
| Checker (fresh context) | Opus 5.5 |

A sub-agent or workflow agent dispatched without a model runs the default-builder binding, not the session's model, so a session on another model does not move a fleet with it. If the session itself isn't on the lead binding because Nebi chose something else, note it once and carry on. If a tier throttles or hits a limit, tell Nebi before substituting. The limit is plan usage, and Nebi says when it runs low; on an account that bills usage credits, ask before picking Fable or Mythos.

## Mythos dispatch

- The id is `claude-mythos-<version>`, with the same version number as the newest Fable the CLI knows. The bare alias `mythos` is rejected, so a probe on a guessed id or the alias proves nothing.
- Check access once with `claude -p "hi" --model <id>`; "you may not have access" means this account has none, so use Fable.
- Dispatch it only through headless `claude -p --model <id>`: a workflow agent's `model` option and the Agent tool fall back to the default builder without saying so. Before reporting a Mythos result, read `modelUsage` in the run's output and name the model that ran.

## Effort per dispatch

Pick each sub-agent's effort from its job and pass it (the Agent tool's `effort` parameter, or `effort` in a workflow agent's options); inheritance hands every agent the session's level whatever its job. Effort buys checking and edge-case hunting, so spend it where a wrong result costs most. Starting points: scouting and other read-and-report work `medium` (`high` when the question is big or the clues are easy to miss); mechanical stages (renames, extraction, applying a known pattern) `low`; ordinary well-specified builds `medium` (`high` when edge cases or verification matter); big builds and code that has to be right `xhigh`; checkers and audits `high` (`xhigh` when high-risk). Go up when the same thing failed twice, when Nebi says we keep making mistakes or that you don't understand, or when a lane has no check it can run. Say in each brief what you picked and why in a few words. Never set one blanket model or effort for a whole project or fleet.

## What an agent costs

Measured on Nebi's sessions (2026-12-06): a workflow agent with no `agentType` starts at about 75k tokens of context and re-reads it on every turn, `nebi-builder` at about 47k, `nebi-scout` and `nebi-checker` at 6-7k since they skip CLAUDE.md. Over a month, the one agent in twelve that ran past 100 requests took 40% of all fleet tokens (2026-11-10).

- `nebi-builder` for a lane that needs files, the shell, the web and skills; `nebi-scout` and `nebi-checker` are read-only, with no shell and no skills (`agentType` in a workflow). Keep the default agent for lanes that need a browser, a connector or their own sub-agents.
- Scout and checker skip CLAUDE.md (Nebi's and the project's), so put what they need from it in the brief.
- A looping agent is the most expensive failure there is: stop it early instead of waiting, and never re-dispatch an unchanged brief. The lean agents also stop at a turn cap.
- Every loop in a workflow has a cap and logs what it dropped.
- A lean agent that hits its turn cap inside a workflow throws, which aborts the whole workflow: wrap each lane's `agent()` call (for example `.catch(() => null)`) so one capped lane does not stop the others.
