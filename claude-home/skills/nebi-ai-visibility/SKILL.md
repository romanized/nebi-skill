---
name: nebi-ai-visibility
description: "Get Nebi's businesses named in AI answers and keep measuring it: repeat AEO runs over samples and locales into JSON, the monthly LLMO content engine, and the new-site checklist for search and agents. Routes the first audit to openaeo, AEO knowledge to ai-seo, agent surfaces to agent-ready-site. Not technical SEO (seo-audit) or JSON-LD (schema)."
---

# Nebi AI visibility

One program, many skills. This file holds only what no installed skill covers. Everything else is a
route. Never copy upstream instructions in here; load the skill instead.

## Route first

| Job | Owner | Notes |
|---|---|---|
| First audit of a brand: prompts, answers, scoring, accuracy, why competitors win, site check, report | `openaeo:openaeo` (plugin, upstream) | Its `aeo/` folder is the shared data layout. Don't edit its files. |
| What gets cited and why, content patterns, llms.txt worth, platform differences | `ai-seo` | Its `references/agent-readiness.md` is the audit checklist for agents. |
| Indexing, canonicals, hreflang, Core Web Vitals, local SEO | `seo-audit`, `core-web-vitals` | |
| JSON-LD (Product, Offer, Organization, LocalBusiness) | `schema` | |
| Making a site agent-readable: llms.txt, Markdown twins, Link headers, real 404s, verify script | `agent-ready-site` (mblode, installed 2026-12-04) | Its `scripts/check-surfaces.sh` verifies a local or live origin. |
| WebMCP tools (`document.modelContext`, `toolname` forms) | `modern-web-guidance` (Chrome), `build-webmcp-tools` (Chrome Labs) | Origin trial in Chrome; Shopify ships it on checkout already. |
| Semantic HTML and the accessibility tree browser agents read | `accessibility`, `web-quality-audit` | |
| Real buyer words for prompts and themes | `search-term-miner`, `tikhub` (Reddit, TikTok) | |
| Pages the answers cite, competitor pages, lists | `firecrawl-scrape`, `firecrawl-search`, `scrapling-official` | |
| AI referral and conversion tracking | `analytics`, `conversion-tracking` | |
| Copy for articles and fixes | `copywriting`, then `humanizer` | Nebi's writing rules apply. |

## Repeat runs (what openaeo leaves out)

`scripts/aeo_layer.py` works on the same `aeo/` folder. Python standard library; run it with `python3 -I`.

1. Keep `aeo/prompts.md` fixed between runs. A changed prompt set breaks every comparison; version it
   (`prompts-v2.md`) instead of editing.
2. Collect Claude answers clean: `aeo_layer.py collect aeo --samples 3 [--locale NL]`. Each run is an
   empty temp dir with `--setting-sources project --strict-mcp-config --disable-slash-commands` and only
   WebSearch and WebFetch. Check `--dry-run` first. Cost is plan usage; about $0.11 a prompt on the script's default model
   (measured 2026-12-04, 8 prompts, $0.85). Keep one model for a whole
   series: the script pins a full id, and each `collect-*.json` logs the model that ran. A series begun before
   2026-12-21 ran on an older one: pass that log's id with `--model`, or start a new baseline.
3. `--locale` only adds an "I live in ..." line. It is not a real location. Real country checks still
   need a hand run from that country (openaeo Step 2) and stay in their own `<engine>-<country>` folder.
4. ChatGPT, Gemini, Perplexity, AI Mode and Copilot stay hand-collected through openaeo's paste pack.
   Don't script the consumer apps: OpenAI's terms bar extracting output "automatically or
   programmatically" (Terms of Use, effective 2026-01-01; other apps' terms not checked), and API
   answers differ from what buyers see.
   To cut friction: paste only the 10 prompts closest to buying, 1 engine a month in rotation.
5. Score every sample with upstream `score_answers.py aeo --answers aeo/answers-sN`, fill `recommended`
   by hand, rescore. Then:
   - `aeo_layer.py stability aeo` writes `stability.json`: per-prompt k of n and a 95% interval. A
     difference inside the interval is noise. Report "named 2 of 3", never a single yes or no.
   - `aeo_layer.py discover aeo` writes `discovered.json`: brands recommended in 2+ answers that
     brand.json doesn't track. Add the real ones with their domain and rescore.
   - `aeo_layer.py export aeo --date YYYY-MM-DD` writes `export.jsonl`, one row per answer and brand,
     for dashboards, sheets or the site-stats project.
6. Known upstream gaps to work around (report them upstream, don't patch the plugin):
   - A brand whose name is a domain (`bol.com`) written as a Markdown link label is blanked as a
     citation label and not counted as named. Trust the hand-filled `recommended` list for those.
   - `site_check.py` crawls without a pause. Shopify answers 429 after a few pages, which it reports as
     site problems. Use `--crawl 0` on Shopify stores and spot-check pages with curl 3 to 5 s apart.
   - `site_check.py` is https-only, so it can't test a local build. Use `agent-ready-site`'s
     `check-surfaces.sh --origin http://localhost:PORT` there.
   - A single-page app answers 200 with its HTML shell for every path, so `/pricing` and `/llms.txt`
     "exist". Read the content type before trusting a 200.

## LLMO content engine (monthly)

Google says AI search needs no special tactics beyond normal SEO, ignores llms.txt and needs no special
schema (Search Central, updated 2026-12-02). So the content engine is plain SEO done steadily:

- **Themes.** Pick 3 or 4 fixed themes per business from real non-brand search language: Search
  Console queries, `search-term-miner`, Reddit and TikTok via `tikhub`. Write the theme list into
  `aeo/themes.md` with the evidence for each. Don't change themes inside the first 12 months.
- **Articles.** One helpful article per working day or week, as capacity allows. Each one answers the
  question in the first lines, then adds what only the operator knows (stock, sizes, fitting, care,
  delivery reality), then one plain call to action. Nebi or the shop checks every fact before it goes
  live. Local businesses add the nearby towns buyers actually search.
- **Listings.** Name, address, phone, hours and assortment identical everywhere: Google Business
  Profile, Maps, review sites, marketplaces. Answers check facts there, and so do buyers.
- **Monthly review.** Search Console (impressions, clicks, queries per theme), GA4 conversions and AI
  referrals (`analytics`), plus one `aeo_layer` rerun. Log it in `aeo/monthly/YYYY-MM.md`.
- **Drop diagnosis, before any reaction.** Compare against 16 months of Search Console, check Google
  Trends for the season, check a Google update date, then the site (`seo-audit`). Only a drop that
  survives all four gets a fix.
- **Expectations.** In the source case, AI referrals stayed in single digits while search grew; buyers
  checked the answer on Google and Maps. Judge the engine by search impressions, clicks and sales,
  not by ChatGPT referral counts.

## New Nebi site checklist

Before launch, and after any rebuild:

1. Core content, prices and stock as plain text in the first HTML response. Single-page apps need
   prerendering or server rendering; a canvas or client-only page has nothing to read.
2. robots.txt: one `User-agent: *` allow. Add named groups only for a deliberate training opt-out
   (`GPTBot`, `ClaudeBot`, `Google-Extended`). Keep `OAI-SearchBot`, `Claude-SearchBot`,
   `Claude-User`, `PerplexityBot` and Googlebot allowed. Check the CDN separately (openaeo site check).
3. Real 404s for unknown paths, and 429 with Retry-After instead of a challenge page.
4. Organization or LocalBusiness JSON-LD plus Product and Offer on stores (`schema`), with every key
   fact also visible as text.
5. llms.txt and a Markdown copy of key pages, linked from the head (`rel="describedby"`,
   `rel="alternate" type="text/markdown"`). Google ignores both; other agents use them. On Cloudflare
   Pro and up, Markdown for Agents does the conversion at the edge.
6. Stores: Shopify already ships llms.txt agent instructions, UCP at `/.well-known/ucp`, an
   agents.md sitemap and WebMCP on checkout. Check that they're live; don't rebuild them.
7. Verify with curl: status, content type and body for every surface you touched.

## Output

Every run writes under `aeo/`: answers, `results*.json`, `stability.json`, `discovered.json`,
`export.jsonl`, `collect-*.json` (model, flags, cost) and a dated note. Every number in a report says
how many engines and samples it rests on.
