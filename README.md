# zulip-mcp

A self-hosted [Model Context Protocol](https://modelcontextprotocol.io) server that lets any MCP-capable AI (Claude, ChatGPT, Grok, …) read and act on **your** Zulip account: catch up on unread messages, summarise channels, post to topics (or create new ones), react, schedule messages, and optionally moderate.

Built to be **secure, fast and lightweight**:

| | |
|---|---|
| Runtime | Node 24, two bundled files (`dist/server.mjs`, `dist/cli.mjs`), no `node_modules` in the image |
| Image | ~51 MB compressed, Alpine + `node` only (no npm/yarn/corepack), runs as UID 1000 |
| Memory | ~40 MB idle (`--max-old-space-size=96`, container limit 128 MB) |
| Runtime deps | `@modelcontextprotocol/sdk` + `zod` |
| Transport | Streamable HTTP (stateless, JSON responses) at `/mcp`, plus stdio for local use |

## Security model

- **Two ways to authenticate, both scoped**
  - **OAuth 2.1**: authorization code with PKCE (S256 only), Dynamic Client Registration, RFC 9728 and RFC 8414 metadata, and RFC 8707 audience binding. Use this for claude.ai and ChatGPT. The consent page needs your passphrase (argon2id) **and** a TOTP code. You choose the scopes there, and admin is never pre-selected.
    - Access tokens last 1 hour. Refresh tokens rotate on every use, and replaying an old one revokes the whole token family.
    - Redirect URIs must exactly match an allowlist.
  - **Static API tokens** (`zmcp_pat_…`): for Claude Code, the Claude, OpenAI and xAI APIs, and scripts. You create them with the CLI. Only SHA-256 hashes are stored, and each token can be revoked or given an expiry.
- **Three permission tiers**
  - `zulip:read`
  - `zulip:write`, which includes read
  - `zulip:admin`: destructive tools. These exist only if `ENABLE_ADMIN_TOOLS=true`, and they also require a `confirm` argument that repeats the target.
- **Scope checks run twice:** when tools are listed and again when one is called. A tool outside the caller's scope gets the same response as a tool that doesn't exist.
- **Protection against prompt injection from Zulip content.** Every message, name and topic returned to the model is wrapped in `<untrusted_zulip_*>` tags, and attempts to break out of the wrapper are escaped. The server instructions tell the model to treat that content as data.
- **Request and network checks**
  - Host-header check (blocks DNS rebinding), Origin allowlist, body size limits, and per-token and per-endpoint rate limits.
  - Login lockout with backoff, CSRF protection, and a strict CSP on the login page.
- **No SSRF.** The Zulip origin is fixed by config, every API path comes from code, ids are checked to be integers, and requests use `redirect: 'error'` so your Zulip credentials can't follow a redirect to another host.
- **Audit log** (JSON lines) for every tool call and auth event. It records tool, scope, principal, ids, sizes, outcome and latency, and never message bodies or tokens.
- **Container hardening:** read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, memory and pid limits. It listens only on `127.0.0.1`, with Apache in front for HTTPS.

## Tools

| Scope | Tools |
|---|---|
| read | `zulip_get_me`, `zulip_search_messages` (channel/topic/sender/DM/full-text/`is:`/`has:`/`since`), `zulip_get_message`, `zulip_get_unread_summary`, `zulip_list_channels`, `zulip_get_channel`, `zulip_list_topics`, `zulip_list_users`, `zulip_get_user`, `zulip_get_user_presence`, `zulip_list_user_groups`, `zulip_get_file`, `zulip_list_scheduled_messages`, `zulip_list_drafts` |
| write | `zulip_send_channel_message` (a new topic name creates the topic), `zulip_send_direct_message`, `zulip_edit_message`, `zulip_add_reaction`, `zulip_remove_reaction`, `zulip_update_message_flags`, `zulip_mark_as_read`, `zulip_create_channel`, `zulip_subscribe`, `zulip_set_topic_visibility`, `zulip_set_my_status`, `zulip_upload_file`, `zulip_schedule_message`, `zulip_update_scheduled_message`, `zulip_delete_scheduled_message`, `zulip_create_draft`, `zulip_update_draft`, `zulip_delete_draft` |
| admin | `zulip_delete_message`, `zulip_move_messages` (move or rename topics), `zulip_resolve_topic`, `zulip_delete_topic`, `zulip_unsubscribe`, `zulip_update_channel`, `zulip_archive_channel`, `zulip_create_user_group`, `zulip_update_user_group_members`, `zulip_deactivate_user_group` |
| optional | `search` and `fetch` (shaped for ChatGPT deep research; set `CHATGPT_COMPAT_TOOLS=true`) |
| worklog | `worklog_save`, `worklog_list`, `worklog_move`, `worklog_remove`, `worklog_preview_report`, `worklog_post_report` (granted by `worklog`, and also by `zulip:write`) |

## Daily work log

Tell any connected AI "remember this chat" (or "save this for yesterday", "note that I had a client meeting") and it saves a short summary of what got done to your work log. Every evening the server turns that day's entries into your daily report and posts it to Zulip.

- **When:** at `WORKLOG_REPORT_TIME` (default 18:00) in `WORKLOG_TIMEZONE` (default Asia/Kabul). `WORKLOG_REPORT_LEAD_MINUTES` (default 30) before that, the report is created in Zulip as a **scheduled message**, so you can edit or cancel it in Zulip until it sends. Saves after that update it in place, unless you edited it yourself; then it is left alone.
- **Where:** channel `WORKLOG_REPORT_CHANNEL` (default `Daily Reports`; the channel must exist), topic `WORKLOG_REPORT_TOPIC` (default `{day} {month} - {year}`, e.g. `13 Dec - 2026`; `{date}` gives `13 Dec 2026`). The message uses the team layout: a `**13 Dec Tasks:**` heading, one `**Project – Subject:**` bullet per saved chat, and a `**Pending:**` section. Set the channel to empty to keep the log without posting.
- **Days with nothing saved** post nothing. If the server was down at report time, the report is sent when it's back, the same day.
- **Retention:** entries are deleted after `WORKLOG_RETENTION_DAYS` (default 7). Posted reports stay in Zulip.
- **Privacy:** the AI writes the summary; the server never sees your chats. Tokens, passwords, keys and IP addresses are removed from entries when saved. Entries live in the same SQLite volume as the auth data.
- **Access:** a token with only the `worklog` scope can use the work log and nothing else in Zulip, which is a good fit for ChatGPT or claude.ai.

## Deploy on the VPS (aaPanel/Apache + Docker)

1. **Zulip API key:** in Zulip, go to *Personal settings → Account & privacy → API key*. Use your own account to get "everything I can do", or create a bot account to limit access.
2. **DNS and HTTPS:** create a subdomain such as `zulip-mcp.cyborgtech.co`, add the site in aaPanel, issue a Let's Encrypt certificate, and paste [`deploy/apache-vhost.conf.example`](deploy/apache-vhost.conf.example) into its HTTPS vhost. It proxies to `127.0.0.1:8787` with `ProxyPreserveHost On`.
3. **Server files:**
   ```bash
   sudo mkdir -p /opt/zulip-mcp && cd /opt/zulip-mcp
   # copy deploy/compose.yaml and deploy/deploy.sh here, and .env.example as .env
   sudo chmod 600 .env && sudo chmod +x deploy.sh
   ```
4. **Secrets for `.env`:**
   ```bash
   docker run --rm -it ghcr.io/snavid-dev/zulip-mcp node dist/cli.mjs hash-passphrase
   docker run --rm ghcr.io/snavid-dev/zulip-mcp node dist/cli.mjs totp-setup --account me
   docker run --rm ghcr.io/snavid-dev/zulip-mcp node dist/cli.mjs cookie-secret
   ```
   Scan the `otpauth://` URI with your authenticator app.
5. **GitHub Actions secrets:** `SERVER_HOST`, `SERVER_USER`, `SERVER_SSH_KEY`. After that, every push to `main` builds the image, pushes it to `ghcr.io/snavid-dev/zulip-mcp`, and runs `deploy.sh`. The script pulls the image by digest, starts it, waits for the health check, and rolls back if it fails.
6. **API tokens** for non-OAuth clients:
   ```bash
   docker exec zulip-mcp node dist/cli.mjs token create --name claude-code --scopes zulip:read,zulip:write
   docker exec zulip-mcp node dist/cli.mjs token list
   docker exec zulip-mcp node dist/cli.mjs token revoke <id>
   docker exec zulip-mcp node dist/cli.mjs clients list     # OAuth clients (claude.ai, ChatGPT…)
   docker exec zulip-mcp node dist/cli.mjs backup /data/backup.db
   ```

## Connect your AI

Throughout, the MCP URL is `https://zulip-mcp.example.com/mcp`.

- **claude.ai / Claude desktop:** *Settings → Connectors → Add custom connector*, then paste the URL. You'll be sent to the login page: enter your passphrase and TOTP code and choose scopes.
- **ChatGPT:** *Settings → Apps & Connectors → Advanced → Developer mode*, then create a connector with the URL and OAuth authentication.
- **Claude Code:**
  ```bash
  claude mcp add --transport http zulip https://zulip-mcp.example.com/mcp --header "Authorization: Bearer zmcp_pat_…"
  ```
  You can also leave out `--header` and sign in with OAuth (uses a loopback redirect).
- **Claude API:** add `mcp_servers: [{ "type": "url", "url": "<MCP URL>", "name": "zulip", "authorization_token": "zmcp_pat_…" }]` to the Messages request, with the MCP connector beta header.
- **OpenAI Responses API:** add the tool `{ "type": "mcp", "server_label": "zulip", "server_url": "<MCP URL>", "headers": { "Authorization": "Bearer zmcp_pat_…" } }`.
- **xAI (Grok) API:** add a remote MCP tool with `server_url` set to the MCP URL and the bearer token in its authorization/headers field (see xAI's remote MCP docs).
- **Local stdio (no network):**
  ```bash
  MCP_TRANSPORT=stdio ZULIP_SITE=… ZULIP_EMAIL=… ZULIP_API_KEY=… node dist/server.mjs
  ```

Use a separate token for each client so each one can be revoked on its own.

## Development

You don't need Node installed locally; everything runs in Docker:

```bash
docker run --rm -v "$PWD":/app -w /app node:24-alpine sh -c "npm ci && npm run typecheck && npm run lint && npm test && npm run build"
docker build -t zulip-mcp:dev .
```

`test/` contains:
- Unit tests: TOTP RFC 6238 test vectors, passphrase hashing, the redirect allowlist, scopes, and untrusted-content escaping.
- Integration tests against an in-process fake Zulip:
  - Tools over real MCP clients.
  - The full OAuth flow: DCR, authorize, login, token, PKCE, single-use codes, refresh rotation and reuse revocation, audience binding.
  - Host, Origin and body-size guards.
  - Checks that tokens, API keys and message bodies never appear in the logs.

Layout: `src/config.ts` (env validation), `src/zulip/*` (hardened REST client, lookup cache, narrow builder), `src/tools/*` (tool definitions per scope), `src/mcp/*` (registry, formatting, server), `src/auth/*` (OAuth provider, login page, TOTP, passphrase, SQLite store, API tokens), `src/http/app.ts` (Express app and guards), `src/cli.ts` (admin CLI).
