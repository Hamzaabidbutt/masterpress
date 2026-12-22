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

3. The app opens a masterPress page in your browser. Sign in with your password or passkey if asked, check the app's name
   and where it will send you back to, choose what it may do, and select **Allow**:
   - **Whole website:** content, and also menus, logo, header, footer, sidebars, theme, CSS and settings;
   - **Content only:** posts, pages, media, terms and redirects;
   - **Read only.**

An app that was connected before the _Whole website_ choice existed keeps the access it had. Disconnect it and
connect it again to give it more.

There is nothing to copy by hand and no API key: the app gets its own tokens through OAuth. To cut an app off,
select **Disconnect** on the same account page; it loses access at once.

## What an app can do

| Read (every app)                                                | What for                                                |
| --------------------------------------------------------------- | ------------------------------------------------------- |
| `list_sites`, `describe_site`                                   | Your sites, their address, language and content types   |
| `list_posts`, `get_post`, `analyze_seo`                         | Posts and pages, as Markdown, HTML or JSON; SEO reports |
| `list_terms`, `list_media`, `list_redirects`, `list_not_found`  | Categories and tags, media, redirects, 404s             |
| `get_site_settings`, `get_theme`, `list_menus`, `list_comments` | How the site is set up now                              |
| `render_page`                                                   | A page as visitors get it, to check a change            |

| Content (Content only, Whole website)                            | What for                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------- |
| `create_post`, `update_post`, `duplicate_post`, `translate_post` | Write. A new post is a draft unless asked otherwise     |
| `trash_post`, `restore_post`, `delete_post`                      | Trash, back again, or gone for good                     |
| `bulk_update_posts`                                              | Publish, unpublish, trash or re-file many posts at once |
| `create_term`, `update_term`, `delete_term`                      | Categories, tags and other terms                        |
| `create_redirect`, `update_redirect`, `delete_redirects`         | Redirects                                               |
| `upload_media`, `update_media`, `delete_media`                   | Images from a web address or base64, alt text           |

| Site (Whole website)                                                  | What for                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------- |
| `update_site_settings`, `update_seo_settings`                         | Name, tagline, language, logo, favicon, front page, SEO   |
| `save_menu`, `delete_menu`                                            | Menus and where they show                                 |
| `update_theme`, `set_custom_css`, `apply_theme_preset`                | Colours, fonts, layout, your own CSS, a ready-made design |
| `save_theme_part`, `delete_theme_part`                                | Header, footer, sidebar widgets, inserted content         |
| `set_site_code`                                                       | Analytics, AdSense, code on every page, ads.txt           |
| `moderate_comments`, `reply_to_comment`, `update_discussion_settings` | Comments                                                  |
| `save_content_type`, `save_taxonomy`                                  | Custom content types and taxonomies                       |
| `clear_cache`                                                         | Rebuild every page on its next visit                      |

Your role still applies on top: a Contributor's app can write drafts but not publish, only an Admin's app can
change the theme, menus or settings, and an app sees only the sites you belong to. No app can manage users, domains,
backups or other apps.

Content goes in and out as Markdown by default. Ask for `html` or `json` to keep every block exactly: sections,
columns, FAQs, fold-outs, buttons, galleries, classes and ids survive being read, changed and sent back. Scripts,
iframes and inline styles are removed. An Admin's app can wrap code that must stay as written in
`<mp-html>…</mp-html>`.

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
    page is part of the admin and needs a signed-in session (password or passkey).
  - Tokens are bound to `https://<admin host>/mcp` (RFC 8707). Access tokens last 1 hour; refresh tokens last
    30 days and change on every use. A refresh token or code presented a second time (after a 30-second grace
    for retries) ends the whole connection. Only SHA-256 hashes of codes, tokens and client secrets are stored.
  - Scopes: `content:read`, `content:write` (includes reading) and `site:manage` (includes both). A read-only app that tries to write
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
