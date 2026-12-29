# Multi-Google MCP

Connect multiple Google accounts to Claude Code at the same time. Read Gmail, send email, and manage Google Calendar across any number of accounts — personal, work, school, whatever.

Claude Code's built-in Google integrations only connect one account at a time. This is a local MCP server that fixes that.

---

## What You Get

A chat loads four tools (`google_find`, `google_read`, `google_write`, `google_send_share_delete`). The names below are the operations they run, each with an `account` argument ([how](#four-tools-or-the-full-list)). Drive, Slides and Sheets operations are in `src/tools/`.

**Gmail**
- `gmail_search` — search emails using Gmail query syntax
- `gmail_read` — read a specific email by ID
- `gmail_send` — send an email
- `gmail_draft` — create a draft; optional `cc`, `bcc`, `reply_to_message_id` (threads the draft), `forward_message_id` (forward block plus original attachments), `attachment_paths`
- `gmail_list_labels` — list all Gmail labels
- `gmail_list_drafts` — list drafts (ids, To, Subject, Date; no bodies)
- `gmail_update_draft` — replace a draft's content (same arguments as `gmail_draft` plus `draft_id`)
- `gmail_delete_draft` — delete a draft
- `gmail_list_attachments` — filename, MIME type, size and attachment id for a message
- `gmail_download_attachment` — save one attachment into an absolute `dest_dir` (refuses to overwrite; returns path and byte count), or return it inline without `dest_dir`
- `gmail_modify_labels` — add or remove labels (by name or id) on messages or a thread; `gmail_archive` and `gmail_mark_read` are thin wrappers. There is no message trash or delete tool.
- `gmail_read_thread` — every message in a thread with plain-text bodies
- `gmail_search_all` — search all (or chosen) accounts at once, grouped by account; one failing account does not fail the rest
- `gmail_trash`, `gmail_untrash` — move messages or threads to Trash and back (recoverable; there is still no permanent delete)
- `gmail_send_draft` — send an existing draft immediately
- `gmail_create_label`, `gmail_update_label`, `gmail_delete_label` — manage labels (name, visibility, colour)
- `gmail_list_filters`, `gmail_create_filter`, `gmail_delete_filter` — standing filters (`gmail.settings.basic`; `forward` only to an already-verified forwarding address)
- `gmail_list_forwarding_addresses`, `gmail_get_forwarding_address`, `gmail_get_auto_forwarding`, `gmail_get_imap`, `gmail_update_imap`, `gmail_get_pop`, `gmail_update_pop`, `gmail_get_language`, `gmail_update_language` — forwarding (read-only; Google restricts adding addresses, auto-forwarding changes and delegates to service accounts) and IMAP/POP/language settings
- `gmail_get_vacation`, `gmail_set_vacation` — auto-reply; `gmail_list_send_as`, `gmail_update_signature` — signatures
- `gmail_get_profile`, `gmail_list_history` — address, totals, historyId and recent mailbox changes
- Star, mark important and batch label changes need no extra tool: use `gmail_modify_labels` with `STARRED` / `IMPORTANT` and many `message_ids`.

**Tasks** (Google Tasks; needs the `tasks` scope)
- `tasks_list_lists`, `tasks_list` (`show_completed`, `show_hidden`, `due_min`/`due_max`), `tasks_get`, `tasks_create` (notes, due, `parent`), `tasks_update`, `tasks_complete` (`completed: false` reopens), `tasks_move` (reorder, reparent, move between lists), `tasks_delete`, `tasks_clear_completed`
- `tasks_create_list`, `tasks_rename_list`, `tasks_delete_list` (`tasks_delete` and `tasks_delete_list` are destructive)

**Contacts** (reads need `contacts` or `contacts.readonly`; other-contact search needs `contacts.other.readonly`; writes need `contacts`)
- `contacts_search` — names, emails and phone numbers from saved and other contacts
- `contacts_list`, `contacts_get`, `contacts_create`, `contacts_update` (fetches the etag), `contacts_delete` (destructive)
- `contacts_list_groups`, `contacts_create_group`, `contacts_add_to_group`, `contacts_remove_from_group`, `contacts_copy_other_to_my_contacts` (needs `contacts` and `contacts.other.readonly`)

**Calendar**
- `calendar_freebusy` — busy intervals per account and the merged free windows across accounts (`min_minutes`, optional `working_hours`)
- `calendar_list_events` — list upcoming events
- `calendar_create_event` — create an event
- `calendar_update_event` — update an existing event (optional `send_updates`)
- `calendar_rsvp` — accept, decline or tentatively accept an invite (optional `send_updates`)
- `calendar_get_event` — one event in full (attendees, Meet link, recurrence, reminders)
- `calendar_search_events` — free-text search, optional time window, one or all calendars
- `calendar_list_instances` — occurrences of a recurring event
- `calendar_quick_add` — create an event from a natural-language sentence
- `calendar_move_event` — move an event to another calendar
- `calendar_create_calendar`, `calendar_update_calendar`, `calendar_delete_calendar` — secondary calendars (delete is permanent)
- `calendar_list_acl`, `calendar_share_calendar`, `calendar_unshare_calendar` — calendar sharing
- `calendar_list_colors`, `calendar_get_settings` — colour ids and account settings
- `calendar_create_event` / `calendar_update_event` also take `recurrence`, `reminders`, `color_id`, `visibility`, `time_zone`, all-day `YYYY-MM-DD` dates and `add_meet` (new Google Meet link)
- `meet_create_space`, `meet_get_space`, `meet_update_space`, `meet_end_active_conference` — Google Meet spaces this app created (`meetings.space.created` scope)
- `meet_list_conference_records`, `meet_get_conference_record`, `meet_list_participants`, `meet_list_participant_sessions`, `meet_list_recordings`, `meet_list_transcripts`, `meet_list_transcript_entries` — meeting history, recordings and full transcript text (`meetings.space.readonly`)
- `chat_list_pins`, `chat_pin_message`, `chat_unpin_message`, `chat_delete_space` (`chat.delete`, restricted), `chat_get_read_state`, `chat_mark_space_read`, `chat_get_notification_setting`, `chat_set_notification_setting`, `chat_search_messages`
- `contacts_search_directory`, `contacts_list_directory` — Workspace domain directory (`directory.readonly`; Workspace accounts only)
- `calendar_delete_event` — delete an event
- `calendar_list_calendars` — list all calendars in the account

**Read-only mode.** When `MULTI_GOOGLE_READ_ONLY` is `1` or `true`, or the loaded config file carries top-level `"readOnly": true`, only operations marked `readOnly: true` exist: a chat loads `google_find` and `google_read`, and every write operation (anything that creates, changes, sends, shares, trashes, or saves a file to disk) is refused by name. Accounts whose token predates the Tasks or contacts scopes get an error naming the fix: `npm run add-account -- --account <name>`.

**Two configs.** `~/.config/multi-google-mcp/config.json` is the normal, write-capable config. `config.readonly.json` beside it holds accounts consented with read-only scopes only (`gmail.readonly`, `calendar.readonly`, `drive.readonly`, `tasks.readonly`, `contacts.readonly`, `contacts.other.readonly`, `forms.body.readonly`, `forms.responses.readonly`), so Google itself refuses a write on those tokens. Point a server at either with `MULTI_GOOGLE_CONFIG=<path>` in its environment.

**Consent flags** (`npm run add-account -- <flags>`):
- `--account <name>` the account label (or a bare label)
- `--read-only` request the read-only scopes and write `config.readonly.json` (created on first use, with the OAuth client id and secret copied in from the normal config, never printed). It refuses to write into the normal `config.json`. `include_granted_scopes` is never sent, so a read-only grant does not inherit earlier write scopes.
- `--config <path>` use another config file (same as `MULTI_GOOGLE_CONFIG`)
- `--no-open` do not open a browser and do not print the authorization URL; print `Visit http://localhost:3847/start` instead, which redirects to Google. For an agent-driven browser.
- `--paste` finish sign-in from a phone or another device without binding port 3847: print the sign-in URL, wait for the user to paste the failed `http://localhost:3847/callback?...` address into hidden (no-echo) stdin, verify `state` and PKCE (`S256`), and exchange it. Never pass the callback URL as a CLI flag (`--callback-url`, `--callback`, `--code`, `--redirect-url` are refused) and never paste it into chat or a logged transcript. Cannot be combined with `--no-open`.
- `--login-hint <email>` preselect the Google account
- `--timeout-seconds <n>` give up after n seconds (default 300) and exit 1
- `--list-accounts-scopes` print each account and its granted scope short names (never a token)
- `--dry-run` stop before the browser sign-in

Write consent: `npm run add-account -- --account <name> --no-open --login-hint <email>`. Read-only consent: `npm run add-account -- --account <name> --read-only --no-open --login-hint <email>`. The write scope list also requests `contacts`, `gmail.settings.basic` and `meetings.space.created` ahead of the tools that will use them, so a later tool does not force another consent pass.

**Docs** (tab-aware: every tab has its own index space, and a request without a tabId edits the first tab)
- `docs_get_structure` — every tab's paragraphs with index ranges, styles and list nesting; `tab_id` for one tab
- `docs_list_tabs` — tabId, title, index, nesting and end index per tab
- `docs_add_tab`, `docs_rename_tab`, `docs_delete_tab` — tab management (delete requires `confirm_title`)
- `docs_write_tab` — replace one tab's body from structured paragraphs (style, bullet/numbered, level); indices computed for you
- `docs_write_markdown` — markdown to real formatting (headings, nested bullets, numbered, bold, italic, code, links); replace a tab (`document_id` + `tab_id`) or create a new Doc (`title`, optional `parent_id`)
- `docs_append_to_tab` — append markdown or paragraphs to the end of a tab without touching existing content; optional `heading` and `date_prefix`
- `docs_read_markdown` — a doc or one tab back as compact markdown
- `docs_heading_link` — deep link to a heading (`?tab=<tabId>#heading=h.xxx`), by heading text or id; no match argument lists every heading
- `docs_replace_text` — find/replace, all tabs or one `tab_id`
- `docs_batch_update` — raw Docs API requests; `tab_id` is injected into every location/range lacking one

**Comments** (any Drive file; Drive API comments/replies)
- `docs_list_comments` — comments with replies; `include_resolved` for resolved ones
- `docs_add_comment` — unanchored, or with `quoted_text`/`anchor` (Docs/Sheets/Slides display API comments as unanchored — a Google limitation)
- `docs_reply_comment`, `docs_resolve_comment` (`reopen: true` to reopen), `docs_reopen_comment`, `docs_delete_comment` (destructive)

**Drive additions**
- `drive_share` — `email` for one or `emails` for many; per-email `{email, ok, permissionId | error}`; `notify`, `message`
- `drive_list_recent` — files in a folder changed since a date, newest first; `recursive` walks subfolders
- `drive_list_folder` (paged children), `drive_list_shared_drives`, `drive_list_revisions`, `drive_download_revision` (binary files), `drive_get_storage_quota`
- `drive_update_permission`, `drive_transfer_ownership` (direct for Workspace, pending owner for gmail.com), `drive_set_link_sharing`, `drive_star`, `drive_update_metadata`
- Search, metadata, permission and move calls pass `supportsAllDrives`. There is deliberately no permanent-delete tool; trash is the delete surface.

**Google Chat** (needs the chat scopes and a configured Chat app — see below)
- `chat_list_spaces`, `chat_get_space`, `chat_create_space` (optional initial members), `chat_create_group_chat`, `chat_find_or_create_dm`, `chat_update_space` (name, description, guidelines)
- `chat_post_message` (optional thread), `chat_list_messages` (time, thread, order filters), `chat_get_message`, `chat_update_message`, `chat_delete_message` (destructive), `chat_upload_attachment`, `chat_download_attachment` (saves uploaded files into an absolute `dest_dir`; refuses to overwrite; Drive-file attachments are skipped)
- `chat_list_members`, `chat_add_members` (`email` or `emails`), `chat_remove_member` (destructive), `chat_update_member_role` (manager or member)
- `chat_add_reaction`, `chat_list_reactions`, `chat_remove_reaction`

**Google Forms** (needs the Forms API enabled)
- `forms_create` — form plus items (short_text, paragraph, multiple_choice, checkboxes, dropdown with `other`/`shuffle`, scale, date with year/time, time of day or duration, rating, grid, text, page_break, image, video); published unless `publish: false`. Forms made through the API start unpublished, so publish before sharing the responder link.
- `forms_list` — the account's forms from Drive (newest first); `forms_get` (full structure); `forms_responder_url` (responder link, publish state, one summary line)
- `forms_set_publish_settings` — publish, unpublish or stop accepting responses
- `forms_add_questions` (same item kinds, optional `position`), `forms_update_info` (title, description), `forms_update_settings` (quiz mode, email collection), `forms_update_item`, `forms_move_item`, `forms_delete_item`
- `forms_batch_update` — raw batchUpdate requests; `forms_get_response`, `forms_list_responses` — answers keyed by question title; optional `since`
- `forms_watch_create` (needs a Cloud Pub/Sub topic, `projects/<project>/topics/<topic>`, that grants publish to `forms-notifications@system.gserviceaccount.com`), `forms_watch_list`, `forms_watch_renew`, `forms_watch_delete` — watches expire after seven days
- Not creatable through the API: file-upload questions (add them in the Forms UI)

**Sheets additions**: `sheets_clear_range`, `sheets_create` (named tabs), `sheets_add_tab`, `sheets_rename_tab`, `sheets_delete_tab` (destructive), `sheets_find`

**Slides additions**: `slides_read_text` (shapes, tables, speaker notes), `slides_get_thumbnail`, `slides_save_thumbnail`, `slides_delete_slide` (destructive), `slides_duplicate_slide`, `slides_reorder_slides`, `slides_insert_image`, `slides_set_speaker_notes`

**Utility**
- `google_list_accounts` — list all connected accounts

---

## Quick Start (with Claude Code)

The fastest way to set this up is to let Claude Code walk you through it. Clone this repo, open the folder in Claude Code, and run the skill:

```
/setup-multi-google
```

Claude Code will handle the install, guide you through the Google Cloud Console setup, and verify everything works. This is the recommended path if you're new to any of this.

---

## Manual Setup

If you'd rather run the steps yourself, here's the full process.

### Prerequisites

- **Node.js v18 or newer** — check with `node --version`. If you don't have it, install from [nodejs.org](https://nodejs.org/) or with Homebrew: `brew install node`
- **Claude Code** — installed and working
- **A Google account** (or several) that you want to connect

### Step 1: Install

```bash
git clone https://github.com/chaymore/multi-google-mcp.git ~/multi-google-mcp
cd ~/multi-google-mcp
npm install
```

### Step 2: Create Google OAuth Credentials

You only need to do this once, even if you're connecting multiple accounts. It takes about 3 minutes.

1. Go to [console.cloud.google.com](https://console.cloud.google.com/)
2. **Create a new project:** click the project dropdown at the top → "New Project" → name it "Claude MCP" → Create
3. **Enable the APIs:** go to **APIs & Services → Library**, search for **Gmail API**, click it, click Enable. Repeat for **Google Calendar API**, **Google Drive API**, **Google Docs API**, **Google Slides API**, **Google Sheets API**, **Google Forms API** and **Google Chat API** (Chat also needs its Configuration page filled in).
4. **Configure the consent screen:** go to **APIs & Services → OAuth consent screen** → External → Create. Fill in:
   - App name: "Claude MCP" (or whatever)
   - User support email: your email
   - Developer contact email: your email
   - Click Save and Continue through the remaining pages
   - On the **Test users** page, click **+ Add Users** and add every Google email address you plan to connect. This is required while the app is in "Testing" mode.
5. **Create the credentials:** go to **APIs & Services → Credentials** → Create Credentials → OAuth client ID → Application type: **Desktop app** → Create. Copy the Client ID and Client Secret — you'll paste them in the next step.

### Step 3: Run the Setup Script

```bash
npm run setup
```

This will:
1. Ask you to paste your Client ID and Client Secret
2. Ask for a label for your first account (e.g. `personal`, `work`)
3. Open your browser to sign in to Google
4. Ask if you want to add another account

**When Google shows the "This app isn't verified" warning:** click **Advanced → Go to Claude MCP (unsafe)**. It's your own app, so this is safe. Google shows this warning for every personal-use app that isn't publicly listed.

When the script finishes, it automatically builds the project and registers the MCP server in Claude Code's settings.

### Step 4: Restart Claude Code

Close and reopen Claude Code so it picks up the new MCP server. The multi-google tools will be available in any new session.

---

## Adding More Accounts Later

To connect another Google account after the initial setup:

```bash
cd ~/multi-google-mcp
npm run add-account
```

Give it a new label, click through the Google sign-in, and restart Claude Code. You can connect as many accounts as you want.

> **Don't forget:** before the new account can sign in, you need to add its email address to the **Test users** list in the OAuth consent screen of your Google Cloud project. Otherwise Google will block the sign-in with a "this app hasn't completed verification" error.

### Finishing sign-in from a phone

Run `npm run add-account -- --account <label> --paste` in a local terminal. Open the printed URL on the phone, sign in, copy the address of the `http://localhost:3847/callback?...` page that fails to load, and paste it into the hidden prompt, never into chat, a command line or a logged transcript. The tool checks `state` and the redirect URI, exchanges the code with the PKCE verifier, never echoes the pasted address or code, and saves the token.

---

## Usage

Once the server is connected, you can use natural language in Claude Code:

- "Search my personal Gmail for emails from Kristen this week"
- "Read the top email in my work inbox"
- "Create a calendar event on my work calendar for Friday at 3pm called Team Sync"
- "Draft an email to caleb@example.com from my personal account"

Claude Code will pick the right tool and use the account label you specified.

---

## Remote Connector (claude.ai)

`node dist/index.js --http` (or `MCP_TRANSPORT=http`) serves the same tools over Streamable HTTP on `127.0.0.1:$MULTI_GOOGLE_PORT` (default 47887), protected by its own OAuth 2.1 server (DCR with host approval via `npm run clients:approve`, PKCE S256, browser-bound sign-in, rotating refresh tokens) whose sign-in step is Google (a secret-less Web sign-in client, `MULTI_GOOGLE_SIGNIN_CLIENT_ID`, verifying an ID token; limited to `ALLOWED_EMAILS`, which lists every Google account allowed to sign in, e.g. `douglaspmcgowan@gmail.com,dpm5970@berkeley.edu`). Any Claude account can add the connector and sign in with an allowed Google account; each new Claude client needs `npm run clients:approve -- <id>` once. State and Google tokens live in an AES-256-GCM file keyed by `MULTI_GOOGLE_STORE_KEY` (`npm run store:keygen`, `npm run store:migrate`); the key sits in HKCU beside the store, so encryption protects leaked copies of the file, not a local account compromise. On the host it runs whether or not anyone is signed in. Host setup: [deploy/README.md](deploy/README.md).

**Files over the connector travel inline.** The connector refuses any local path argument (`destination_path`, `source_path`, `file_path`, `dest_dir`, `attachment_paths`), so every file tool also works without one: omit the path on `drive_download`, `drive_export`, `drive_download_revision`, `gmail_download_attachment` and `chat_download_attachment` to get the bytes back as an embedded resource (text formats as text, others base64), or on `slides_save_thumbnail` to get an image; pass `content_base64` (with `name` / `filename`) to `drive_upload` and `chat_upload_attachment`, and `attachments: [{filename, content_base64, mime_type}]` to `gmail_draft` and `gmail_update_draft`. Inline files are capped at 10 MB each (`INLINE_MAX_BYTES`, `src/tools/types.ts`).

## Troubleshooting

**"This app hasn't completed the Google verification process"**
You're trying to sign in with a Google account that isn't added as a test user. Go to **APIs & Services → OAuth consent screen**, scroll to **Test users**, click **+ Add Users**, add the email, and save. Then re-run `npm run add-account`.

**"Port 3847 is already in use"**
Something else is using the port the OAuth flow needs. Find it with `lsof -i :3847` and close it, then try again.

**"Google refused to renew the sign-in for account X"**
Run the command in the answer, then repeat the request ([How It Works](#how-it-works)).

**"Re-auth needed: account X was authorized before scope Y was added"**
The Chat tools need scopes added on 2026-09-23, and tokens granted earlier do not carry them. Run the command in the answer (the same one as above): it opens the Google sign-in, overwrites that account's token with one carrying the current `SCOPES`, and leaves the other accounts alone. No restart is needed. Chat also needs its API enabled and its Configuration page filled in (step 2 above); Forms needs only its API enabled, not a re-auth.

**Tools don't show up in Claude Code**
Make sure you restarted Claude Code after setup. You can verify the server is registered by checking `~/.claude/settings.json` — you should see a `multi-google` entry under `mcpServers`.

**"No authorization code received"**
You probably closed the browser tab too early, or denied permissions. Re-run `npm run add-account` and complete the sign-in all the way through.

---

## One operation from a shell

`node dist/index.js call` lists the operations, `call <operation>` shows its input schema (and, for the common read operations, the answer's fields), and `call <operation> <json|->` runs it. For a read operation that lists things, `--fields id,subject` prints one tab-separated row per hit and `--all-accounts` runs it in every account: `call gmail_search --all-accounts --fields id,from,subject '{"query":"is:unread"}'`. It loads no tools into a chat, and it can save and upload files on this computer, which the remote connector refuses. It refuses every send, share and delete operation.

## Four tools or the full list

A chat loads four tools over the same operations (3 KB, not 165 KB). `MULTI_GOOGLE_TOOLSET=full` in the server's environment loads every operation as its own tool instead (restart Claude Code after setting it); the remote connector takes the same setting.

| Tool | Runs |
|---|---|
| `google_find` | search by words or service; name one operation to get its input schema; lists accounts |
| `google_read` | read-only operations |
| `google_write` | creates or changes only you see, or that can be undone |
| `google_send_share_delete` | anything that reaches other people, changes access, forwards mail, transfers ownership or deletes (and whatever is unclear) |

Call shape: `{"operation": "gmail_search", "arguments": {"account": "work", "query": "from:sam"}}`. An operation called through the wrong tool is refused, naming the right one; wrong arguments return its schema. Local paths (`source_path`, `destination_path`, ...) work here and are refused by the connector. Each new operation needs `access` beside `readOnly`.

## How It Works

The server runs on your machine and keeps OAuth tokens in `~/.config/multi-google-mcp/config.json` (permissions 0600). A call's `account` picks the tokens; the server builds a Google client with them and runs the call. Nothing leaves your machine except the calls to Google.

**Sign-ins renew by themselves.** When Google refuses a call (401 or 403), the server renews that account's token, saves it, and repeats the call once; the answer is then Google's. An upload that gets a 401 is not resent: the answer says that file was not uploaded and to run it again. When Google refuses the renewal, the answer says `Google refused to renew the sign-in for account "work"` and gives one command, to run in PowerShell on the computer that runs the multi-google server before repeating the request (no restart):

```powershell
cd "$env:USERPROFILE\multi-google-mcp"; npm run add-account -- --account work
```

It adds `--read-only` or `--config <path>` when the config in use needs them. On the connector's computer the new sign-in is also copied into the connector's store, unless `--config` named some other file or only one of the two is read-only (the command then says so); with no `config.json` there, the command takes the OAuth client from the store. Per [Google](https://developers.google.com/identity/protocols/oauth2), a refresh token stops working when: the project is External with publishing status "Testing" (it expires in 7 days); it goes unused for six months; the password changes and the token has Gmail scopes; more than 100 live tokens exist for the account and client; or an administrator limits it.

`npm run live:check -- --account <name>` tries every read operation on a real account and changes nothing; adding `--write` also tries the rest on items it creates and removes (mail and Drive items go to the Trash). It uses the sign-ins in `config.json`, not the connector's store. Ctrl-C stops it and still removes what it made. It names the permissions a sign-in lacks. Without `chat.delete` it skips the Chat writes, because it could not remove the space they make; once a new sign-in has it, `--account <name> --remove-space <id>` deletes a space an earlier run left behind.

---

## Security Notes

- Your OAuth tokens are stored locally in `~/.config/multi-google-mcp/config.json`. Don't commit this file or share it.
- The server runs locally and only communicates with Google's APIs. No third-party services are involved.
- The scopes requested are: Gmail modify/compose/labels, Calendar read/write, Drive, Chat (`chat.spaces`, `chat.messages`, `chat.memberships`) and Forms (`forms.body`, `forms.responses.readonly`). If you want to reduce these, edit `SCOPES` in `src/config.ts` and re-run setup. A tool whose scope a stored token lacks refuses with the re-auth command rather than calling Google.
- Revoke access any time at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
