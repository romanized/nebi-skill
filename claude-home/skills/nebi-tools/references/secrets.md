# Secrets hub: where every key, token and login lives

The one index for "where is the key, password, token or permission for X". It lists file names, variable names and owners only. This file is in a public repo: never add a value, account ID, client ID, email or username here.

The hub folder is `~/.agents/nebi/secrets/` (folder mode 700, every file 600). It sits outside every repo on purpose.

## Files in the hub

| File | Holds (names only) | Owner / reader | How to load |
|---|---|---|---|
| `tools.env` | The shared API keys; the full name list is in [catalog.md](catalog.md#keys-in-toolsenv-names-only) | every nebi-tools script, any project | Scripts read the environment first, then this file. For a CLI: `set -a; . ~/.agents/nebi/secrets/tools.env; set +a; <command>` |
| `railway.env` | `RAILWAY_WS1_ID`, `RAILWAY_WS1_TOKEN`, `RAILWAY_WS2_ID`, `RAILWAY_WS2_TOKEN` | any project on Railway; the file's header says which workspace holds what | Same `set -a` pattern; GraphQL with `Authorization: Bearer`, or `railway api` |
| `vault.json` | Login index: domains, usernames, 2FA type, projects. No passwords. | `node ~/.claude/nebi/vault.mjs` | Through `vault.mjs` only (see **Logins** in SKILL.md). Passwords and TOTP secrets are in the macOS login Keychain, service `nebi-vault`. |
| `karpet24-shopify.env` | `SHOPIFY_TOKEN` | Karpet24 `tools/` | read by the owning tool |
| `karpet24-merinos-app.env` | `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | the Merinos Shopify app (karpet24-merinos) | read by the owning app |
| `merinos-api.json`, `merinos-server.crt` | Merinos API login (`email`, `password`, `did`) and the server certificate it pins | Karpet24 Merinos tools | read by the owning tool |
| `karpet24-bol.json`, `karpet24be-bol.json`, `thecarpet-bol.json` | per-shop bol `retailer` and `advertising` `client_id` / `client_secret` | Karpet24 bol tools and bridges | read by the owning tool |
| `karpet24-bol-watchdog-token.txt`, `karpet24-bol-alerts-backup-*.json` | bol watchdog token; a backup of the alert config | Karpet24 bol watchdog | read by the owning tool |
| `karpet24-beslist.env` | `BESLIST_API_KEY` | karpet24-beslist-feed | read by the owning tool |
| `suno-oauth.json` | Suno OAuth client registration and tokens (`client`, `tokens`) | music project `tools/suno_login.py` | refreshed by that script |
| `tiktok-shopify-bridge.env`, `tiktok-shopify-bridge.bootstrap.env` | `TIKTOK_AUTHORIZATIONS`; `TIKTOK_APP_KEY`, `TIKTOK_APP_SECRET`, `TIKTOK_AUTHORIZATION_ID` | snapshot of the first TikTok Shop bridge (ecommerce-workspace `output/2026-09-21-tiktok-shopify-bridge/runtime/` now holds symlinks to these). The authorizations in it are stale. | The bridge refuses symlinked credential files, so the old folder no longer runs, as its `MOVED-2026-11-11.md` asks. |
| `ugc-ai-dashboard/` | the UGC AI dashboard's `.env` files (`dashboard/`, `landing-page/`) | that app | copy into the app checkout when running it locally |

## Credentials that live elsewhere on purpose

| What | Where | Why not in the hub |
|---|---|---|
| Live TikTok Shop bridge tokens (`TIKTOK_AUTHORIZATIONS`, plus `SHOPIFY_ACCESS_TOKEN` in `.env.shopify`) | `~/.agents/nebi/projects/karpet24-*/work/tiktok-bridge/runtime/`, run by launchd `nl.karpet24.tiktok-order-alert` | The tokens rotate on every refresh and the bridge rewrites the file atomically and refuses symlinks. Never copy or move them; a refresh from a stale copy can invalidate the live ones. |
| rapidsneakers TikTok order alert's Shopify token cache | cnlsneakers `growth/b-tiktok/alert/state/shop.env`, run by launchd `com.nebi.rapidsneakers-tiktok-order-alert` | A cache the alert writes itself |
| Claude Code logins, including MCP OAuth (Tilion, Railway, Shopify and other connectors) | macOS login Keychain: service `Claude Code-credentials` for `~/.claude`, `Claude Code-credentials-<suffix>` for each other config dir (`~/.claude-max2`, `~/.claude-team`, `~/.claude-team2`) | Claude Code owns them per account. Re-authenticate with `/mcp` or `/login` in a session on that account; never read or edit the entries. |
| Firecrawl cloud login | the Firecrawl CLI's own store | the CLI owns it |
| Per-project app secrets (`.env` in a repo) | that repo, git-ignored | belongs to the project; move a key here when more than one project needs it |

## Use a secret

- Load it into the one command that needs it (environment first, then the file). Never print a value, `cat` a file, paste a key into a project file, a commit, a report or a message to another session.
- For a site login use `vault.mjs fill`, which types the password into the page without it entering the transcript.
- Nebi hands agents these files on purpose; reading them to do the job is fine.

## Add a new one

1. A shared API key: add `NAME=value` to `tools.env`, then add the name (never the value) to the catalog's **Keys in tools.env** line.
2. A credential owned by one project or shop: a new file `<project>-<service>.env` (or `.json`) in the hub, `chmod 600`, and a row in the first table above.
3. A site login: `vault.mjs add <id> --domain d --username u [--totp]`, password on stdin.
4. Credentials that must stay where a running service writes them: a row in the second table, path and owner only.

## Leak guard for nebi-skill

nebi-skill is public. Its pre-commit hook (`.githooks/pre-commit`, which runs `scripts/secret-guard.mjs`) refuses a commit when the staged additions contain any exact value from the hub's `.env`, `.json` and `.txt` files (vault usernames included) or a high-confidence secret pattern (private key blocks, `sk-`, `ghp_`, `xox`, AWS, Google, Shopify, JWT and long bearer tokens). It names the file, line and the hub file and key, never the value. A fresh clone enables it once with `git config core.hooksPath .githooks`; `node scripts/secret-guard.mjs --all` audits every tracked file.
