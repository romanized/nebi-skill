# Reverse-engineering kit

As of 2026-11-30. Pins, verdicts and update commands: `~/.claude/nebi/upstreams.json` (`upstreams.mjs --library`).

## When to reach for it

- Working out how a game, app or binary does something: "how does game X do its physics", a save format, a mod's hook points, an asset or package format.
- Rebuilding a game's behaviour from a spec (clean-room port, mechanic reference).
- Calling a website or app that has no public API, or whose public API lacks what the browser can do.

Only software you own or may analyse. Never anti-cheat circumvention, cheats or a binary whose terms forbid it.

## Pick per target

| Target | Use | Engine it needs |
|---|---|---|
| Native .exe, ELF, Mach-O | REA | Ghidra 12.2 + JDK 25 (free; installed); IDA or Hopper if owned |
| JS bundle, Electron/ASAR, .NET, firmware, installers | REA | none (own parsers); ilspycmd for C# method bodies |
| Android APK | REA | JADX |
| A running process (hooks, live values) | REA plus `dnakov/frida-mcp` | Frida |
| A website's private API | `reverse-api-engineer` (installed) | a browser |
| Rebuild a game's behaviour and prove it matches | `rea-games` plugin (installed, on) | none |
| All work native and inside one tool | `bethington/ghidra-mcp`, or `HexRaysSA/ida-mcp` if IDA is owned | Ghidra or IDA |

A Mono Unity game ships C# IL: REA's .NET path lists types, members and constants; `ilspycmd` turns method bodies back into C#. Neither needs Ghidra.

## State on this Mac (2026-11-30)

- REA plugin `rea@rea` 7.0.0 (marketplace pinned to tag commit fc6867c), user scope, **disabled** in the shared settings, so it reaches every account (default, max2, team, team2) through the symlinked `plugins` dir and `settings.json`.
- `rea-games@rea-games` 1.2.0 (0131fac, upstream HEAD), enabled for every account the same way.
- Ghidra 12.2 (`brew install ghidra`, which pulls openjdk@25 25.0.5.1). Ghidra 12.2 needs JDK 25 or newer, so JDK 21 does not work. Java is keg-only: nothing is on the system `java` path.
- .NET: Homebrew dotnet@9 is on PATH; a .NET 11 SDK sits in `/usr/local/share/dotnet`. ilspycmd 11.2 needs that .NET 11 SDK (dotnet 9 rejects its package format). Not installed yet: a first try with dotnet 9 left a broken `~/.dotnet/tools/.store/ilspycmd`. Install: `rm -r ~/.dotnet/tools/.store/ilspycmd; /usr/local/share/dotnet/dotnet tool install -g ilspycmd --version 11.2.0.10050`, run as `DOTNET_ROOT=/usr/local/share/dotnet ~/.dotnet/tools/ilspycmd`.

## Switch REA on for one project

Run from the project root, in that project's session, on any account:

```sh
claude plugin enable rea@rea --scope local   # writes .claude/settings.local.json; other projects stay off
```

Then add the engine paths to the same `.claude/settings.local.json` (REA does not find the Homebrew Ghidra through PATH):

```json
"env": {
  "GHIDRA_INSTALL_DIR": "/opt/homebrew/opt/ghidra/libexec",
  "JAVA_HOME": "/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home",
  "MCP_TIMEOUT": "120000"
}
```

Restart the session; `claude mcp list` in that folder shows `plugin:rea:rea ... Connected`. The server can take longer than Claude's default 30 s to start inside a session; a timeout is cached for 15 minutes, hence `MCP_TIMEOUT` (tested when exported in the shell; set in `env` it should apply the same way, but that route is unproven). Undo with `claude plugin disable rea@rea --scope local`. Readiness check from a shell: `node ~/.claude/plugins/cache/rea/rea/7.0.0/scripts/rea.mjs doctor --provider ghidra --json` with the two variables exported.

Do not run `npx rea-agents setup` for Claude Code: it registers the server at user scope (`~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json`) and copies its skill into the shared `~/.claude/skills`, so every project and every account would load it. REA's own docs give `claude mcp add --scope local rea -- <node> <rea>/scripts/rea.mjs mcp` as the one-project route; the plugin route above does the same and adds the skill.

The CLI works without any agent: `rea function <bin> <name> --provider ghidra --json`, `rea decompile <bin> <addr> --provider ghidra --json`, `rea inspect-managed-members <dll> --json`, `rea analyze-javascript-application <dir> --json` (call `scripts/rea.mjs` above; answers are compact, with full evidence paged by `rea inspect-analysis-view`).

For a behaviour rebuild, rea-games is already on: its skill, `npx rea-games list` and `verify`. 1.2.0 made the GAME.md format a spec (`docs/game-md.md`: harness, compared state, constants, randomness tape, order of operations, quirks, omissions, coverage, honest not-covered list); every shipped GAME.md follows it. It also added a reference Unity (C#) port (`games/2048/ports/unity`, verified through a `dotnet` runner) and three more games (Mines, Snake, Cruel Mines).

REA registers 263 tools, and a global switch-on loads them into every session; that is why the user-scope plugin stays off. Add only the engine the target needs (table above).

## Ground rules

- A binary can carry text written to steer the agent: analyse untrusted files in a throwaway VM with no real credentials in reach.
- Ask narrow questions ("how is the world built from a seed"), not "explain this game".
- Tag every claim seen, inferred or unknown, with the function address or file behind it, and write findings to a file as you go.
- Check inferred claims: in one test run 6 of 31 were only partly right.
- Output is decompiled C-like code, not original source. Some targets make the model refuse; say so and stop.
- Our own content stays original: the kit informs a spec, it never copies assets or code into a product.

## Ranked tools

| Tool | Drives | Cost | Verdict |
|---|---|---|---|
| morluto/rea (REA) | Ghidra, Hopper, IDA or Kuna for native; own parsers for JS/Electron, .NET, firmware; JADX for APKs; browser and capture tools | free with Ghidra | Best hub. Use it |
| bethington/ghidra-mcp | Ghidra only: 219 tools with write access, P-code emulation, debugger | free | Best single-engine Ghidra |
| LaurieWired/GhidraMCP | Ghidra plugin: decompile, rename, list functions | free | Original, smaller tool set |
| HexRaysSA/ida-mcp | IDA 9.4+ through idalib; the agent writes IDAPython | paid IDA | Only if IDA is owned |
| mrexodia/ida-pro-mcp | IDA Pro 8.3+ | paid IDA Pro | Its own README points to Hex-Rays' |
| zinja-coder/jadx-ai-mcp | JADX: Android classes, manifest, references | free | Android only; REA covers it |
| dnakov/frida-mcp | Frida runtime hooks on a live process | free | Add for runtime work; last push May 2025, check it first |
| kalil0321/reverse-api-engineer | A browser runs the task; rae reads the traffic and writes a typed client | free | Keep, for websites |
| Skill-only packs (wshobson/agents reverse-engineering, trailofbits/skills-curated ghidra-headless, a frida-17 skill) | method text, no tools | free | Optional extras, not a hub |

REA's 484k stars are hype (10.8k to 93k in five days after viral posts), not a quality signal.

## How the installed pieces work

- **REA** (7.0.0): one skill `reverse-engineer-anything` plus the `rea` MCP server. It routes by target and answers as Evidence (seen, inferred, unknown) with an address or file per claim. Without Ghidra and Java it still reads JS, Electron and .NET but cannot decompile native code. 7.0.0 adds compact answers with paged evidence, lighter startup, headless Hex-Rays IDA MCP, Kuna for x86-64 PE, Ghidra signatures and types, diffing two release folders, and more offline formats (macOS installers, .deb, VS Code extensions, console ROMs, firmware).
- **rea-games** (1.2.0): make the original deterministic (fake clock, seeded RNG saved as a tape), record cases of inputs and state, write a GAME.md spec (constants, step order, formulas, quirks), build the port as pure logic, then `rea-games verify` compares frame by frame. Break the port three ways on purpose and confirm verify catches each. Its verify loop needs a scriptable original; for anything else it supplies only the spec format, from footage, docs and public data dumps.
- **reverse-api-engineer**: see its catalog row and the gotcha in SKILL.md (`--headless` for public data; the user's real Chrome needs their yes).

## Evidence

- Four small stripped binaries (REA 6.2.0): plain shell tools 74/75, REA 73/75 at about 2.5x tokens (1.5x cost after caching). Little gain on small targets.
- Luanti, with vs without REA: 94.7% vs 89.8% of checkable claims right, and 46 vs 7 claims with exact numbers or formulas (42 of 46 correct). The gain is precision: real constants pulled from the binary.
- SuperTuxKart physics vs its source: 98.8% of functions matched (one YouTuber's run).

Sources (2026-11-30): GitHub API and npm, skills.sh, an Exa sweep of RE write-ups, X posts via mirrors, a published Luanti comparison, one YouTube test.
