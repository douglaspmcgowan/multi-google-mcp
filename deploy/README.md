# Remote connector host (SYSTEMATICCHAOS)

Runs multi-google as a remote MCP server that claude.ai and Claude Code cloud sessions add as a custom connector.
Only Google accounts listed in `ALLOWED_EMAILS` can sign in. Stdio mode (`npm start`) offers the same four tools.

All commands are PowerShell 7.

## Douglas's one-time steps, in order

1. **Enable Funnel for the node.** Tailscale admin console → Access controls: allow the `funnel` node attribute for SYSTEMATICCHAOS (and HTTPS certificates under DNS). Funnel docs: https://tailscale.com/kb/1223/funnel
2. **Create the store key and migrate tokens** (key goes straight to the User environment, never printed):
   ```powershell
   Set-Location -LiteralPath 'C:\Users\dougl\multi-google-mcp'; npm ci; npm run store:keygen
   ```
   Open a new PowerShell window, then:
   ```powershell
   Set-Location -LiteralPath 'C:\Users\dougl\multi-google-mcp'; npm run store:migrate
   ```
   Then move the key out of the environment: [Store key](#store-key).
3. **Set `ALLOWED_EMAILS`** (comma list of every Google account allowed to sign in; empty refuses everyone):
   ```powershell
   [Environment]::SetEnvironmentVariable('ALLOWED_EMAILS', 'douglaspmcgowan@gmail.com,dpm5970@berkeley.edu', 'User')
   ```
4. **Install the host** (dry run first):
   ```powershell
   & 'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -NonInteractive -File 'C:\Users\dougl\multi-google-mcp\deploy\systematicchaos\Install-ConnectorHost.ps1' -WhatIf
   & 'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -NonInteractive -File 'C:\Users\dougl\multi-google-mcp\deploy\systematicchaos\Install-ConnectorHost.ps1'
   ```
   It prints the connector URL and the redirect URI. Upgrading from the first version: it removes the `PORT=8787` / `PUBLIC_BASE_URL` User variables that version wrote (only if unchanged) and its `127.0.0.1:8787` Funnel mount. It sets `MULTI_GOOGLE_SIGNIN_CLIENT_ID` to the sign-in client below, unless that User variable already holds a value (then it is kept; pass `-SignInClientId` to change it).
5. **Check the sign-in client's redirect URI.** The sign-in client is the Google Web application client named **"Multi-Email Claude Connection"** (project Claude General; its id is set by the installer and has no secret). Its Authorized redirect URIs must include `https://<node>.<tailnet>.ts.net/oauth/google/callback` (printed by step 4). Do not add it to the Desktop client in `config.json`: that client only makes account API calls and must keep its id.
6. **Add the connector.** claude.ai → Settings → Connectors → Add custom connector → URL `https://<node>.<tailnet>.ts.net/mcp`. In the OAuth client setting choose **"Register automatically"** (dynamic client registration); the server has no CIMD support, so a client-ID-metadata choice will not work. Leave client ID/secret empty. Click Connect: the page says the client **awaits approval on the host** and shows its client id.
7. **Approve the client on the host**, then sign in with an allowed Google account. Each Connect attempt that has not finished registers a new pending client, so click Connect only once per attempt:
   ```powershell
   Set-Location -LiteralPath 'C:\Users\dougl\multi-google-mcp'; npm run clients:list
   Set-Location -LiteralPath 'C:\Users\dougl\multi-google-mcp'; npm run clients:approve -- <client_id>
   ```
   Approve the client id shown on the "Awaiting approval" page (check its registration time matches your click). Then **reload that same page** (same client, same state): it goes on to Google sign-in. Do not click Connect again, which lands on another pending client. Any Claude account can add the connector; each new Claude client needs approval once. Unapproved registrations expire after 24 h.

## Store key

As a User variable the key is inherited by every program you start. `Move-StoreKey.ps1` puts it in `store.key.dpapi` beside the store: DPAPI `LocalMachine`, access list limited to your account and `SYSTEM`. `Start-Connector.ps1` reads it and gives it to node only; `npm run clients:*` and `store:migrate` read it themselves. With no file (or one that cannot be decrypted), the connector uses the variable as before. Programs running as you, and administrators, can still read the file.

Not user-scope DPAPI or Credential Manager, because the task is S4U: Windows stores no password for it and it has [no access to the network or to encrypted files](https://learn.microsoft.com/en-us/windows/win32/api/taskschd/ne-taskschd-task_logon_type). `LocalMachine` data can be [unprotected by any process on the computer](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope), hence the access list. The file does not decrypt on another machine or a reinstalled Windows. If it no longer decrypts, every command that reads it (undo included) stops: delete `store.key.dpapi` by hand, then set `MULTI_GOOGLE_STORE_KEY` from your own copy of the key, or create a new one (step 2) after also deleting `store.enc`, which revokes every issued connector token.

Run these as the account that runs the task, with this version checked out and built:

```powershell
& 'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -NonInteractive -File 'C:\Users\dougl\multi-google-mcp\deploy\systematicchaos\Move-StoreKey.ps1'
& 'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -NonInteractive -File 'C:\Users\dougl\multi-google-mcp\deploy\systematicchaos\Move-StoreKey.ps1' -Execute
```

The first is a preview. Then sign out or reboot, so no running program still holds the variable; `connector.log` should say `store key from the protected file`. Undo (puts the variable back and deletes the file; without `-Execute`, a preview):

```powershell
& 'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -NonInteractive -File 'C:\Users\dougl\multi-google-mcp\deploy\systematicchaos\Move-StoreKey.ps1' -Undo -Execute
```

## A second connector

The family connector (installed 2026-12-29) runs beside the main one on the same host, with its own accounts:

| | Main | Family |
|---|---|---|
| Address | `https://<node>.<tailnet>.ts.net/mcp` | `https://<node>.<tailnet>.ts.net/family/mcp` |
| Task, port | `multi-google-connector`, 47887 | `multi-google-connector-family`, 47888 |
| Code | `%USERPROFILE%\multi-google-mcp` | `%USERPROFILE%\multi-google-mcp-family` |
| Config, store, key, logs | `%USERPROFILE%\.config\multi-google-mcp` | `%USERPROFILE%\.config\multi-google-mcp-family` |
| Who may sign in | `ALLOWED_EMAILS` | the installer's `-AllowedEmails` |

It has a path and not a port because claude.ai [connects only on port 443](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). A token from one connector is refused by the other: each has its own store.

1. Install or update it:
   ```powershell
   & 'C:\Users\dougl\multi-google-mcp-family\deploy\systematicchaos\Install-ConnectorHost.ps1' -PublicPath /family -Port 47888 -ConfigDir 'C:\Users\dougl\.config\multi-google-mcp-family' -AllowedEmails 'douglaspmcgowan@gmail.com' -LogonMode Interactive
   ```
   `-LogonMode Interactive` needs no elevated shell, and the connector then runs only while you are signed in to Windows. Leave it out in an elevated PowerShell to have it start after a reboot with no one signed in, as the main one does.
2. Add `https://<node>.<tailnet>.ts.net/family/oauth/google/callback` to the sign-in client's redirect URIs (step 5 above). Until then Google answers `redirect_uri_mismatch`.
3. Add the connector in claude.ai (step 6 above) with the family address.

`clients:*`, `store:migrate` and `add-account` act on the family connector when both variables name its files:

```powershell
$env:MULTI_GOOGLE_CONFIG = "$env:USERPROFILE\.config\multi-google-mcp-family\config.json"; $env:MULTI_GOOGLE_STORE = "$env:USERPROFILE\.config\multi-google-mcp-family\store.enc"; npm --prefix "$env:USERPROFILE\multi-google-mcp-family" run clients:list
```

Remove it: `Uninstall-ConnectorHost.ps1 -PublicPath /family -Port 47888`.

## Connect a client

Print a client's steps:

```powershell
npm --prefix "$env:USERPROFILE\multi-google-mcp" run clients:connect -- <client>
npm --prefix "$env:USERPROFILE\multi-google-mcp" run clients:connect -- <client> --family
```

It approves nothing. The browser's "Awaiting approval" page shows the client's id; approve that id, and no other, on the connector's computer (only it has the store and key):

```powershell
npm --prefix "$env:USERPROFILE\multi-google-mcp" run clients:approve -- <client_id>
```

Without an id, `clients:approve` lists the pending clients. Anyone can register through the public address, so a lone or familiar-looking entry is not proof it is yours. For the family connector, set `MULTI_GOOGLE_STORE` as in [A second connector](#a-second-connector).

| `<client>` | Connects with | Approval | Syntax checked 2026-12-31 |
|---|---|---|---|
| `claude-code` | `claude mcp add --transport http`, then `claude mcp login` | `clients:approve` | [docs](https://code.claude.com/docs/en/mcp) |
| `claude-ai` | custom connector on claude.ai | automatic | [docs](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) |
| `codex` | `codex mcp add --url` (starts the sign-in; `codex mcp login` to retry) | `clients:approve` | [docs](https://learn.chatgpt.com/docs/extend/mcp) |
| `cursor` | `~/.cursor/mcp.json`; desktop and CLI only | `clients:approve` | [docs](https://docs.grok.com/build/agents-window/mcp) (where cursor.com/docs/mcp redirects) |
| `script` | [`mcp-remote`](https://github.com/punkpeye/mcp-remote) 0.21.1 (third party) as a stdio server | `clients:approve` | its README |

## Clients

| Command | Effect |
|---|---|
| `npm run clients:list` | every registered client: id, PENDING/approved, name, registration time, redirect host, live tokens |
| `npm run clients:approve -- <client_id>` | lets that client complete sign-in; without an id, lists the pending ones |
| `npm run clients:revoke -- <client_id>` | deletes the client and every code and token issued to it |

All three, and `store:migrate`, are safe while the server runs: each write takes a lock file beside the store and re-reads it first, and the server re-reads the store when it changes.

## What runs

- Tools: the [four tools](../README.md#four-tools-or-the-full-list); the User variable `MULTI_GOOGLE_TOOLSET=full` (restart the task) gives the full list.
- Limits: a Google request with no answer fails after 60 s (30 min for uploads); `/mcp` accepts 15 MB.
- Scheduled Task `multi-google-connector`: S4U (runs whether or not you are signed in, no stored password), triggered at logon and every 5 minutes, one instance at a time, restarts every minute on failure. After a reboot the connector is back within 5 minutes with no one signed in. Until 2026-11-25 it was an interactive logon task and stayed down after a reboot until someone signed in.
- Server: `node dist/index.js --http` on `127.0.0.1:47887` only. `Start-Connector.ps1` turns the Funnel mount (`https:443 /`) on only once node itself owns that socket and off whenever node exits, so nothing else on the port is ever published. Install and uninstall touch only that mount, and only while it points at the connector's port.
- State: `%USERPROFILE%\.config\multi-google-mcp\store.enc` (AES-256-GCM; key: see [Store key](#store-key)). The key is on the same machine as the store, so encryption protects a leaked copy of the store (backups, sync, a copied folder), **not** a compromise of your logged-in account.
- Sign-in: Google's OpenID Connect implicit flow (`response_type=id_token`, `response_mode=form_post`, `scope=openid email`; [Google OIDC doc](https://developers.google.com/identity/openid-connect/openid-connect)). The ID token is verified against the sign-in client id, its `nonce` must match the one stored for the request, and `email_verified` must be true. `/authorize` sets an HttpOnly, Secure, SameSite=None cookie so Google's cross-site form_post carries it; the cookie binding must match, and the state and nonce are single-use, so a sign-in link sent from someone else's session cannot complete in your browser. The callback's POST-only shape (GET returns 405) is not what stops it. Clients need host approval (step 7).
- Rate limits: key on the client IP. Funnel sets `X-Forwarded-For` to the public client IP ([tailscale `serve.go` `addProxyForwardedHeaders`](https://github.com/tailscale/tailscale/blob/62d055f4c38b610d63a8cee7fa4a7e65b01564eb/ipn/ipnlocal/serve.go#L1155-L1163)); Express trusts that header only from loopback.
- Audit: `%USERPROFILE%\.config\multi-google-mcp\audit.log`, one JSON line per tool call (time, tool, account, ok).
- In remote mode, tools that read or write a file on the host (downloads, uploads, attachments, thumbnails) are refused.

## Environment

| Variable | Meaning |
|---|---|
| `MULTI_GOOGLE_STORE_KEY` | 32-byte base64 key, only until [moved to the key file](#store-key); HTTP mode refuses to start without the variable or the file |
| `MULTI_GOOGLE_PUBLIC_BASE_URL` | Funnel origin, set by the installer |
| `MULTI_GOOGLE_SIGNIN_CLIENT_ID` | public id of the Web sign-in client, set by the installer; HTTP mode refuses to start without it |
| `ALLOWED_EMAILS` | comma list of Google accounts allowed to sign in; removing one ends its grants on the next call or refresh |
| `MULTI_GOOGLE_TOOLSET` | `full` for the [full list](../README.md#four-tools-or-the-full-list); unset, the four tools |
| `MULTI_GOOGLE_PORT` | default 47887. Generic `PORT` / `PUBLIC_BASE_URL` are ignored |
| `MULTI_GOOGLE_STORE`, `MULTI_GOOGLE_AUDIT_LOG` | optional path overrides |

## Remove

```powershell
& 'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -NonInteractive -File 'C:\Users\dougl\multi-google-mcp\deploy\systematicchaos\Uninstall-ConnectorHost.ps1'
```
To end one client's access: `npm run clients:revoke -- <client_id>`. To revoke every issued connector token, stop the task and delete `store.enc`, then re-run `npm run store:migrate`.
