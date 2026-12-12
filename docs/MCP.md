# Connecting AI apps (MCP)

masterPress is an [MCP](https://modelcontextprotocol.io) server. AI apps that speak MCP over HTTP, such as
Claude, ChatGPT, Cursor, VS Code or Claude Code, can read and edit your sites. They act as you: your role on each
site decides what they can do, and every change goes through the same checks, audit log and publish pipeline
as the editor.

## Connect an app

1. In the admin, open **Your account → Connected AI apps** and copy the server address:
   `https://<your admin host>/mcp`.
2. Add it in the app as a remote MCP server (often under _Connectors_, _Integrations_ or _MCP servers_). For
   example, in Claude Code:

   ```bash
   claude mcp add --transport http masterpress https://admin.example.com/mcp
   ```

3. The app opens a masterPress page in your browser. Sign in with your passkey if asked, check the app's name
   and where it will send you back to, choose **Read only** or **Read and write**, and select **Allow**.

There is nothing to copy by hand and no API key: the app gets its own tokens through OAuth. To cut an app off,
select **Disconnect** on the same account page; it loses access at once.

## What an app can do

| Tool              | Needs          | What it does                                                                    |
| ----------------- | -------------- | ------------------------------------------------------------------------------- |
| `list_sites`      | read           | Your sites and your role on each. Every other tool takes a site id.             |
| `describe_site`   | read           | Address, language, content types, taxonomies, title template.                   |
| `list_posts`      | read           | Posts or pages, filtered by type, status or search, with paging.                |
| `get_post`        | read           | One post with content (Markdown, HTML or the editor's JSON), SEO fields, terms. |
| `list_terms`      | read           | Categories, tags and other terms, with ids.                                     |
| `analyze_seo`     | read           | The editor's SEO and readability analysis on a saved post.                      |
| `list_redirects`  | read           | The site's redirects.                                                           |
| `list_not_found`  | read           | Addresses visitors asked for that did not exist (404s).                         |
| `list_media`      | read           | The media library, with URLs and alt text.                                      |
| `create_post`     | read and write | A new post or page from Markdown, HTML or JSON. A draft unless asked otherwise. |
| `update_post`     | read and write | Changes only the fields passed; refuses if the post changed since it was read.  |
| `trash_post`      | read and write | Moves a post to the trash (restorable in the admin for 30 days).                |
| `create_term`     | read and write | A new category, tag or other term.                                              |
| `create_redirect` | read and write | A 301/302/307/308 redirect, or a 410 for a page that is gone.                   |

Your role still applies on top: a Contributor's app can write drafts but not publish, and an app sees only the
sites you belong to. Apps cannot manage users, sites, settings, appearance, backups or other apps, and cannot
upload media.

Content goes in and out as Markdown by default. Blocks Markdown has no syntax for (callouts, FAQs, buttons,
columns) come out in a readable form; ask for `json` to keep them exactly. Scripts, iframes and other unsafe
HTML in what an app sends are dropped, as they are in the editor.

## How it works

- **Endpoint:** `POST /mcp` on the admin host, Streamable HTTP with plain JSON responses (no SSE, no sessions).
  It speaks the 2026-07-28 protocol (stateless, every request self-describing, headers checked against the
  body) and the earlier 2025-11-25, 2025-06-18 and 2025-03-26 ones, which start with `initialize`.
- **Authorization:** OAuth 2.1, served by the Worker itself, with the tables in `migrations/0008_oauth.sql`.
  - Discovery: `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and
    `/.well-known/oauth-authorization-server` (RFC 8414). A request without a token gets a 401 whose
    `WWW-Authenticate` header points at them.
  - Apps identify themselves with a Client ID Metadata Document (an https URL, fetched once a day at most,
    with the same address guards as the link checker) or by registering at `/oauth/register` (RFC 7591;
    10 per hour per address; unused registrations are removed after 7 days).
  - Authorization code with PKCE (S256) only; `state` and `iss` (RFC 9207) come back to the app. The consent
    page is part of the admin and needs a passkey session, so passkeys stay the only way to sign in.
  - Tokens are bound to `https://<admin host>/mcp` (RFC 8707). Access tokens last 1 hour; refresh tokens last
    30 days and change on every use. A refresh token or code presented a second time (after a 30-second grace
    for retries) ends the whole connection. Only SHA-256 hashes of codes, tokens and client secrets are stored.
  - Scopes: `content:read`, and `content:write` (which includes reading). A read-only app that tries to write
    gets a 403 with `error="insufficient_scope"`, so it can ask you for more.
- **Tools call the admin API in-process** as the token's user. The request carries the user in a private
  in-memory map keyed by the request object, so nothing from the network can claim it; such requests skip
  the browser CSRF check, may only reach site content and `/auth/me`, and may only read when the scope is
  read-only.
- **Free-plan budget:** a tool call is one Worker request. Checking the token is one D1 read; each admin
  API call inside costs what the same action costs in the editor. An app is limited to 120 tool calls a
  minute per connection. Expired codes and tokens are removed by the nightly cron.
- **Audit log:** `oauth.authorize` when you approve an app, `oauth.revoke` when you disconnect one, and
  every change an app makes, under your name.

## Troubleshooting

- **"Cannot connect this app" in the browser:** the app's request was malformed, it is not registered, or it
  asked to send you back to an address it did not register. Nothing was approved.
- **The app says the server needs authorization again:** its refresh token expired (30 days unused) or the
  connection was disconnected or ended after a replayed token. Connect it again.
- **A tool answers "not found, or not visible to you":** you are not a member of that site, or your role
  cannot see that post.
- **Local development:** the server address is `http://localhost:8787/mcp`; tokens issued there only work there.
