# Railway Quickstart (one-click)

Run Vault Cortex on [Railway](https://railway.com) from a button — no server to
manage.

What you end up with:

- A copy of your vault on Railway, kept current by Obsidian Sync in both
  directions.
- Any MCP client can search, read, and write it from anywhere.
- HTTPS, restarts, and a generated access token, handled by Railway.
- One volume holding the vault copy, the search index and its models, and
  the Sync connection.

Your notes' home stays Obsidian Sync and your own devices; delete the
service and you lose only the copy and the
[earlier versions](../remote/README.md#version-history) of your notes that the
server kept.

Prefer your own VPS? Use the [remote quickstart](../remote/) instead.
Curious how the container is put together?
[ARCHITECTURE.md →](../../ARCHITECTURE.md#container-startup).

Want an AI agent to lead you through this? Paste this into an agent that can run
commands on your computer:

```text
Install Vault Cortex for me on Railway. Download this guide with curl, read all of it, then follow it: https://raw.githubusercontent.com/aliasunder/vault-cortex/main/llms-install.md
```

**Contents** — [Prerequisites](#prerequisites) · [Deploy](#deploy) · [Your URL and token](#your-url-and-token) · [Sign in to Obsidian Sync](#sign-in-to-obsidian-sync) · [Security](#security) · [First start](#first-start) · [Connect](#connect-your-mcp-client) · [Verify](#verify) · [Updating](#updating) · [Restart, stop, delete](#restart-stop-delete) · [Config](#configuration) · [Dashboard](#vault-cortex-dashboard) · [Signed-in apps](#signed-in-apps) · [Sharing](#sharing-a-vault-with-several-people) · [Troubleshooting](#troubleshooting)

## Prerequisites

- A [Railway](https://railway.com) account on the **Hobby** plan or higher —
  the trial plan caps volumes at 0.5 GB, and a volume keeps the size of the
  plan it was created on. A typical vault plus its search index overflows
  0.5 GB, and the fix afterwards can be deleting the volume and syncing the
  whole vault again — so upgrade **before** deploying; Hobby includes the
  5 GB volume this template uses. See
  [Railway's pricing](https://railway.com/pricing); a typical instance uses
  roughly 1–2 GB of memory.
- An [Obsidian Sync](https://obsidian.md/sync) subscription

## Deploy

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/vault-cortex?referralCode=_ldHIU&utm_medium=integration&utm_source=template&utm_campaign=generic)

The button opens the template's page. Click **Deploy Now**, then
**Configure** on the `vault-cortex` service card to open the form. Only
`VAULT_NAME` is required; the rest are optional:

![Railway deploy form showing TZ, VAULT_NAME, VAULT_PASSWORD, SYNC_FILE_TYPES, OBSIDIAN_AUTH_TOKEN, and SYNC_EXCLUDED_FOLDERS fields](img/railway-configure.jpg)

| Field                   | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TZ`                    | Your timezone as an [IANA name](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones#List) (`America/Toronto`) — decides what "today" means for daily notes, task due dates, and memory timestamps. Leave empty for UTC                                                                                                                                                                                                                                                                                                                               |
| `VAULT_NAME`            | Your vault's name, the same as it is in Obsidian                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `VAULT_PASSWORD`        | Only if your vault uses end-to-end encryption; otherwise leave empty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SYNC_FILE_TYPES`       | Attachment types to sync, comma-separated. **Valid values:** `image`, `audio`, `video`, `pdf`, `unsupported`. **Leave empty for the default:** `image,audio,video,pdf,unsupported`; a value you enter replaces the whole list. Text files such as CSV, JSON, TXT, HTML and scripts fall under `unsupported`, Obsidian's **Sync all other types**. The server uploads the ones an agent writes, and other devices send and receive them only with that option turned on in their own Sync settings. To keep them off the server, enter `image,audio,video,pdf` |
| `OBSIDIAN_AUTH_TOKEN`   | Leave empty — you sign in through the setup page after deploy (see [Sign in to Obsidian Sync](#sign-in-to-obsidian-sync)). Or paste a token from `npx vault-cortex@latest get-sync-token` to skip the setup page                                                                                                                                                                                                                                                                                                                                              |
| `SYNC_EXCLUDED_FOLDERS` | Folders to leave out of sync, comma-separated and named exactly as in Obsidian — the same list as Obsidian's Sync → Excluded folders (see [Keep folders off the server](../remote/README.md#keep-folders-off-the-server)). Leave empty to sync everything                                                                                                                                                                                                                                                                                                     |

Fill in at least the vault name **before** the first deploy. Click
**Deploy**. Railway creates the service and volume, pulls the image, and
starts the first deploy. Everything else — the MCP token, the public URL,
the port, the storage layout — is set by the template.

## Your URL and token

- **URL:** click the `vault-cortex` card on the project canvas, then open
  **Settings → Networking**. Railway generates the domain from the service
  and environment names plus a short suffix —
  `https://vault-cortex-production-xxxx.up.railway.app`. Wherever this
  guide shows `<host>`, put your own domain in its place: `https://<host>/mcp`
  becomes `https://vault-cortex-production-xxxx.up.railway.app/mcp`.

  ![Railway Settings page showing the service URL under Networking](img/railway-networking.jpg)

- **Token:** on the same card, open **Variables**, hover over the
  `MCP_AUTH_TOKEN` value, and click the eye or copy icon. Railway generated
  it for you; your MCP client enters it once on the consent page.

  ![Railway Variables tab with MCP_AUTH_TOKEN and other environment variables](img/railway-variables.jpg)

## Sign in to Obsidian Sync

When the Activity panel shows **Deployment successful**, sign in to
Obsidian Sync through the setup page:

![The Connect Obsidian Sync setup page with MCP token, email, and password fields](../img/setup-sign-in.jpg)

1. **Copy `MCP_AUTH_TOKEN`** from the service's **Variables** tab — hover
   over the value and click the eye or copy icon.
2. **Open the setup page**: under **Settings → Networking**, click your
   `…up.railway.app` domain — the server sends your browser straight to the
   sign-in page. (Adding `/setup` to the address goes to the same place.)
3. **Paste the `MCP_AUTH_TOKEN` value** in the token field.
4. **Enter your Obsidian account email and password.** If you use
   two-factor authentication, the page asks for the code on the next step.

   ![Two-factor code page with a single code field and Verify button](../img/setup-2fa.jpg)

5. **Wait for "Your vault is ready."** The server signs in, validates your
   vault settings, writes the token, and restarts to download your vault
   and build the search index. A vault of a few thousand notes takes two to
   three minutes; a large vault can take longer.

   Keep the page open. It updates by itself when the server is ready. Until
   then, a reload shows an error, but the setup goes on. If you close the
   page, open `https://<host>/setup` later: it says "Already set up" once the
   server is ready.

Once the page shows your MCP URL, the server is live and ready to connect.

![Setup complete — "Your vault is ready" with the MCP URL](img/railway-setup-complete.jpg)

<details>
<summary><strong>Already have a token?</strong></summary>

<a id="getting-your-obsidian-sync-token"></a>

If you already have an Obsidian Sync token (from a previous deploy, from the
CLI, or from a manual login), paste it into `OBSIDIAN_AUTH_TOKEN` on the
deploy form — the container skips the setup page and starts syncing
immediately.

To generate a token from the command line on your own computer:

```bash
npx vault-cortex@latest get-sync-token
```

Or, if you don't have Node.js installed:

```bash
docker run --rm -it --entrypoint get-sync-token ghcr.io/aliasunder/vault-cortex:remote
```

</details>

## Security

Out of the box, every request to your instance travels over HTTPS to
Railway's edge and is checked by the server before any vault data moves:

- **Always HTTPS.** Railway provisions and renews the certificate and
  terminates TLS at its edge; the container is never reachable directly.
- **Nothing without the token.** `/mcp` answers `401` to any request that
  lacks a valid token, and `403` to a browser page on another site before the
  token is checked. OAuth clients get one through the consent page (full
  OAuth 2.1 with PKCE and refresh-token rotation); scripts send
  `MCP_AUTH_TOKEN` as a bearer header. The login, registration, and token
  endpoints are rate-limited per visitor address.
- **Encrypted at rest.** The volume holding your vault, index, and Sync
  device state is encrypted by Railway
  ([Trust Center](https://trust.railway.com)).
- **Logs carry no secrets.** The server logs note paths, headings, search
  queries, and error text — your vault's own metadata — never tokens,
  passwords, or note bodies.

What the server can't protect is the Railway account that holds it: anyone who
can open this project in Railway's dashboard can read the variables, the logs,
and the volume. Four steps close that, all from Railway's dashboard:

1. **Seal the secrets** once you have copied `MCP_AUTH_TOKEN`. Values are
   masked in Railway's dashboard, but anyone with access can reveal them with the
   eye icon; sealing makes that impossible. Open the **⋮** menu beside each of
   these and choose **Seal**:
   - `MCP_AUTH_TOKEN`
   - `OBSIDIAN_AUTH_TOKEN` and `VAULT_PASSWORD`, if you filled them in on the
     deploy form
   - `DASHBOARD_PASSWORD`, if you
     [set one](#a-password-for-the-dashboard). Keep your own copy first, because
     you type it to sign in
   - `MEMBER_SECRETS`, if you
     [share the vault](#sharing-a-vault-with-several-people).
     Keep your own copy first: adding a person means entering the whole list
     again.

   ![Railway variable context menu showing the Seal option](img/railway-seal.jpg)

   A sealed value still reaches the
   container but can never be viewed again — to rotate it later, set a new
   value. These are the credentials that grant access to your vault.

2. **Turn on two-factor authentication** for your Railway account
   (profile photo → **Account Settings → Account Security**).
3. **Keep the project to yourself.** Workspace members you invite can reveal
   unsealed variables and read every log line, search queries included.
4. **Schedule volume backups** (open the volume on the project canvas →
   **Backups**). A daily schedule keeps six days; restoring is one click.

Optional settings narrow what a connected client can do — change them
under **Variables**: `READONLY_MODE=true` removes every tool that writes to
the vault, and `FILE_TOOLS_ENABLED=false` or `MEMORY_ENABLED=false` hide
those tool groups entirely;
`DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` keeps
file reads and removes only file writing, deleting and moving (see the
remote guide's [Configuration](../remote/README.md#configuration) table).

Changing `MCP_AUTH_TOKEN` ends every session: access tokens issued under
the old value stop working, stored refresh tokens become unusable, and each
client goes back through the consent page on its next request. To sign out
one app and keep the others connected, use the
[Signed-in apps](#signed-in-apps) page instead.
[SECURITY.md](../../SECURITY.md) describes what the server exposes and how
each part is hardened.

## First start

After you sign in on the setup page, the container restarts and runs the
full startup sequence: it logs in to Obsidian Sync, downloads your vault,
builds the search index, and then answers health checks and receives
traffic. A vault of a few thousand notes takes two to three minutes; the
template allows 15 minutes, and a large vault can take most of it.

Watch the service's **Deployments → View logs**. Lines prefixed
`[obsidian-sync]` are the Sync setup and download; `[vault-cortex]` lines
show the storage layout and the public URL the container derived
(`PUBLIC_URL derived from RAILWAY_PUBLIC_DOMAIN`); the structured JSON lines
are the MCP server. `server started` means the deploy is about to go live.

## Connect your MCP client

The same three steps in every app:

1. In Claude Desktop, claude.ai, Perplexity, or any app with an **Add custom
   connector** (remote MCP server) option, paste
   `https://<host>/mcp` — the MCP URL the setup page showed when it
   finished. Leave Client ID and Secret empty.
2. A consent page opens in your browser. Approve it with the
   `MCP_AUTH_TOKEN` Railway generated.
3. Done — the client renews its own access from then on.

**Other clients:**

- **Claude Code** — two commands instead of a settings screen; the second
  opens the same consent page:

  ```bash
  claude mcp add --scope user --transport http vault-cortex https://<host>/mcp
  ```

  ```bash
  claude mcp login vault-cortex
  ```

- **Scripts and MCP Inspector** — send `MCP_AUTH_TOKEN` as an
  `Authorization: Bearer` header.

Client-by-client details are in the remote quickstart's
[Connect your MCP client](../remote/#connect-your-mcp-client).

## Verify

Open `https://<host>/healthz` in your browser — it answers `{"ok":true}`.
Then, in your MCP client, run a search — results come from your vault.

The same check from a terminal, if you prefer:

```bash
curl https://<host>/healthz
# → {"ok":true}
```

## Updating

Services deployed from a Docker-image template don't update on their own
unless you turn that on. Either way, your vault and search index stay on the
volume, so an update takes a minute or two: the new image is pulled, then
the container starts the same way a restart does.

- **By hand** — open the service, open the latest entry under
  **Deployments**, and choose **Redeploy**. Railway pulls the current
  `:remote` image and restarts the container.
- **Automatically** — **Settings → Source → Configure auto updates**, pick
  **Update to the latest tag**, and choose a maintenance window (weekends,
  overnight, as soon as ready, or custom hours). Railway checks the image
  every few hours and redeploys when `:remote` changes; the restart takes
  the same minute or two as a redeploy by hand.

Before you redeploy, skim
[GitHub Releases](https://github.com/aliasunder/vault-cortex/releases) — each
release lists what changed since the last one, and an entry marked
**Breaking change** means a setting or behavior you rely on may have moved.

## Restart, stop, delete

- **Restart** — on the service, **Deployments → ⋮ → Restart**. Same
  container, same volume.
- **Stop** — **Deployments → ⋮ → Remove** stops the running deployment; the
  volume and variables stay. **Redeploy** brings it back.
- **Delete** — **Settings → Delete Service**, then delete the volume from the
  project canvas. Your vault in Obsidian Sync is untouched — the container
  only held a copy. The [earlier versions](../remote/README.md#version-history)
  of your notes that the server kept are deleted with the volume.

## Configuration

The template sets these; change them under the service's **Variables** tab
(Railway stages the change and redeploys when you apply it):

| Variable                          | Value           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_ROOT`                    | `/persist`      | Where the volume is mounted — the vault, search index and its models, Sync device state, and logs live under it. Must not contain `*`, `?`, or `[`. Leave as is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PORT`                            | `8000`          | The port the image listens on. Leave as is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DEVICE_NAME`                     | `vault-cortex`  | The device name that labels this container's changes in Obsidian's sync log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `TRUST_PROXY_HOPS`                | `2`             | Two Railway proxies sit between a visitor and the container; this lets the server see the visitor's real address in its logs and rate limits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `RAILWAY_HEALTHCHECK_TIMEOUT_SEC` | `900`           | How long Railway waits for the first health check — the first start downloads the vault and builds the index.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `MCP_AUTH_TOKEN`                  | generated       | Your MCP client's token. Change it here to rotate it — every connected client re-authorizes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `OBSIDIAN_AUTH_TOKEN`             | from setup page | Obsidian Sync login. Set by the setup page on first deploy (written to the volume). To sign in with a different account, set a new token here — it always overrides the file on the volume. A token set here that Obsidian rejects stops the container, because the setup page cannot replace it. Fix or clear it and apply the staged change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `VAULT_NAME`                      | yours           | The vault this container syncs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `VAULT_PASSWORD`                  | yours / empty   | End-to-end encryption password, if your vault has one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TZ`                              | yours / empty   | Timezone for daily notes, task due dates, and memory timestamps. Empty means UTC.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `MEMORY_ENABLED`                  | `true`          | The About Me/ memory layer and its tools. Set `false` to hide them and skip creating the folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `EMBEDDING_ENABLED`               | `true`          | Semantic search. Set `false` to skip the models and use keyword search only — the container fits in much less memory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `READONLY_MODE`                   | `false`         | Set `true` to hide every tool that changes the vault — clients can only read and search. Always on when `SYNC_MODE` is `pull-only` or `mirror-remote`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `FILE_TOOLS_ENABLED`              | `true`          | `vault_read_file`, `vault_write_file`, `vault_delete_file`, `vault_move_file` and `vault_list_files`. Set `false` to hide them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `UPLOAD_LINKS_ENABLED`            | `false`         | Set `true` to let an agent that can run `curl` save a large image, PDF or text file through a one-time link, without sending it through the conversation. This setting adds the `vault_get_upload_link` tool and the `/upload` route (see the remote quickstart's [Upload links](../remote/README.md#upload-links)). The tool is hidden while `FILE_TOOLS_ENABLED` is `false`, the server is read-only, or `DISABLED_TOOLS` lists `vault_write_file`. Railway closes an upload that has not finished [within 5 minutes](https://docs.railway.com/networking/public-networking/specs-and-limits).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SYNC_MODE`                       | `bidirectional` | Sync direction: `bidirectional`, `pull-only` (the server receives changes and never uploads any), or `mirror-remote` (the same, and Obsidian Sync also undoes any change made to the server's copy by hand). In both one-way modes, every tool that changes the vault is hidden, whatever `READONLY_MODE` says. An invalid value stops the container at boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CONFLICT_STRATEGY`               | `merge`         | Obsidian Sync conflict resolution: `merge` integrates changes automatically; `conflict` writes a separate conflict file. In two-way sync, a device holding an older copy of a note can still replace what the server just wrote. To get the server's version back, in Obsidian's File explorer, right-click the note (on a phone, long-press it) and choose **Open version history**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SYNC_EXCLUDED_FOLDERS`           | _(empty)_       | Folders to leave out of sync, comma-separated — the same list as Obsidian's Sync → Excluded folders (see [Keep folders off the server](../remote/README.md#keep-folders-off-the-server)). Empty excludes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SYNC_FILE_TYPES`                 | _(empty)_       | Attachment types to sync, comma-separated — the same toggles as Obsidian's Sync → Selective sync. **Valid values:** `image`, `audio`, `video`, `pdf`, `unsupported`. **Empty (default):** `image,audio,video,pdf,unsupported`; a set value replaces the whole list. `unsupported` is Obsidian Sync's **Sync all other types**: the CSV, JSON, TXT, HTML, script and other UTF-8 files Vault Cortex reads and writes, plus archives and office files it stores but can't read; SVG syncs as `image`, and notes, canvases, and bases always sync. While this list includes `unsupported`, the server uploads these files in two-way sync, the ones an agent writes included. Other devices send and receive them only with **Sync all other types** turned on in their own Sync settings, so turn it on for every device that holds or should receive them. To stop syncing them, set `image,audio,video,pdf`; the copies already on the server stay. A value with an invalid entry is skipped whole, with a warning in the logs, and only `image,audio,video,pdf` sync. |
| `LOG_DIR`                         | derived         | Log files, kept 90 days on the volume — the platform's own log viewer keeps only the last 7 days on Hobby plans. Set `none` to keep logs in the platform viewer only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

`SYNC_MODE`, `CONFLICT_STRATEGY`, `SYNC_EXCLUDED_FOLDERS`, and
`SYNC_FILE_TYPES` are the settings most worth changing on a hosted instance;
the template pre-fills them with the image defaults so you can edit them in
place. `LOG_DIR` is not pre-filled — the container derives it at every start,
and `none` is the only value worth setting by hand. Every other optional
setting uses the same names as the remote quickstart's
[Configuration table](../remote/#configuration), including
`LOG_MAX_DAILY_MB` and `LOG_RETENTION_DAYS` for smaller disks — add it as a
new variable.

Don't set `PUBLIC_URL` or `VAULT_PATH` — the container derives
them from `STORAGE_ROOT` and Railway's own address variable at every start.

Railway's **Serverless** toggle (**Settings → Deploy**) saves nothing here.
Serverless sleeps a service after ten minutes without outbound traffic, and
the Obsidian Sync connection keeps sending. The container stays up, and you
are billed for it, whether the toggle is on or off.

Volume size is changed from the volume's settings on the project canvas
(Railway can grow a volume, never shrink it).

## Vault Cortex dashboard

Your server has a dashboard of its own, beside Railway's. Open
`https://<host>/dashboard` in a browser on any device to see which apps are
signed in to your server, sign them out, and add a person or a device. Sign in
with your `MCP_AUTH_TOKEN`, or with a
[password of its own](#a-password-for-the-dashboard).

Tick **Stay signed in on this browser** to stay signed in until 30 days pass
without a visit. Otherwise you are signed out after 30 minutes without use.
**Sign out** ends the sign-in of this browser or of every browser, and never an
app's.

### A password for the dashboard

Every program that holds your `MCP_AUTH_TOKEN` can open the dashboard with it.
To keep those programs out, set `DASHBOARD_PASSWORD` under **Variables** to 32
or more random letters and digits, which a password manager makes, and apply the
staged change. Only that password then opens the dashboard, and your apps keep
working. Seal it, as [Security](#security) shows, or anyone who can read this
service's variables on Railway still gets in.

## Signed-in apps

The [dashboard](#vault-cortex-dashboard)'s **Signed-in apps** page shows who
approved each app and when it last renewed its sign-in. An app in use does so
about every 6 hours.

- **To sign an app out,** tick it and press **Sign out selected**. It loses
  access at once, and the others stay connected. The connectors in claude.ai,
  Claude Desktop and Claude Mobile share one sign-in, so they sign out together.
- **Lost a device?** Follow the steps under **Lost a device?** on the page. A
  token, secret or password saved on the device works until you change it under
  **Variables** and apply the staged change.
- **To tell your own devices apart,** give each an entry in `MEMBER_SECRETS`,
  such as `alex-laptop`, and sign in on that device with its secret. The list
  then shows that name, and removing the entry signs out only that device.
  [Sharing a vault with several people](#sharing-a-vault-with-several-people)
  has the steps.
- **Not on the list:** an app that sends `MCP_AUTH_TOKEN` as a bearer token.
  Only changing the token stops it.
- **To turn the page off,** set `SIGN_INS_PAGE_ENABLED` to `false` under
  **Variables** and apply the staged change. The dashboard has no other page, so
  that turns it off too. Turn it on again to add a person, or if you lose a
  device, because nothing else lists the signed-in apps or signs one out.

## Sharing a vault with several people

Give each person their own secret for the consent page, so removing one person
signs out only them. Every person has full access to the vault. Keep
`MCP_AUTH_TOKEN` for yourself, because whoever has it can approve apps even
after you remove their entry. It also opens the
[dashboard](#vault-cortex-dashboard), where everyone can be signed out, unless
you set [a password](#a-password-for-the-dashboard) for the dashboard.

To add a person, type a name under **Add a person or device** on the
[Signed-in apps](#signed-in-apps) page, press **Create secret** and follow the
steps it shows.

To remove a person, delete their entry from `MEMBER_SECRETS` under **Variables**
and apply the staged change. If you sealed the variable, enter the whole list
again without them. Signing their apps out isn't enough, because their secret
still works.

The remote guide's
[section on sharing](../remote/#sharing-a-vault-with-several-people) says what
to send each person and what their names do.

## Troubleshooting

**The setup page shows an error after signing in.** The page tells you
what went wrong:

- **Wrong email, password or two-factor code:** try again on the same page.
- **"There is no vault named …":** `VAULT_NAME` doesn't match a vault in your
  Obsidian account exactly (it is case-sensitive). The page lists the account's
  vaults. Fix `VAULT_NAME` under the service's
  **Variables** tab and apply the staged change — Railway redeploys with it.
- **"… is end-to-end encrypted, and `VAULT_PASSWORD` is not set":** add the
  vault's encryption password as `VAULT_PASSWORD` under **Variables** and apply
  the staged change.
- **"Obsidian did not accept `VAULT_PASSWORD`":** the encryption password is
  wrong. Fix `VAULT_PASSWORD` under **Variables** and apply the staged change.

After a change under **Variables**, wait for the redeploy, then sign in on the
page again.

**`VAULT_NAME is not set` in the logs.** Add it under **Variables** and
apply the staged change — Railway redeploys with it.

**The deploy timed out waiting for the health check.** The template allows
15 minutes (`RAILWAY_HEALTHCHECK_TIMEOUT_SEC`) from container start. The
first start of a large vault — download plus search-index build — can exceed
that. **Redeploy**: the files and index that already reached the volume are
reused, so the second attempt is much faster. If it times out again,
**Redeploy** again: each attempt continues where the last one stopped. To give
each attempt longer, raise `RAILWAY_HEALTHCHECK_TIMEOUT_SEC` under
**Variables**.

**The logs repeat `ENOSPC: no space left on device`.** The volume is full. On
the trial plan, upgrade to Hobby first: a volume created on the trial plan is
0.5 GB, and upgrading does not enlarge it. Then make the volume larger from its
settings on the project canvas.

If Railway offers no larger size for the volume:

- **It was created on the trial plan, or files you can leave out of sync filled
  it:** replace it with the steps below. The earlier versions of your notes are
  deleted with the old volume.
- **Anything else filled it:** move to a plan with larger volumes, then make the
  volume larger.

To replace the volume:

1. If files you can leave out of sync filled it, first leave them out with
   `SYNC_FILE_TYPES` or `SYNC_EXCLUDED_FOLDERS` under **Variables**, and apply
   the staged change. `image,audio,video,pdf` leaves out everything under
   **Sync all other types**.
2. Delete the volume (**Settings → Volumes**), add a new one at `/persist`,
   then **Redeploy**.
3. If you signed in on the setup page,
   [sign in there again](#sign-in-to-obsidian-sync). The container then
   downloads the vault again, like a first deploy.
4. Remove and re-add the server in each MCP client, because the new volume
   has no record of them.

**Every edit is refused with "no space left on device" or "its earlier text
could not be kept".** The volume is full, or the server can't write to it. An
edit is refused rather than made with no way back.

- **If the volume is full,** make it larger as the entry above says. To give
  the [earlier versions](../remote/README.md#version-history) of your notes less
  of it, you can also add `VERSION_HISTORY_MAX_BYTES` or
  `VERSION_HISTORY_RETENTION_DAYS` under **Variables** with a value below its
  default, and apply the staged change. The remote guide's
  [Configuration](../remote/README.md#configuration) table has the defaults.
- **If the volume already has room,** the service's logs (**Deployments → View
  logs**) name the reason. To edit without keeping earlier versions meanwhile,
  add `VERSION_HISTORY_ENABLED=false` under **Variables** and apply the staged
  change.

**A redeploy took as long as the first deploy and downloaded the whole vault
again.** The volume was replaced, or `/persist/config` was removed, so the
container started over with a fresh Obsidian Sync connection. If the volume
was replaced, remove and re-add the server in each MCP client; nothing else
needs cleaning up. To switch to another vault, don't remove `/persist/config` on
its own: follow the last step of the next entry.

**`This install is set up to sync a different vault than VAULT_NAME.`** The
container refused to start because the volume holds the Obsidian Sync setup
for another vault, usually after `VAULT_NAME` was changed. Starting would
merge the two vaults' notes. Nothing was changed, and the log line after it
names both vaults. Then do one of these:

- If `VAULT_NAME` is a mistake, set it back under **Variables** and apply the
  staged change.
- To serve the other vault as well, deploy it as a separate Railway service
  with its own volume, and leave this one on its original vault. The new
  service has its own URL and `MCP_AUTH_TOKEN`, so connect it as its own
  server in your MCP client.
- To switch this service to the new vault, delete the volume
  (**Settings → Volumes**), add a new one at `/persist`, then **Redeploy**.
  If you signed in on the setup page,
  [sign in there again](#sign-in-to-obsidian-sync). The container then downloads
  the new vault like a first deploy, and the old vault stays in Obsidian Sync.
  The earlier versions of the old vault's notes are deleted with the old volume.
  The new one has no record of your signed-in MCP clients, so remove and re-add
  the server in each client.
  Removing only `/persist/config` would upload the old vault's notes into the
  new one.

**`The vault is empty but this device has previously synced.`** The
container refused to start because the vault directory on the volume is
empty while the device state says a sync already happened — starting would
push deletions to your other devices. This happens only if something removed
`/persist/vault` by hand. Do one of these:

- Restore the volume from a backup (the volume's **Backups** tab).
- Start over on a new volume, because `/persist/config`, which holds the device
  state, can't be removed by hand while the container keeps stopping. Delete the
  volume (**Settings → Volumes**), add a new one at `/persist`, then
  **Redeploy**. If you signed in on the setup page,
  [sign in there again](#sign-in-to-obsidian-sync). The container then downloads
  the vault from Obsidian Sync like a first deploy. The new volume has no record
  of your signed-in MCP clients, so remove and re-add the server in each client.
  The earlier versions of your notes are deleted with the old volume.

**`First sync failed with N file(s) still waiting to download.`** The
container stopped on purpose. Some files in your Obsidian Sync vault haven't
downloaded to the server yet, and starting two-way sync without them would
delete them from your other devices. This usually happens when many files
need to download at once, such as right after you change `SYNC_FILE_TYPES` or
`SYNC_EXCLUDED_FOLDERS`, or after an update adds a type to the
`SYNC_FILE_TYPES` default.

1. Click **Redeploy**. If the failure was a dropped connection, the next
   start picks up where this one stopped.
2. If it stops again with the same message, set `SYNC_MODE` to `pull-only`
   under **Variables** and apply the staged change. The server starts and
   keeps retrying the downloads, and `pull-only` never deletes anything from
   Obsidian Sync. The server is read-only until you switch back.
3. Later, set `SYNC_MODE` back to `bidirectional` and apply the staged
   change. If the container stops with this message again, the downloads
   haven't finished yet, so switch back to `pull-only` and try again later.

If it still stops after several hours, one file is probably failing to
download every time. In the logs, the `Downloading` line just before
`Sync error:` names it. Then do one of these:

- Fix the file in Obsidian on another device.
- Delete it in Obsidian on another device. The deletion reaches every
  device. Obsidian Sync's version history (Settings → Sync → Deleted files)
  keeps a deleted note for 1 month on Sync Standard and 12 months on Sync
  Plus, and a deleted attachment for two weeks on either plan.
- Add its folder to `SYNC_EXCLUDED_FOLDERS`. That keeps every file in the
  folder off the server, not just the failing one.
- If it is a CSV, script, archive, office file or another file under
  **Sync all other types**, set `SYNC_FILE_TYPES` to `image,audio,video,pdf`.
  The server then stops downloading any such file and stops uploading the ones
  an agent writes.

N can be higher than the number of files you expect. It includes files that
your `SYNC_FILE_TYPES`, `SYNC_EXCLUDED_FOLDERS`, or `SYNC_CONFIGS` settings
leave out, and a sync that completes skips those.

**`ob sync-config --mode '…' failed`, or `"SYNC_MODE" should be one of …`.**
`SYNC_MODE` isn't one of `bidirectional`, `pull-only`, or `mirror-remote`, so
the server can't start. Before your first Obsidian sign-in, you see the second
message, and the `/setup` page doesn't load. Fix the value under **Variables**
and apply the staged change.

**"This sign-in can't continue", and the page says the server couldn't load the
app's details.** The server downloads those details from the website of your
MCP client's maker. Try again in a minute. If it keeps failing, that site may
refuse your hosting provider's addresses. Clients already signed in stay
connected. To make new sign-ins register the client instead:

1. Add `CIMD_ENABLED=false` under **Variables** and apply the staged change.
2. Remove the server from the client that can't sign in and add it again.
