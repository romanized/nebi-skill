# Where plan usage goes

`usage-drain.mjs` reads every Claude Code transcript under `~/.claude/projects` from the last N days and reports where the tokens went: lead, sub-agent or workflow agent, by day, session, model and account, plus loops, long agents, overnight work, cache rebuilds and the context each agent carries from its first request. It only reads, and prints account labels, never ids.

```
node research/usage-drain/usage-drain.mjs --days 30 --out /tmp/usage.json > /tmp/usage.txt
```

Units are input-equivalent tokens on one model (cache read 0.1, 5-minute write 1.25, 1-hour write 2, output 5). Model price differences are not applied; the per-model table shows the split.

## First run, 14 Nov to 14 Dec 2026

- Workflow agents used 52.9% of the month, leads 30.6%, sub-agents 16.5%. Opus was 90.9% of it.
- Usage is concentrated: the busiest 10% of sessions used 89.9%, and sessions longer than 4 hours used 90.2%.
- Loops are not the drain: identical repeated tool calls were 1.5% of all calls.
- Three costs worth attacking, none of them a cap on work:
  - Builders carry the full skill listing (about 19k tokens) on every request, yet only 35% of them ever load a skill (about 4% of all usage).
  - Waits longer than 5 minutes inside fleet agents let the prompt cache expire, and the rebuilds cost 9.9%. Most followed a sleep-and-poll loop for a shared test slot.
  - The 7.7% of agents that ran past 100 requests used 28% of agent usage, because every request re-reads the whole context.
- A 1-hour cache for sub-agents would cost 4.7% more, not less.
