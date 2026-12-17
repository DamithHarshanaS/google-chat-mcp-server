# google-chat-mcp-server

A **read-only** [Model Context Protocol](https://modelcontextprotocol.io) server that gives Claude (or any MCP client) access to **your own Google Chat**: spaces, messages, threads and text search. It signs in as you with OAuth, so it only sees the spaces, group chats and DMs you are a member of.

Every response passes through a built-in sanitizer that masks email addresses, IP addresses, phone numbers, tokens and pasted credentials before the text reaches the model.

> The server has **no write tools**. It cannot post, edit, delete or react to messages.

---

## Tools

| Tool | What it does |
|---|---|
| `gchat_list_spaces` | Lists your spaces, group chats and DMs, most recently active first. `nameContains` finds a space by name; `spaceType` filters by `SPACE`, `GROUP_CHAT` or `DIRECT_MESSAGE`. |
| `gchat_get_space` | Shows the details of one space: name, type, description, threading and last activity. |
| `gchat_list_messages` | Lists the messages in a space, optionally with `after` / `before` dates, newest or oldest first. Paginated with `pageToken`. |
| `gchat_get_thread` | Returns every message in one thread, oldest first. |
| `gchat_get_message` | Returns one message by its resource name. |
| `gchat_search_messages` | Text search within one space: case-insensitive, and every word in the query must match. It scans newest-first up to `maxScan` messages and stops early once it has `maxResults` matches. |
| `gchat_find_direct_message` | Finds your 1:1 DM with a person, by name, name prefix or email. DMs have no name, so `gchat_list_spaces` can't find them. If several people match, all are returned so the assistant can ask which one you meant. |

You can refer to a space in any of these forms:
- `spaces/AAAA…`
- the bare ID `AAAA…`
- a Chat URL copied from the browser: `https://mail.google.com/chat/u/0/#chat/space/AAAA…`, `…/dm/AAAA…` or `https://chat.google.com/room/AAAA…`

Passing a space *name* in place of an ID returns a hint to look the ID up with `gchat_list_spaces`.

**Dates** for `after` / `before` take `2026-11-17` (local midnight) or a full ISO 8601 timestamp. Both bounds are exclusive, and `after` must be earlier than `before`. A message's own `createTime` can be passed back unchanged as `after` to fetch only newer messages. When paging with `pageToken`, keep the other arguments unchanged.

**DMs** appear in `gchat_list_spaces` without a name, because naming them would need the extra `chat.memberships.readonly` scope. Use `gchat_find_direct_message` instead.

Each message comes back with its time, sender name, thread, whether it is a thread reply, its text and its attachment names. Sender IDs are turned into display names through the People API when it is available.

**Example prompts**
- "List my Google Chat spaces with 'release' in the name."
- "Summarise the Platform space for the last two weeks."
- "Search the Platform space for 'rollback' since 1 Nov."
- "Read the full thread behind that message."
- "What did Alex and I discuss in our DM last week?"

---

## Setup

You need Node.js 18+ and a Google Workspace account. The Chat API doesn't work with consumer `@gmail.com` accounts.

### 1. Create a Google Cloud project
Use a project that **you own**, created while signed in with your **work (Workspace) account**: https://console.cloud.google.com/projectcreate

### 2. Enable two APIs in that project
- **Google Chat API**
- **People API**, used only to turn sender IDs into names. Optional, but without it senders show as `users/123…`.

### 3. Configure the Chat API (required)
Go to **Google Chat API → Configuration**, fill in the fields below, and click **Save**.

| Field | Example |
|---|---|
| App name | `Chat Reader` |
| Avatar URL | `https://developers.google.com/chat/images/quickstart-app-avatar.png` |
| Description | `Read-only Chat access for an MCP client` |
| Interactive features | Off |

The Chat API rejects every call until this page is saved, even for read-only user access.

### 4. Create the OAuth consent screen and client
Go to **Google Auth Platform** (or **APIs & Services → OAuth consent screen**).
1. **Get started:** enter an app name and support email, and set the **Audience** to **Internal**. If you can't choose Internal, use External and add yourself as a test user.
2. **Clients → Create client:** choose **Desktop app**, then **Download JSON**.

### 5. Install, configure and sign in
```bash
git clone <this-repo-url> google-chat-mcp-server
cd google-chat-mcp-server
npm install
npm run build
cp config.json.example config.json
```
Copy `client_id` and `client_secret` from the downloaded JSON into `config.json`, then run:
```bash
npm run setup-auth
```
A browser opens with an account chooser. **Pick your work account** and approve the three read-only permissions:
- `chat.spaces.readonly`
- `chat.messages.readonly`
- `directory.readonly`

If you untick a Chat permission, setup refuses to save the tokens and asks you to try again. If you untick only `directory.readonly`, it still works, but senders show as user IDs and `gchat_find_direct_message` needs an email address. The tokens are saved to `config.json` with file mode `600`. **`config.json` is git-ignored. Never commit it or share it.**

### 6. Register the server with your MCP client

**Claude Code:**
```bash
claude mcp add google-chat -- node /absolute/path/to/google-chat-mcp-server/dist/index.js
```
Or add it to `.mcp.json` yourself:
```json
{
  "mcpServers": {
    "google-chat": {
      "command": "node",
      "args": ["/absolute/path/to/google-chat-mcp-server/dist/index.js"]
    }
  }
}
```
**Claude Desktop:** add the same block under `mcpServers` in `claude_desktop_config.json`.

Restart the client. The seven `gchat_*` tools should appear.

### Configuration options
| Setting | Purpose |
|---|---|
| `GOOGLE_CHAT_CONFIG=/path/to/config.json` | Keep the credentials outside the repo |
| `GOOGLE_CHAT_SANITIZE=false` | Turn off the built-in sanitizer (not recommended) |
| `GOOGLE_CHAT_LOG_DIR=/path` | Where the server writes its own log file (default `./logs`, git-ignored). Set to `none` to disable file logging. Startup failures and crashes are always written there, so a "failed" server in your MCP client has a reason you can read. |
| `logging.level` in `config.json` | `error` / `warn` / `info` / `debug`. Logs go to stderr only, because stdout carries the MCP protocol. |
| `logging.enable_request_log` | Write per-call NDJSON request logs to `logging.request_log_dir`, rotated daily and kept for 14 days |

---

## Troubleshooting

These are the errors we hit while setting it up, and the fix for each.

| Symptom | Cause | Fix |
|---|---|---|
| `Error 403: org_internal`, "can only be used within its organization" | The browser signed in with a **personal** Google account, but the OAuth app is Internal to your Workspace | Run `npm run setup-auth` again and pick the **work** account in the chooser. The script always shows the chooser. |
| `403 Google Chat API has not been used in project … or it is disabled` | The Chat API isn't enabled in the project that owns the OAuth client | Enable it (step 2), wait a few minutes and retry |
| "You need additional access to the project" (`resourcemanager.projects.get`) in Cloud Console | The OAuth client belongs to a project you don't own, e.g. one reused from another tool | Create your own project (step 1) and its own Desktop client. Or ask the project owner to do steps 2–3. |
| Chat API calls fail even though the API is enabled | The Chat API **Configuration** page was never saved | Do step 3 |
| `admin_policy_enforced` | Your Workspace admin blocks unverified apps or the Chat scopes | Ask IT to allow the OAuth client ID |
| Senders show as `users/123…` | The People API isn't enabled, or `directory.readonly` wasn't granted | Enable the People API and run `npm run setup-auth` again |
| Tools reply "not authorised" / `No tokens found` | Sign-in hasn't been run | `npm run setup-auth`, then restart the client. The server still starts without tokens, so the tools can tell you this. |
| `invalid_grant` after about a week | The consent screen is in **Testing** status, so Google expires refresh tokens after 7 days | Set the audience to Internal (or publish the app), then run `npm run setup-auth` again |
| Google returns no refresh token | Consent was granted before without offline access | Remove the app at https://myaccount.google.com/permissions and run setup-auth again |

---

## What we built and why

The server started as an internal tool for reading project discussion spaces, so an AI assistant could catch up on a long-running engagement. These are the main design choices:

1. **Read-only by design.** It requests only the `*.readonly` Chat scopes plus `directory.readonly`, and registers no write tools. The worst it can do is read what you can already read.
2. **User authentication, not a service account.** It sees exactly what you see, with no domain-wide delegation and no admin setup beyond optionally allowing the OAuth client.
3. **Loopback OAuth flow.** Google retired the out-of-band copy/paste flow. `setup-auth` starts a one-shot listener on `127.0.0.1` on a random port, checks the `state` value against CSRF, saves the tokens with mode `600`, and **always shows the account chooser**. We added the chooser after first signing in with the wrong (personal) account by accident.
4. **Automatic token refresh.** Refreshed tokens are written back to `config.json`, so you sign in once. Writes are **atomic** (temp file plus rename, mode `600`), so a second server process or `setup-auth` never reads a half-written file.
5. **Sender names.** With user auth, Chat often leaves `sender.displayName` empty. Names are looked up through the People API, **batched** (one `people.getBatchGet` call per 200 unique senders instead of one per message) and cached across calls for 6 hours. If the permission is missing, lookups turn themselves off instead of failing every call. Email addresses are never returned.
6. **Built-in sanitizer** (`src/utils/sanitizer.ts`). Chat is full of pasted emails, IPs, tokens and credentials, so every response is masked before it reaches the model. We tuned it after hitting false positives:
   - **CVE / GHSA IDs** (`CVE-2026-12345`) were being masked as phone numbers. They are now protected.
   - **Dotted version numbers** (`app-4.6.0.51`, `version 4.6.0.51`) were being masked as IPs. They are now protected when there is context.
   - **ISO dates and timestamps** are protected.
   - Phone numbers are matched only with an explicit `+` country prefix, to keep false positives low.
7. **Forgiving inputs.** Spaces can be given as a resource name, a bare ID or a pasted browser URL. Dates can be `2026-11-17` or full ISO 8601. A bare date means **local midnight** on your machine, not UTC midnight, so "since 17 Nov" doesn't shift by your time-zone offset.
8. **Search without admin rights.** Chat's native message search isn't available to normal user OAuth clients. `gchat_search_messages` pages through history newest-first, matches locally, stops as soon as it has enough matches, and tells you if older history was left unscanned.
9. **Finding DMs by person.** DMs have no display name, so `gchat_find_direct_message` looks the person up in your Workspace directory and returns the matching DM space.
10. **Bugs found in real use and fixed:**
    - The Chat API's server-side `spaceType` filter silently dropped inline-threaded spaces (179 of 421), so filtering is now done locally.
    - `after: <a message's createTime>` returned that same message again, because `toISOString()` cut microseconds. Full RFC 3339 timestamps are now passed through unchanged.
    - Filters use the documented `create_time` field spelling.
11. **Fails helpfully.** The server starts even without tokens, and the tools then return the exact fix. Expired or revoked tokens (`invalid_grant`, including the 7-day expiry in Testing mode), a rejected OAuth client, a disabled API and a missing Chat app configuration are turned into actionable messages. Startup errors and crashes go to a log file, and config parse errors never echo file contents that could contain secrets.
12. **Logging that doesn't break MCP.** All logs go to stderr. Tool inputs are redacted for key / token / secret / password fields before they are logged.

We validated it end to end against a real Workspace account by listing about a thousand spaces and reading the full history of a busy space: about 3,000 messages across 40+ spaces, with names resolved and sensitive values masked.

## Limitations
- **Search scans `maxScan` messages** (default 1,000, maximum 5,000) per call. Narrow very old or very busy spaces with `after` / `before`.
- **Card messages** are returned as their fallback text. Attachments are listed by name only and are not downloaded.
- **The sanitizer is best-effort.** It can miss unusual formats, and a bare four-part number with no context is treated as an IP address. Review anything before sharing it further.
- **The Chat API has per-user quotas.** Very large exports may need pauses.

## Project layout
```
src/
  index.ts             MCP server bootstrap (stdio)
  auth.ts              OAuth2 client and token refresh/persistence
  config.ts            config.json loading and validation (zod)
  logger.ts            winston, stderr only, optional request log
  tools/chat.ts        the seven gchat_* tools
  utils/sanitizer.ts   PII/secret masking
  utils/toolWrapper.ts timing, logging, sanitizing, error normalisation
scripts/setup-auth.ts  one-time browser sign-in
```

## License
MIT. See [LICENSE](LICENSE).
