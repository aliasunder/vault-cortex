# Render Quickstart (one-click)

Run Vault Cortex on [Render](https://render.com) from a button — no server to
manage.

What you end up with:

- A copy of your vault on Render, kept current by Obsidian Sync in both
  directions.
- Any MCP client can search, read, and write it from anywhere.
- HTTPS, restarts, and a generated access token, handled by Render.
- One disk holding the vault copy, the search index and its models, and the
  Sync connection.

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
Install Vault Cortex for me on Render. Download this guide with curl, read all of it, then follow it: https://raw.githubusercontent.com/aliasunder/vault-cortex/main/llms-install.md
```

**Contents** — [Prerequisites](#prerequisites) · [Deploy](#deploy) · [Your URL and token](#your-url-and-token) · [Sign in to Obsidian Sync](#sign-in-to-obsidian-sync) · [Security](#security) · [First start](#first-start) · [Connect](#connect-your-mcp-client) · [Verify](#verify) · [Updating](#updating) · [Restart, stop, delete](#restart-stop-delete) · [Config](#configuration) · [Dashboard](#vault-cortex-dashboard) · [Signed-in apps](#signed-in-apps) · [Sharing](#sharing-a-vault-with-several-people) · [Troubleshooting](#troubleshooting)

## Prerequisites

- A [Render](https://render.com) account with a payment card on file. You
  don't need a paid Render plan — the free Hobby workspace works — but the
  server itself is paid: the **Standard** instance (1 CPU, 2 GB) and the
  5 GB disk the Blueprint creates cost about **$26 USD/month** together,
  the instance billed by the second and the disk as its own line item
  ([Render's pricing](https://render.com/pricing)).
- An [Obsidian Sync](https://obsidian.md/sync) subscription

## Deploy

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/aliasunder/vault-cortex)

Render asks for a card first if your workspace has none on file, then reads
the Blueprint — Render's name for a ready-made deployment recipe stored in
the repository — and asks for a **Blueprint Name** (any name) and four
values before it creates anything. Only `VAULT_NAME` is required; the rest
are optional:

| Field                 | Value                                                                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OBSIDIAN_AUTH_TOKEN` | Leave empty — you sign in through the setup page after deploy (see [Sign in to Obsidian Sync](#sign-in-to-obsidian-sync)). Or paste a token from `npx vault-cortex@latest get-sync-token` to skip the setup page                |
| `VAULT_NAME`          | Your vault's name, the same as it is in Obsidian                                                                                                                                                                                |
| `VAULT_PASSWORD`      | Only if your vault uses end-to-end encryption; otherwise leave empty                                                                                                                                                            |
| `TZ`                  | Your timezone as an [IANA name](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones#List) (`America/Toronto`) — decides what "today" means for daily notes, task due dates, and memory timestamps. Leave empty for UTC |

![Render Blueprint form showing OBSIDIAN_AUTH_TOKEN, VAULT_NAME, VAULT_PASSWORD, and TZ fields](img/render-blueprint.jpg)

Fill in at least the vault name **before** the first deploy. Click **Deploy
Blueprint**. Render creates the service and disk, pulls the image, and
starts the first deploy. Everything else — the MCP token, the public URL,
the port, the storage layout — is set by the Blueprint.

## Your URL and token

- **URL:** shown as a link at the top of the service page. Render builds it
  from the service name the Blueprint sets, `vault-cortex`, plus four random
  characters, because `onrender.com` subdomains are unique across all of
  Render and the bare name is taken. Expect
  `https://vault-cortex-xxxx.onrender.com`. Wherever this guide shows
  `<host>`, put your own `vault-cortex-xxxx.onrender.com` address in its
  place: `https://<host>/mcp` becomes
  `https://vault-cortex-xxxx.onrender.com/mcp`.

  ![Render service page showing the URL, Live status, and deploy history](img/render-service.jpg)

- **Token:** `MCP_AUTH_TOKEN` under the service's **Environment** tab. Render
  generated it for you; your MCP client enters it once on the consent page.

  ![Render Environment tab with MCP_AUTH_TOKEN and other variables](img/render-environment.jpg)

## Sign in to Obsidian Sync

**Keeping folders off the server?** Set [`SYNC_EXCLUDED_FOLDERS`](#configuration)
before you sign in.

When the service shows a green **Live** badge, sign in to Obsidian Sync
through the setup page:

![The Connect Obsidian Sync setup page with MCP token, email, and password fields](../img/setup-sign-in.jpg)

1. **Copy `MCP_AUTH_TOKEN`** from the service's **Environment** tab — click
   the eye icon to reveal it, then copy the value.
2. **Open the setup page**: click the URL at the top of the service page —
   the server sends your browser straight to the sign-in page. (Adding
   `/setup` to the address goes to the same place.)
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

![Setup complete — "Your vault is ready" with the MCP URL](img/render-setup-complete.jpg)

<details>
<summary><strong>Already have a token?</strong></summary>

<a id="getting-your-obsidian-sync-token"></a>

If you already have an Obsidian Sync token (from a previous deploy, from the
CLI, or from a manual login), paste it into the `OBSIDIAN_AUTH_TOKEN` field
on the Blueprint form — the container skips the setup page and starts
syncing immediately. The form has no field for `SYNC_EXCLUDED_FOLDERS`, so to
keep folders off the server, leave the token empty and use the setup page.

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
Render's edge and is checked by the server before any vault data moves:

- **Always HTTPS.** Render provisions and renews the certificate and
  terminates TLS at its edge; the container is never reachable directly.
- **Nothing without the token.** `/mcp` answers `401` to any request that
  lacks a valid token, and `403` to a browser page on another site before the
  token is checked. OAuth clients get one through the consent page (full
  OAuth 2.1 with PKCE and refresh-token rotation); scripts send
  `MCP_AUTH_TOKEN` as a bearer header. The login, registration, and token
  endpoints are rate-limited per visitor address.
- **Encrypted at rest, snapshotted daily.** The disk holding your vault,
  index, and Sync device state is encrypted, and Render snapshots it every
  24 hours (kept at least seven days) — restore from **Disks → Snapshots**.
- **Logs carry no secrets.** The server logs note paths, headings, search
  queries, and error text — your vault's own metadata — never tokens,
  passwords, or note bodies.

What the server can't protect is the Render account that holds it: anyone
who can open this service in Render's dashboard can read the environment
variables, the logs, and the disk. Two steps close that, both from Render's
dashboard:

1. **Turn on two-factor authentication** for your Render account
   (**Account Settings → Account Security**). The environment variables
   hold the credentials that grant access to your vault.
2. **Keep the workspace to yourself.** Members you invite can read every
   environment variable and every log line, search queries included.

Optional settings narrow what a connected client can do — change them
under **Environment**: `READONLY_MODE=true` removes every tool that writes
to the vault, and `FILE_TOOLS_ENABLED=false` or `MEMORY_ENABLED=false` hide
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
traffic. A vault of a few thousand notes takes two to three minutes; Render
allows up to 15 minutes, and a large vault can take most of it. Until the
index is built, the URL answers `502` — that is Render waiting, not a
failure.

Watch the **Logs** tab. Lines prefixed `[obsidian-sync]` are the Sync setup
and download; `[vault-cortex]` lines show the storage layout and the public
URL the container derived (`PUBLIC_URL derived from RENDER_EXTERNAL_URL`);
the structured JSON lines are the MCP server. `server started` means the
deploy is about to go live.

## Connect your MCP client

The same three steps in every app:

1. In Claude Desktop, claude.ai, Perplexity, or any app with an **Add custom
   connector** (remote MCP server) option, paste
   `https://<host>/mcp` — the MCP URL the setup page showed when it
   finished. Leave Client ID and Secret empty.
2. A consent page opens in your browser. Approve it with the
   `MCP_AUTH_TOKEN` Render generated.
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

Image services on Render don't redeploy on their own when a new image is
published. To update: open the service, click **Manual Deploy → Deploy latest
reference**. Render pulls the current `:remote` image and restarts the
container. Your vault and search index stay on the disk, so the update takes
a minute or two: the new image is pulled, then the container starts the same
way a restart does.

Before you redeploy, skim
[GitHub Releases](https://github.com/aliasunder/vault-cortex/releases) — each
release lists what changed since the last one, and an entry marked
**Breaking change** means a setting or behavior you rely on may have moved.

## Restart, stop, delete

- **Restart** — on the service, **Manual Deploy → Restart service**. Same
  container, same disk.
- **Stop** — **Settings → Suspend Service**. The instance stops billing;
  the disk and everything on it stay, and Render bills disks separately at
  $0.25 USD per GB per month — about $1.25 a month for the 5 GB disk — so
  expect that charge to continue until the service is deleted. **Resume**
  picks up where it left off.
- **Delete** — two steps, because the Blueprint would otherwise re-create
  the service: from Render's dashboard, open **Blueprints** in the left nav, open
  your Blueprint → **Settings → Disconnect Blueprint**, then the service →
  **Settings → Delete Service**. Deleting the service deletes the disk too.
  Your vault in Obsidian Sync is untouched — the container only held a copy.
  The [earlier versions](../remote/README.md#version-history) of your notes that
  the server kept are deleted with the disk.

## Configuration

The Blueprint sets these; change them under the service's **Environment**
tab (each change triggers a redeploy):

| Variable                | Value           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_ROOT`          | `/persist`      | Where the disk is mounted — the vault, search index and its models, Sync device state, and logs live under it. Must not contain `*`, `?`, or `[`. Leave as is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PORT`                  | `8000`          | The port the image listens on. Leave as is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DEVICE_NAME`           | `vault-cortex`  | The device name that labels this container's changes in Obsidian's sync log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `TRUST_PROXY_HOPS`      | `2`             | Render's network puts two proxies between a visitor and the container; this lets the server see the visitor's real address in its logs and rate limits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MCP_AUTH_TOKEN`        | generated       | Your MCP client's token. Change it here to rotate it — every connected client re-authorizes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `OBSIDIAN_AUTH_TOKEN`   | from setup page | Obsidian Sync login. Set by the setup page on first deploy (written to the disk). To sign in with a different account, set a new token here — it always overrides the file on the disk. A token set here that Obsidian rejects stops the container, because the setup page cannot replace it. Fix or clear it and save.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `VAULT_NAME`            | yours           | The vault this container syncs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `VAULT_PASSWORD`        | yours / empty   | End-to-end encryption password, if your vault has one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `TZ`                    | yours / empty   | Timezone for daily notes, task due dates, and memory timestamps. Empty means UTC.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `MEMORY_ENABLED`        | `true`          | The About Me/ memory layer and its tools. Set `false` to hide them and skip creating the folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `EMBEDDING_ENABLED`     | `true`          | Semantic search. Set `false` to skip the models and use keyword search only — the container fits in much less memory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `READONLY_MODE`         | `false`         | Set `true` to hide every tool that changes the vault — clients can only read and search. Always on when `SYNC_MODE` is `pull-only` or `mirror-remote`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `FILE_TOOLS_ENABLED`    | `true`          | `vault_read_file`, `vault_write_file`, `vault_delete_file`, `vault_move_file` and `vault_list_files`. Set `false` to hide them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `UPLOAD_LINKS_ENABLED`  | `false`         | Set `true` to let an agent that can run `curl` save a large image, PDF or text file through a one-time link, without sending it through the conversation. This setting adds the `vault_get_upload_link` tool and the `/upload` route (see the remote quickstart's [Upload links](../remote/README.md#upload-links)). The tool is hidden while `FILE_TOOLS_ENABLED` is `false`, the server is read-only, or `DISABLED_TOOLS` lists `vault_write_file`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SYNC_MODE`             | `bidirectional` | Sync direction: `bidirectional`, `pull-only` (the server receives changes and never uploads any), or `mirror-remote` (the same, and Obsidian Sync also undoes any change made to the server's copy by hand). In both one-way modes, every tool that changes the vault is hidden, whatever `READONLY_MODE` says. An invalid value stops the container at boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CONFLICT_STRATEGY`     | `merge`         | Obsidian Sync conflict resolution: `merge` integrates changes automatically; `conflict` writes a separate conflict file. In two-way sync, a device holding an older copy of a note can still replace what the server just wrote. To get the server's version back, in Obsidian's File explorer, right-click the note (on a phone, long-press it) and choose **Open version history**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SYNC_EXCLUDED_FOLDERS` | _(empty)_       | Folders to leave out of sync, comma-separated and named exactly as in Obsidian — the same list as Obsidian's Sync → Excluded folders. Set it before you sign in (see [Keep folders off the server](../remote/README.md#keep-folders-off-the-server)). Empty excludes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SYNC_FILE_TYPES`       | _(empty)_       | Attachment types to sync, comma-separated — the same toggles as Obsidian's Sync → Selective sync. **Valid values:** `image`, `audio`, `video`, `pdf`, `unsupported`. **Empty (default):** `image,audio,video,pdf,unsupported`; a set value replaces the whole list. `unsupported` is Obsidian Sync's **Sync all other types**: the CSV, JSON, TXT, HTML, script and other UTF-8 files Vault Cortex reads and writes, plus archives and office files it stores but can't read; SVG syncs as `image`, and notes, canvases, and bases always sync. While this list includes `unsupported`, the server uploads these files in two-way sync, the ones an agent writes included. Other devices send and receive them only with **Sync all other types** turned on in their own Sync settings, so turn it on for every device that holds or should receive them. To stop syncing them, set `image,audio,video,pdf`; the copies already on the server stay. A value with an invalid entry is skipped whole, with a warning in the logs, and only `image,audio,video,pdf` sync. |
| `LOG_DIR`               | derived         | Log files, kept 90 days on the disk — the platform's own log viewer keeps only the last 7 days on Hobby plans. Set `none` to keep logs in the platform viewer only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

`SYNC_MODE`, `CONFLICT_STRATEGY`, `SYNC_EXCLUDED_FOLDERS`, and
`SYNC_FILE_TYPES` are the settings most worth changing on a hosted instance;
the Blueprint pre-fills them with the image defaults so you can edit them in
place. `LOG_DIR` is not pre-filled — the container derives it at every start,
and `none` is the only value worth setting by hand. Every other optional
setting uses the same names as the remote quickstart's
[Configuration table](../remote/#configuration), including `LOG_MAX_DAILY_MB`
and `LOG_RETENTION_DAYS` for smaller disks — add it as a new environment
variable.

Don't set `PUBLIC_URL` or `VAULT_PATH` — the container derives
them from `STORAGE_ROOT` and Render's own address variable at every start.

Instance size and disk size are changed under **Settings** (Render can grow a
disk, never shrink it).

**Manual sync** on the Blueprint's page resets the instance size and the
pre-filled settings (`READONLY_MODE=true` becomes `false`,
`SYNC_MODE=pull-only` becomes `bidirectional`, and `SYNC_EXCLUDED_FOLDERS`
becomes empty, so those folders download), but keeps your token and the values
you entered. Render lists the changes before you approve them.

## Vault Cortex dashboard

Your server has a dashboard of its own, beside Render's. Open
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
To keep those programs out, set `DASHBOARD_PASSWORD` under **Environment** to 32
or more random letters and digits, which a password manager makes, then save and
deploy. Only that password then opens the dashboard, and your apps keep working.
Anyone who can read this service's variables on Render still gets in.

## Signed-in apps

The [dashboard](#vault-cortex-dashboard)'s **Signed-in apps** page shows who
approved each app and when it last renewed its sign-in. An app in use does so
about every 6 hours.

- **To sign an app out,** tick it and press **Sign out selected**. It loses
  access at once, and the others stay connected. The connectors in claude.ai,
  Claude Desktop and Claude Mobile share one sign-in, so they sign out together.
- **Lost a device?** Follow the steps under **Lost a device?** on the page. A
  token, secret or password saved on the device works until you change it under
  **Environment** and deploy the change.
- **To tell your own devices apart,** give each an entry in `MEMBER_SECRETS`,
  such as `alex-laptop`, and sign in on that device with its secret. The list
  then shows that name, and removing the entry signs out only that device.
  [Sharing a vault with several people](#sharing-a-vault-with-several-people)
  has the steps.
- **Not on the list:** an app that sends `MCP_AUTH_TOKEN` as a bearer token.
  Only changing the token stops it.
- **To turn the page off,** set `SIGN_INS_PAGE_ENABLED` to `false` under
  **Environment**, then save and deploy. The dashboard has no other page, so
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

To remove a person, delete their entry from `MEMBER_SECRETS` under
**Environment**, then save and deploy. Signing their apps out isn't enough,
because their secret still works.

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
  **Environment** tab and save — saving redeploys the service.
- **"… is end-to-end encrypted, and `VAULT_PASSWORD` is not set":** add the
  vault's encryption password as `VAULT_PASSWORD` under **Environment** and save.
- **"Obsidian did not accept `VAULT_PASSWORD`":** the encryption password is
  wrong. Fix `VAULT_PASSWORD` under **Environment** and save.

After a change under **Environment**, wait for the redeploy, then sign in on the
page again.

**`VAULT_NAME is not set` in the logs.** Add it under **Environment** and
save — saving redeploys the service.

**The deploy timed out waiting for the health check.** Render allows 15
minutes from container start. The first start of a large vault — download
plus search-index build — can exceed that. Click **Manual Deploy → Deploy
latest reference**: the files and index that already reached the disk are
reused, so the second attempt is much faster. If it times out again, deploy
again: each attempt continues where the last one stopped.

**Every edit is refused with "no space left on device" or "its earlier text
could not be kept".** The disk is full, or the server can't write to it. An edit
is refused rather than made with no way back.

- **If the disk is full,** make it larger under **Settings**. To give the
  [earlier versions](../remote/README.md#version-history) of your notes less of
  it, you can also add `VERSION_HISTORY_MAX_BYTES` or
  `VERSION_HISTORY_RETENTION_DAYS` under **Environment** with a value below its
  default, and save. The remote guide's
  [Configuration](../remote/README.md#configuration) table has the defaults.
- **If the disk already has room,** the **Logs** tab names the reason. To edit
  without keeping earlier versions meanwhile, add
  `VERSION_HISTORY_ENABLED=false` under **Environment** and save.

**A redeploy took as long as the first deploy and downloaded the whole vault
again.** The disk was replaced, or `/persist/config` was removed, so the
container started over with a fresh Obsidian Sync connection. If the disk
was replaced, remove and re-add the server in each MCP client; nothing else
needs cleaning up. To switch to another vault, don't remove `/persist/config` on
its own: follow the last step of the next entry.

**`This install is set up to sync a different vault than VAULT_NAME.`** The
container refused to start because the disk holds the Obsidian Sync setup
for another vault, usually after `VAULT_NAME` was changed. Starting would
merge the two vaults' notes. Nothing was changed, and the log line after it
names both vaults. Then do one of these:

- If `VAULT_NAME` is a mistake, set it back under **Environment** and save.
- To serve the other vault as well, deploy the Blueprint again for it, as a
  separate service with its own disk, and leave this one on its original
  vault. The new service has its own URL and `MCP_AUTH_TOKEN`, so connect it
  as its own server in your MCP client.
- To switch to the new vault, deploy the Blueprint again for it, then delete
  this service (see [Restart, stop, delete](#restart-stop-delete)). The new
  service downloads the new vault like a first deploy, and the old vault
  stays in Obsidian Sync. The earlier versions of the old vault's notes are
  deleted with the old disk. Connect your MCP client to the new service's URL
  with its `MCP_AUTH_TOKEN`. Removing only `/persist/config` would upload the
  old vault's notes into the new one.

**`The vault is empty but this device has previously synced.`** The
container refused to start because the vault directory on the disk is empty
while the device state says a sync already happened — starting would push
deletions to your other devices. This happens only if something removed
`/persist/vault` by hand. Do one of these:

- Restore the disk from a snapshot (**Disks → Snapshots** on the service page).
- Start over on a new disk, because `/persist/config`, which holds the device
  state, can't be removed by hand while the container keeps stopping. Deploy the
  Blueprint again, then delete this service (see
  [Restart, stop, delete](#restart-stop-delete)). The new service downloads the
  vault from Obsidian Sync like a first deploy. The earlier versions of your notes
  are deleted with the old disk. Connect your MCP client to its URL with its
  `MCP_AUTH_TOKEN`.

**`First sync failed with N file(s) still waiting to download.`** The
container stopped on purpose. Some files in your Obsidian Sync vault haven't
downloaded to the server yet, and starting two-way sync without them would
delete them from your other devices. This usually happens when many files
need to download at once, such as right after you change `SYNC_FILE_TYPES` or
`SYNC_EXCLUDED_FOLDERS`, or after an update adds a type to the
`SYNC_FILE_TYPES` default.

1. Click **Manual Deploy → Deploy latest reference**. If the failure was a
   dropped connection, the next start picks up where this one stopped.
2. If it stops again with the same message, set `SYNC_MODE` to `pull-only`
   under **Environment** and save. The server starts and keeps retrying the
   downloads, and `pull-only` never deletes anything from Obsidian Sync.
   The server is read-only until you switch back.
3. Later, set `SYNC_MODE` back to `bidirectional` and save. If the container
   stops with this message again, the downloads haven't finished yet, so
   switch back to `pull-only` and try again later.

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
message, and the `/setup` page doesn't load. Fix the value under
**Environment** and save — saving redeploys the service.

**"This sign-in can't continue", and the page says the server couldn't load the
app's details.** The server downloads those details from the website of your
MCP client's maker. Try again in a minute. If it keeps failing, that site may
refuse your hosting provider's addresses. Clients already signed in stay
connected. To make new sign-ins register the client instead:

1. Add `CIMD_ENABLED=false` under **Environment** and save.
2. Remove the server from the client that can't sign in and add it again.
