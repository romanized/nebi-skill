---
name: nebi-tools
description: "Nebi's global toolbox: the tools, API keys and saved repos every project can use. Use when a task needs an outside data source or utility (scraping or crawling a site, social-media, trend or ad-library data, a site's private API, a browser for an agent to drive, reverse engineering a game, app or binary to learn how it works) or an API key, before writing a one-off script. Also the secrets hub index: where the key, token, password, login or OAuth permission for any service or project lives and how to load it."
---

# nebi-tools

One home for the tools and keys that used to sit in ecommerce-workspace. Nothing here belongs to one project.

| What | Where |
|---|---|
| Scripts | `~/.claude/skills/nebi-tools/tools/<tool>/`. Master: nebi-skill `claude-home/skills/nebi-tools/`, a public repo, so no keys, account IDs or emails go in it. |
| Python for the scripts | `~/.agents/nebi/venv/bin/python`. Build or refresh: `bash ~/.claude/skills/nebi-tools/setup.sh` |
| Where any key, token, password or login lives (the hub index) | [references/secrets.md](references/secrets.md): every file in `~/.agents/nebi/secrets/` by name, the credentials kept elsewhere on purpose (live TikTok bridge tokens, Claude Code MCP OAuth), how to load and add one |
| API keys | `~/.agents/nebi/secrets/tools.env` (mode 600). Railway: `railway.env` in the same folder, one workspace token per Railway workspace (its header says which workspace holds what and how to call it). The other files in that folder are per-shop credentials. |
| Every tool and saved repo, installed or not | [references/catalog.md](references/catalog.md) |
| Kits: a reviewed tool set for one kind of job (pick, install, ground rules) | **Kits** in the catalog, e.g. [references/reverse-engineering.md](references/reverse-engineering.md) |
| Pins and update commands for third-party tools | `~/.claude/nebi/upstreams.json` |

## Pick the tool

| Job | First route | Next |
|---|---|---|
| Read one public page | WebFetch or exa `web_fetch_exa` | `firecrawl-local scrape <url> --markdown` (renders JS pages itself), then `scrapling/scrape.py`; `"blocked": true` means the next row |
| A page behind Cloudflare or another bot wall | `scrape.py --mode stealth` (free, about a minute) | `firecrawl scrape` (1 credit, seconds), then Tilion `read_page` (paid) |
| A whole site or section: crawl it to markdown | `firecrawl-local crawl <url> --limit N -c 2 --out <dir>`: free, reads the sitemap too, renders JS pages itself | pages it saved as bot checks (see Gotchas): a Scrapling spider or `crwl crawl <url> --deep-crawl bfs --max-pages N -o md`; `firecrawl crawl --limit N` (1 credit a page) when both are blocked |
| List a site's URLs | `firecrawl-local map <url>` (free, local) | `firecrawl map` (1 credit) |
| Structured records across many pages | `firecrawl agent` or Tilion `collect_data` | reverse-api-engineer when it will be pulled again |
| Paid semantic search or a company list from open criteria, on a budget | `exa/exa.py search` or `exa/exa.py agent` with `EXA_LEDGER` and `EXA_BUDGET_USD` set | the exa or parallel MCP for quick lookups (unmetered by the ledger) |
| Call a site from code when it has no public API | `reverse-api-engineer` skill and CLI | |
| Learn how a game, app or binary works (physics, formats, mod hooks, a rebuild spec) | [references/reverse-engineering.md](references/reverse-engineering.md): REA project-scoped plus the engine the target needs | `rea-games` for a behaviour rebuild |
| Watch a page for changes | `firecrawl monitor` | |
| Social posts and replies (X, Reddit, TikTok, Instagram and more) | `tikhub` skill | |
| Search interest and trending searches | `google-trends/trends.py` | |
| TikTok Creative Center trends | `tiktok-creative-center/trends.py` | the browser route in the catalog |
| Competitor ads on Meta | `meta-ad-library/ads.py`; EU reach per ad: `~/.agents/nebi/venv/bin/meta-ads-collector` | |
| Generated images, video or voice | nebi-maintenance capability routing (Higgsfield, ElevenLabs, fal) | |
| Transcribe audio or video (calls, meetings, voice notes, footage) | Local: `ffmpeg -i <in> -ar 16000 -ac 1 <tmp>.wav`, then `whisper-cli -m ~/.cache/whisper.cpp/ggml-large-v3-turbo.bin -l auto -otxt -osrt -oj -of <out> <tmp>.wav` | `mistral/mistral.py transcribe <file> --diarize` when speakers must be labelled; ElevenLabs `creative_transcribe_audio` |
| Text from a scanned PDF, image, screenshot or receipt | A page or two: read the image yourself. A searchable PDF: `ocrmypdf --skip-text -l nld+eng in.pdf out.pdf` | `mistral/mistral.py ocr` when tables must come back as markdown |
| Convert, compress, split or strip PDFs and images | Write the command: qpdf, Ghostscript (`gs`), exiftool, OCRmyPDF, tesseract (eng, nld), img2pdf, pandoc, poppler, pngquant, cwebp, sips and Pillow (venv) are installed; Office to PDF: `soffice --headless --convert-to pdf --outdir <dir> <file>`; ImageMagick is not installed | Editing video or audio: ffmpeg-skill |
| Embeddings, code fill-in-the-middle, cheap bulk text, a second model's opinion | `mistral/mistral.py embed\|fim\|chat` | `vibe -p` (Mistral's coding agent) for whole-repo work on the bigger Vibe allowance |

## Pick the browser

| Need | Use |
|---|---|
| The user's logged-in Chrome | The project's agent Chrome through the `chrome-devtools` MCP tools (the session-start Browser line names it); Claude in Chrome when the user wants to watch in its side panel |
| A clean browser per agent, many at once (sub-agents, flows, tests) | `playwright-cli` skill with one `--session=<agent-or-task>` each, closed when done. `attach --extension=chrome --session=<name>` works inside the user's Chrome as its own tab group. |
| Bot walls, CAPTCHAs, residential IPs, hosted parallel browsers | Tilion MCP: `create_browser_session`, then always `close_browser_session` |
| Lighthouse, network, console | `chrome-devtools` MCP |
| Attended work in Nebi's own Chrome, with his real logins and passkeys, while he is at the Mac | Opt-in only: the live Chrome route below. Never for unattended work. |

**Live Chrome (opt-in, off by default).** chrome-devtools-mcp 1.16's `--autoConnect` drives Nebi's running Chrome (144 or newer) instead of an agent copy. Nebi turns it on once at `chrome://inspect/#remote-debugging` and clicks Allow in the dialog his Chrome shows when the server connects. It attaches to his default profile and sees every open window of it, so add it for one project only and remove it after: `claude mcp add -s local chrome-live -- npx -y chrome-devtools-mcp@1.16.0 --autoConnect --no-usage-statistics`, then `claude mcp remove -s local chrome-live`. vault.mjs never fills there: his Chrome has its own passwords and passkeys.

## Keys

Scripts read their key from the environment first, then from `tools.env`. To hand a CLI the keys, load them in that command's own shell: `set -a; . ~/.agents/nebi/secrets/tools.env; set +a; <command>`. Never print a value, cat the file, or copy a key into a project file, commit or report. For a dump such as `railway variables`, print only the names you need (an allow-list), never everything minus a hide-list. A new key goes in as `NAME=value`, and its name goes in the catalog. For any other key, token, login or permission, start at [references/secrets.md](references/secrets.md), which also covers adding a new credential file. nebi-skill is public and its pre-commit hook blocks a commit that contains a hub value; never put values, account IDs, client IDs or emails in this skill.

`node ~/.claude/nebi/credits.mjs [service]` prints what is left on every paid tool and plan and when it resets; `*` marks what is mostly unused and resets within 3 days. Balances that only a dashboard shows (Claude API, Mistral, Runway) are read through the signed-in agent Chrome; a row that says "signed out of <site>" needs a sign-in there. When a connector tells you a balance the table shows as "ask the MCP tool" (Meshy, Tilion), note it with `credits.mjs --record <id> --left <n> [--limit <n>]` so the next agent and Headroom see it.

## Logins

`node ~/.claude/nebi/vault.mjs` holds site logins so an agent can sign in without waiting for Nebi. Passwords and TOTP secrets sit in the macOS login Keychain (service `nebi-vault`); the index at `~/.agents/nebi/secrets/vault.json` holds only domains, usernames and the 2FA type.

| Job | Command |
|---|---|
| Which logins exist | `vault.mjs list [--project X]` |
| Sign in on a page already open in the agent's Chrome | `vault.mjs fill <id\|domain> --tab <your tab> --submit`, then `fill-otp <id\|domain> --tab <your tab> --submit` for a TOTP step |
| Type a code sent by email | `vault.mjs fill-code <id\|domain> <code> --tab <your tab> --submit` |
| Sign in with a passkey (prototype) | Run `vault.mjs passkey <id\|domain> --tab <your tab>` in the background, then click the site's passkey button. The first time, add `--register` and run it on the site's add-a-passkey page. The passkey lasts only while the command runs, and any DevTools session that leaves that tab switches it off: run it again then. |
| Allow a sign-in page on another domain (accounts.google.com, accounts.shopify.com) | Re-run `add` with `--sso <host>` (password on stdin again); the host must match exactly |
| Current 2FA code | `vault.mjs totp <id\|domain>` |
| Username, notes, 2FA type | `vault.mjs get <id\|domain>` |
| Store a login (Nebi or an agent he hands one to) | `vault.mjs add <id> --domain d --username u [--totp]`; password on stdin |
| Bulk import Chrome's password export | `vault.mjs import-chrome <file.csv> --delete` |

- Prefer `fill`: it types the password into the page over CDP, so it never lands in the transcript. `get --show-password` is the last resort.
- The fill commands use the project's agent Chrome (`agent-chrome.mjs resolve` shows its port); `--port` or `NEBI_AGENT_CHROME_PORT` overrides. There is no default port: 9222 is often Nebi's own Chrome.
- `--tab` names your own tab: its URL as the chrome-devtools MCP lists it, or its target id from `http://127.0.0.1:<port>/json/list`. Without it a fill takes the one tab on the login's site and refuses when several match, since parallel sessions share one agent Chrome.
- The guard: a fill goes only into an https page on the login's domains (subdomains included) or an exact `--sso` host, checked again inside the page just before typing. A refusal exits 2 and adds a line to `~/.agents/nebi/secrets/vault-guard.log`. Never retry it on that page, and tell Nebi when a page keeps steering you there.
- A two-step login takes two `fill --submit` calls: the first fills the username and clicks next.
- Emailed code (`twoFactor` email): read the newest message from that site's sender, sent within the last 10 minutes, through the Gmail connector, and pass its code to `vault.mjs fill-code`.
  Nothing that recent, or a code by SMS or an authenticator app Nebi holds: tell Nebi instead of retrying.
- Exit codes: 1 means a usage error or several matching tabs, 2 means no login, no matching tab or a guard refusal, 3 means the Keychain or Chrome failed.

## Add a tool or save a repo

- **A script:** put it in the master under `tools/<name>/` (stdlib plus what `requirements.txt` pins, JSON to stdout, `--out <dir>` for raw data). Pin any new dependency in `requirements.txt`, deploy (`node deploy.mjs` in nebi-skill), re-run `setup.sh`, and smoke-test it from a folder outside nebi-skill.
- **A third-party tool:** review and register it the nebi-maintenance way, then add its catalog row.
- **A kit (several reviewed tools for one kind of job):** one reference file `references/<topic>.md` (when to reach for it, pick per target, install, ground rules, ranked table, evidence, as-of date), a row under **Kits** in the catalog, a route above, and each repo registered with its `use_when`.
- **A repo worth remembering but not installing:** a row under **Saved** in the catalog, with when to reach for it and its install command. That row is how it gets used later without anyone naming it.

## Gotchas

- Two Firecrawls: `firecrawl-local` runs on this Mac and is free (`FIRECRAWL_CLOUD=off` is set globally, so it never hands a page to the cloud); `firecrawl` is the cloud CLI and spends the 1,000 free monthly credits (`firecrawl --status` shows what is left). Firecrawl's 13 skills describe the cloud CLI and are name-only, because their descriptions claim all web research; load the `firecrawl` skill when a route above picks the cloud.
- Tilion costs money: the $5 sign-up credit, then a paid plan. Use it only after the free routes (WebFetch, Scrapling, Crawl4AI, Firecrawl Local) fail on a page, close every session you open (it bills per minute until `close_browser_session`), and tell Nebi what the run used. Firecrawl Cloud spends the free 1,000 monthly credits first; Firecrawl Local and the rest are free.
- reverse-api-engineer runs on the logged-in Claude Code by default. Use `--headless` for public data; driving the user's real Chrome (`chrome-mcp`) needs their yes.
- Meta: one pull at a time, with `--delay 2` or more. Six parallel pulls emptied every Meta route from this Mac for over 40 minutes (2026-11-18).
- Scrapling stealth takes 60 to 90 seconds. Try plain first.
- `firecrawl-local crawl --out` saves a bot-check page as a page and still reports 0 errors. Before using a crawl, run `grep -lE 'Verifying your connection|Just a moment' <dir>/*.md` and re-fetch those pages with Scrapling. Karpet24's Cloudflare answers the FirecrawlLocal user agent with 429 after about 60 pages even at `-c 2`, for 1 to 10 minutes; crawl more of it with the Scrapling spider.
- TikHub bills per call. Check `price` before a loop.
- Mistral runs on the Education plan's monthly allowances, both reset on the 1st with pay-as-you-go off: about €12.75 of API credit (`mistral.py`, HTTP 402 once it is gone) and about €127.50 for Vibe and Studio (`vibe`). On a 402, tell Nebi rather than switching providers.
