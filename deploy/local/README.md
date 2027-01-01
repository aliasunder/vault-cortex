# Local Quickstart

Run Vault Cortex on your machine against a local Obsidian vault. No cloud, no
Obsidian Sync — just Docker and a folder of `.md` files.

Want an AI agent to lead you through this? Paste this into an agent that can run
commands on your computer:

```text
Install Vault Cortex for me on this computer. Download this guide with curl, read all of it, then follow it: https://raw.githubusercontent.com/aliasunder/vault-cortex/main/llms-install.md
```

**Contents** — [Prerequisites](#prerequisites) · [Setup](#setup) · [Connect](#connect-your-mcp-client) · [Verify](#verify) · [Monitoring](#monitoring) · [Updating](#updating) · [Restart](#restart) · [Stop](#stop) · [More than one vault](#run-more-than-one-vault) · [Windows](#windows-docker-desktop) · [Memory](#memory) · [File Tools](#file-tools) · [Upload links](#upload-links) · [Read-only](#read-only-mode) · [Create-only](#create-only-mode) · [One folder](#point-the-server-at-one-folder) · [Deleting](#deleting-notes-and-files) · [Daily Notes](#daily-notes) · [Config](#configuration) · [Other languages](#search-in-another-language) · [Reranking](#rerank-in-another-language) · [Signed-in apps](#signed-in-apps) · [Sharing](#sharing-a-vault-with-several-people) · [Limit one agent](#limit-what-a-person-or-agent-can-do) · [Troubleshooting](#troubleshooting)

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) (v20.10+), or Podman with its
  `docker` command (the `podman-docker` package on Linux). On Linux, Podman
  without root needs one setting before the first start: see
  **On Podman** under [Troubleshooting](#troubleshooting)
- Node.js >= 22.12 — only for the CLI setup below; the
  [manual setup](#setup) needs just Docker
- An Obsidian vault (or any folder of Markdown files)

## Setup

> **On Windows?** Read [Windows (Docker Desktop)](#windows-docker-desktop)
> before you start.

```bash
npx vault-cortex@latest init
```

The CLI asks for your vault path, writes the config files and the MCP token
(`MCP_AUTH_TOKEN`) to a new `vault-cortex` folder, starts the server, and
prints the token with the steps to connect an app
([CLI reference →](../../cli/)). At the vault path prompt, type the path with
or without quotes, or drag the folder into the terminal.

What happens on first start:

- The image is pulled (~150MB)
- The keyword index builds in seconds — search works right away
- The semantic (embedding) index builds in the background — expect a few
  minutes on a large vault; keyword search works meanwhile, and semantic
  matches appear as each note is embedded

<details>
<summary><strong>Manual setup</strong> (no Node.js needed)</summary>

**1. Get the files:**

```bash
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/local/docker-compose.yml
curl -O https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/local/.env.example
```

Or clone the repo and `cd deploy/local`.

**2. Create your `.env` file:**

```bash
cp .env.example .env
```

**3. Fill in the two required values:**

| Variable         | Value                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_TOKEN` | Generate with `openssl rand -hex 32`                                                                  |
| `VAULT_PATH`     | Absolute path to your vault (e.g. `/Users/you/Documents/MyVault`). Must not contain `*`, `?`, or `[`. |

Windows has no `openssl` by default. This command prints a token there instead:

```bash
docker run --rm --entrypoint node ghcr.io/aliasunder/vault-cortex:latest -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**4. Start the server:**

```bash
docker compose up
```

Add `-d` to run in the background.

**docker run (no Compose):** For when you have neither Node.js nor Compose, or
run Podman directly (swap `docker` for `podman`).

Run it from the folder with your `.env`, with your vault's path after `source=`.
On Windows, use the CLI or Compose instead.

```bash
docker run -d --name vault-cortex \
  --env-file .env \
  -e VAULT_PATH=/vault -e PORT=8000 \
  --mount "type=bind,source=/absolute/path/to/YourVault,target=/vault" \
  -v vault-cortex_mcp_data:/data \
  -p 127.0.0.1:8000:8000 \
  --restart unless-stopped \
  --health-cmd "node -e \"fetch('http://127.0.0.1:8000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
  --health-interval 15s --health-timeout 5s --health-retries 3 \
  --health-start-period 20s \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  ghcr.io/aliasunder/vault-cortex:latest
```

Keep a copy with your own values, because updates and `.env` changes mean
running it again. It ignores `INSTANCE_NAME`, `VAULT_PATH`, `PORT` and
`BIND_ADDRESS` in `.env`.

</details>

## Connect your MCP client

The server listens at `http://localhost:8000/mcp`.

- Some clients call this a "remote MCP server". "Remote" there names the
  connection type (HTTP, as opposed to a stdio process the client launches
  itself); this server still runs entirely on your machine, and only this
  machine can reach it.
- Claude Mobile and claude.ai web can't reach localhost — use the
  [remote quickstart](../remote/) for access from other devices. To connect
  apps on other computers in your home network, see
  [Other computers on your network](#other-computers-on-your-network).

Each app needs the server's token, `MCP_AUTH_TOKEN` in `.env`. If you set up
with the CLI, this command shows it, with the server's address. Run it from the
folder you ran `init` in:

```bash
npx vault-cortex@latest get-auth-token
```

### Claude Code

1. Add the server:

   ```bash
   claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp
   ```

   `--scope user` registers it for every project; drop it to scope the server
   to the current directory only.

2. Sign in:

   ```bash
   claude mcp login vault-cortex
   ```

   A consent page opens in your browser. Approve it with your
   `MCP_AUTH_TOKEN`.

3. Done. The client receives auto-refreshing access tokens, so the token
   itself never sits in client config.

### Claude Desktop

The "Add custom connector" dialog only accepts `https` URLs, so a localhost
server can't be added there. Register it in `claude_desktop_config.json`
(Settings → Developer → Edit Config) through
[mcp-remote](https://github.com/geelen/mcp-remote) — a small helper that lets
Claude Desktop talk to a local HTTP server:

```json
{
  "mcpServers": {
    "vault-cortex": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:8000/mcp",
        "--header",
        "Authorization: Bearer <your MCP_AUTH_TOKEN>"
      ]
    }
  }
}
```

On Windows, spaces inside `args` can be mangled, so use this config instead. It
keeps the header's value under `env`, and `Authorization:${AUTH_HEADER}` has no
space:

```json
{
  "mcpServers": {
    "vault-cortex": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:8000/mcp",
        "--header",
        "Authorization:${AUTH_HEADER}"
      ],
      "env": {
        "AUTH_HEADER": "Bearer <your MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

### Other OAuth clients (Cursor and most MCP clients)

1. Add `http://localhost:8000/mcp` as a remote MCP server, leaving OAuth
   Client ID and Secret empty.
2. A consent page opens in your browser — approve with your `MCP_AUTH_TOKEN`.
3. Done. The client receives auto-refreshing access tokens, so the token
   itself never sits in client config.

### Bearer token (MCP Inspector, scripts, clients without OAuth)

Enter `http://localhost:8000/mcp` as the server URL and your
`MCP_AUTH_TOKEN` as the Bearer token.

**curl:**

```bash
curl -i -H "Authorization: Bearer <your-MCP_AUTH_TOKEN>" http://localhost:8000/mcp
```

The first line shows the status. `405` means the token was accepted (MCP
clients use `POST`), and `401` means it was not.

### Other computers on your network

Apps on another computer in your home network, such as Claude Code, can
connect once this server accepts connections from that network. Claude Mobile
and claude.ai web still need the [remote quickstart](../remote/).

1. Find this computer's address on your network, such as `192.168.1.20`:
   on macOS, System Settings → Wi-Fi → Details → TCP/IP; on Windows,
   Settings → Network & internet → your connection's properties (IPv4
   address); on Linux, `hostname -I`.
2. In `.env`, set `BIND_ADDRESS=0.0.0.0`. The server then accepts connections
   from your network as well as from this computer. Leave `PUBLIC_URL` as it
   is. The server refuses to start with any `http` host there other than
   `localhost`.
3. Apply the change with the method you set up with:
   - CLI: run `npx vault-cortex@latest restart` from the folder you ran `init`
     in.
   - Docker Compose: run `docker compose up -d`.
   - `docker run`: remove the container (`docker rm -f vault-cortex`) and re-run
     the command from [Setup](#setup) with `-p 0.0.0.0:8000:8000`.
4. Connect the other computer to `http://192.168.1.20:8000/mcp`, using your
   own address, and send `Authorization: Bearer <your MCP_AUTH_TOKEN>` as a
   header. MCP clients refuse to sign in with OAuth over plain `http` to
   another computer.
   - For Claude Code:

     ```bash
     claude mcp add --scope user --transport http vault-cortex http://192.168.1.20:8000/mcp --header "Authorization: Bearer <your MCP_AUTH_TOKEN>"
     ```

   - For Claude Desktop, use the [mcp-remote config](#claude-desktop) with
     that address, and add `"--allow-http"` to its `args`.

   Not connecting? Follow "Another computer on your network can't connect"
   under [Troubleshooting](#troubleshooting).

Clients on this computer keep signing in at `http://localhost:8000/mcp`. A
member secret works only on the consent page, so a person on another computer
needs an `https` address;
[Sharing a vault with several people](#sharing-a-vault-with-several-people) has
the steps.

Anyone on that network can now reach the server, and your `MCP_AUTH_TOKEN` and
any member secrets are what keep them out. The token crosses the network
unencrypted, so do this only on a network you trust.

## Verify

```bash
# Health check (no auth required):
curl http://localhost:8000/healthz
# → {"ok":true}

# Server logs (structured JSON lines):
npx vault-cortex@latest logs   # set up with the CLI (run from your init directory)
docker logs vault-cortex       # Compose or docker run
```

## Monitoring

```bash
# Follow the server logs until ctrl-C:
npx vault-cortex@latest logs --follow   # set up with the CLI
docker logs -f vault-cortex             # Compose or docker run

# Container status — "healthy" tracks the server's /healthz:
docker ps
```

## Updating

Update with the same method you set up with — each one manages the container
independently.

**Set up with the CLI?**

```bash
npx vault-cortex@latest upgrade
```

Run it from the same directory where you ran `init` — it pulls the new image
and re-creates the container for you. Nothing is deleted — see
[`upgrade`](../../cli/#upgrade) in the CLI reference for what's preserved
and the `--dir` flag.

**Set up with Docker Compose?** Compose does **not** pull new images on
`up`, so pull explicitly:

```bash
docker compose pull && docker compose up -d
```

**Set up with `docker run` (no Compose)?** Pull the new image, remove the
container, then re-run the `docker run` command from [Setup](#setup):

```bash
docker pull ghcr.io/aliasunder/vault-cortex:latest
docker rm -f vault-cortex
```

## Restart

A restart runs the server's startup again: the server recreates the memory
template files if the memory folder is missing (skipped when `MEMORY_ENABLED=false` or
`READONLY_MODE=true`) and brings the search index up to date with the vault,
including notes changed while it started. The command is the same for every
setup method:

```bash
docker restart vault-cortex
```

> **Changed `.env`?** A restart does **not** re-read `.env` — the container
> has to be re-created:
>
> - **CLI:** run [`npx vault-cortex@latest restart`](../../cli/#restart).
>   [`upgrade`](../../cli/#upgrade) also applies `.env` edits, and pulls the
>   latest image on the way.
> - **Compose:** run `docker compose up -d`, which re-creates services whose
>   configuration changed. If your `docker-compose.yml` has no `env_file: .env`
>   line, first add it above `environment:`. Without that line, a setting
>   `docker-compose.yml` doesn't name never reaches the server, and no message
>   says so.
> - **`docker run`:** remove the container (`docker rm -f vault-cortex`) and
>   re-run the command from [Setup](#setup).
>
> An app keeps the list of tools it read when it connected. After a change that
> shows or hides tools, start a new chat or coding session in each app. If the
> list is still the old one, reconnect the app.

The container also restarts automatically on crash (`restart: unless-stopped`
policy), Docker daemon restart, or system reboot. If the vault folder is
missing when Docker or the computer restarts, such as on a drive that isn't
connected yet, the container stays stopped. To start it again, follow **the
server isn't running after a reboot** under [Troubleshooting](#troubleshooting).

## Stop

```bash
# Stop and remove the container (data persists in Docker volumes):
npx vault-cortex@latest down   # set up with the CLI
docker compose down            # Compose
docker rm -f vault-cortex      # docker run

# Stop and delete all volumes (rebuilds the index and forgets connected clients' sign-ins; reconnect each MCP client):
npx vault-cortex@latest down && docker volume rm vault-cortex_mcp_data   # set up with the CLI
docker compose down -v                                                   # Compose
docker rm -f vault-cortex && docker volume rm vault-cortex_mcp_data      # docker run

# Stop without removing (any setup method):
docker stop vault-cortex
```

**Deleted the volumes?** Each MCP client that signed in through the consent page
has to sign in again. The first **"This sign-in can't continue"** entry under
[Troubleshooting](#troubleshooting) has the steps for each client.

**Set up with the CLI?** Start again any time with
`npx vault-cortex@latest start` — your saved settings are reused
([`down`](../../cli/#down) · [`start`](../../cli/#start) in the CLI
reference).

**Set up with Docker Compose?** Resume with
`docker compose up -d --force-recreate`, which stops if the vault folder is
missing.

**Set up with `docker run` (no Compose)?** Remove the container if you only
stopped it (`docker rm -f vault-cortex`), then re-run the `docker run` command
from [Setup](#setup), which stops if the vault folder is missing.

## Run more than one vault

Each vault gets its own install, with its own folder, `.env`, container,
search index, port and connector. Give every install after the first its own
`INSTANCE_NAME` before its first start. Docker uses that name for the
install's container and for the volume that holds its search index
(`<name>_mcp_data`); the first install keeps the default, `vault-cortex`.

**Set up with the CLI?** Start Docker, so `init` can check which names and
ports are in use. Then, from the folder you ran `init` in the first time, run it again
with a new `--dir`:

```bash
npx vault-cortex@latest init --dir ./vault-cortex-work
```

When this machine already has a `vault-cortex` container or search index
volume, `init` asks for the new install's name and port, for example `work`
and `8001`. It suggests the first port no other container uses, and points
the install's `PUBLIC_URL` at the port you pick. For a scripted setup,
add `--yes --vault-path <path> --instance-name work --port 8001`. Then pass
the same `--dir` to every command for that install:

```bash
npx vault-cortex@latest upgrade --dir ./vault-cortex-work
npx vault-cortex@latest logs --dir ./vault-cortex-work
```

**Set up with Docker Compose?** Set up a new folder as in **Manual setup**
under [Setup](#setup), with its own `MCP_AUTH_TOKEN` and `VAULT_PATH`. In its
`.env`, also set a new `INSTANCE_NAME` and a free `PORT`, and point
`PUBLIC_URL` at that port, or MCP clients can't sign in.
[`.env.example`](./.env.example) describes each setting. Run each install's
`docker compose` commands from its own folder.

**Set up with `docker run` (no Compose)?** Set up a new folder and `.env` the
same way. In the command, change the vault's path, the name in `--name` and the
volume, and the port (`-p 127.0.0.1:8001:8000`).

For each install:

- **Connect it as its own server** in your MCP client, under its own name and
  port. For Claude Code:
  `claude mcp add --scope user --transport http work http://localhost:8001/mcp`,
  then `claude mcp login work`.
- **Update and restart it on its own:**
  - With the CLI: `npx vault-cortex@latest upgrade --dir ./vault-cortex-work`
    to update, or `npx vault-cortex@latest restart --dir ./vault-cortex-work`
    to restart.
  - With Compose: `docker compose pull && docker compose up -d` in its folder.
- **Use its name in `docker` commands.** The commands in this guide that name
  the container or its volume (`docker logs vault-cortex`,
  `docker restart vault-cortex`, `docker stop vault-cortex`,
  `docker rm -f vault-cortex`, `docker volume rm vault-cortex_mcp_data`) take
  the install's name instead, for example `docker logs work` and
  `docker volume rm work_mcp_data`.

**Lost track of an install?** `npx vault-cortex@latest list` shows every
install on this machine with its name, state and port, and the folder of each
one set up with the CLI or Compose. An install built from source isn't listed.

## Windows (Docker Desktop)

Vault Cortex runs in a Linux container, so on Windows it reaches your vault through
Docker Desktop's WSL2 bridge, where two things don't work by default: live
re-indexing (the file watcher's filesystem events don't cross the bridge) and
creating or moving files (the hard links the server uses for this aren't
supported there). **Setting `WINDOWS_MODE=true` handles both** — the watcher
switches to polling, and creating or moving a file stops using hard links — so
a vault on a `C:\` drive works out of the box:

```bash
# in .env
VAULT_PATH=C:\Users\you\MyVault
WINDOWS_MODE=true
```

**Set up with the CLI?** On Windows, `init` writes `WINDOWS_MODE=true` for you.
Inside WSL it writes `false`; for a vault on a Windows drive seen from WSL (a
`/mnt/c/` path), set `WINDOWS_MODE=true` in `.env`, then run
[`npx vault-cortex@latest restart`](#restart) from the folder you ran `init` in.

`WINDOWS_MODE` is safe to leave on for any Windows setup; reading, search, and other
writes work with or without it — it only changes how re-indexing, creating
files and moving files are done.

**For best performance**, keep the vault inside the WSL2 filesystem (ext4) instead —
native filesystem events are lighter than polling, and you can set
`WINDOWS_MODE=false`:

```bash
# inside WSL (e.g. Ubuntu) — vault lives on ext4
mkdir -p ~/vaults/MyVault
# then in .env:  VAULT_PATH=/home/you/vaults/MyVault
```

You can still open and edit a WSL-hosted vault in Obsidian on Windows — it shows up in
File Explorer at `\\wsl$\Ubuntu\home\you\vaults\MyVault`.

## Memory

The memory layer is enabled by default. Set `MEMORY_ENABLED=false` in your
`.env` to disable it — memory tools are hidden, no files are created, and the
server runs without it.

When enabled, the server creates a memory folder (default: `About Me/`) with
starter template files on first startup, and agents grow it from there. A
[read-only](#read-only-mode) server creates no folder. A
[create-only](#create-only-mode) server creates it, but agents can't add to
those files, so you fill them in Obsidian. See [Memory](../../README.md#memory)
in the main README for how the layer works, and
[templates/memory](../../templates/memory/README.md) for the file format.

## File Tools

File tools (`vault_read_file`, `vault_write_file`, `vault_delete_file`,
`vault_move_file`, `vault_list_files`) are enabled by default. Set
`FILE_TOOLS_ENABLED=false` in your `.env` to hide them and leave file content
out of search, or
`DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` to keep
reading files but turn off writing, deleting and moving them.

### Upload links

Set `UPLOAD_LINKS_ENABLED=true` in your `.env` to let an agent that can run
`curl` save a large image, PDF or text file without sending its bytes through
the conversation: `vault_get_upload_link` gives the agent a one-time link and a
`curl` command that sends the file to `/upload` at your `PUBLIC_URL`.

That route answers without your `MCP_AUTH_TOKEN`: the link's code is its only
credential, good for one write of that one file, started within 3 minutes (see
[SECURITY.md](../../SECURITY.md#upload-links)).

While `PUBLIC_URL` is a `localhost` address, the `curl` command works only on
this computer, even after
[Other computers on your network](#other-computers-on-your-network).

A tunnel or proxy in front of the server (see
[Sharing](#sharing-a-vault-with-several-people)) must accept a body up to
`MAX_FILE_BYTES` for an image or PDF, and up to 5 MiB for a text file or a large
MCP request. nginx refuses a body over 1 MB until you raise
`client_max_body_size`.

When the proxy's limit is below `MAX_FILE_BYTES` and you can't raise it, set
`PROXY_MAX_BODY_BYTES` to that limit in bytes: links then take an image or PDF
up to that size, and the agent is told that size before it sends.

## Read-only mode

Set `READONLY_MODE=true` in your `.env` to hide every tool that edits, creates,
moves, or deletes notes or files, then re-create the container as
**Changed `.env`?** under [Restart](#restart) says. Connected clients can read
and search but never edit. The memory folder is not auto-created. The server also stops
removing the notes and files it moved to `.trash`. When you turn the mode off,
it removes the old ones at once (see **Trash** under
[Create-only mode](#create-only-mode)).

**Want one agent to only read while others write?** Leave this mode off and
[limit that agent](#limit-what-a-person-or-agent-can-do).

**The agent sends `MCP_AUTH_TOKEN` as a bearer token?** It can't be limited that
way. Give it a second install of the same vault, as
[Run more than one vault](#run-more-than-one-vault) describes, with the same
`VAULT_PATH` and `READONLY_MODE=true` in its `.env`. If `init` asks what the
install should do, choose **Give this install its own name**. Connect that agent
to the second install only.

**Need finer control?** `DISABLED_TOOLS` hides exactly the tools you name,
comma-separated — e.g. `DISABLED_TOOLS=vault_delete_note,vault_move_note`
keeps writes on but removes deleting and moving notes. Names match the Tool
column in the [README tools table](https://github.com/aliasunder/vault-cortex#tools).
It only ever takes tools away: it can't bring back one that read-only mode
or another setting has already hidden.

## Create-only mode

Set `CREATE_ONLY_MODE=true` in your `.env` to let the agent add to your vault
without touching what is already there, then re-create the container as
**Changed `.env`?** under [Restart](#restart) says. The agent can still read and
search the whole vault, and create notes and files. It can't change, replace,
move or delete one that exists, not even one it has just created. To correct or
delete a note the agent made, use Obsidian.

The mode holds for every client you connect. To limit only one agent, leave the
mode off and [limit that agent](#limit-what-a-person-or-agent-can-do) instead.

**Tasks and memory:** the tools that add a task or a memory entry are hidden,
because each changes an existing note, and so is `memory-review`, the prompt
that proposes memory entries. The agent can still read your tasks and memory,
and create a new note with tasks or a new memory file. If the memory folder is
missing, the server still creates it with its starter files ([Memory](#memory)).

**Trash:** the server stops removing the notes and files it moved to
[`.trash`](#deleting-notes-and-files). When you turn the mode off, it removes at
once everything it moved there more than `TRASH_RETENTION_DAYS` days ago. To keep
it all, set `TRASH_RETENTION_DAYS=none` first.

**Check that the mode is on:** ask the agent to use Vault Cortex to create a note,
and then to replace its text. The note appears, and its text stays the same.

- If the text changes, the server is older than this setting
  ([Updating](#updating)), or `.env` never reached it (see **Changed `.env`?**
  under [Restart](#restart)).
- If no note appears, the server may be [read-only](#read-only-mode).

**What the mode does not stop:**

- A new note or file can hold a script, and a script in Obsidian can change any
  note:
  - **Dataview:** keep **Enable JavaScript queries** off.
  - **Templater:** keep **Trigger Templater on new file creation** off, and leave
    the **User scripts folder** setting blank.
- Obsidian and every other program on your computer change the vault as before,
  and so does an agent that can edit files itself, such as Claude Code.

## Point the server at one folder

Set `VAULT_PATH` in `.env` to one folder of your vault, such as
`/Users/you/Documents/MyVault/Work`, then [re-create the container](#restart),
and the agent can't read, search or change anything outside it. With
`docker run`, put the folder after `source=` in the command instead.

- **Links:** a move or rename doesn't update links in notes outside the folder,
  or links written from the top of your vault, such as `[[Work/Plan]]`.
- **Daily notes:** the server can't read Obsidian's settings from inside the
  folder. If your daily notes are in it, set
  [`DAILY_NOTES_FOLDER`](#daily-notes) to their path inside the folder (`Daily`,
  not `Work/Daily`), and `DAILY_NOTES_FORMAT` if their names don't follow
  `YYYY-MM-DD`.
- **Templates:** a template has to be in the folder too. Ask for your daily
  template by name, because the server can't see which one is set in Obsidian.
  Dates are written as `YYYY-MM-DD` unless the template sets a format.
- **Deletes:** whatever Obsidian is set to, a deleted note or file goes to
  `.trash` inside the folder and is removed after 30 days. To keep it, set
  [`TRASH_RETENTION_DAYS=none`](#deleting-notes-and-files).

## Deleting notes and files

Deletes honor the "Deleted files" setting in Obsidian (Settings → Files and
links), for notes and for other files alike:

- **"Move to system trash" (Obsidian's default)** — the container has no
  system trash, so a deleted note or file moves to the `.trash` folder inside
  your vault, the same fallback Obsidian itself uses when a system trash isn't
  available. The folder is hidden; Cmd+Shift+. in Finder or Ctrl+H in most
  Linux file managers shows it.
  - The server removes what it moved there after 30 days. Set
    `TRASH_RETENTION_DAYS` in `.env` to change the window, or
    `TRASH_RETENTION_DAYS=none` to keep everything it moved there.
  - Anything you or Obsidian put in `.trash` stays until you empty the folder
    yourself.
- **"Move to Obsidian trash (.trash folder)"** — a deleted note or file
  moves to the same `.trash` folder and stays there until you empty it,
  exactly as in Obsidian.
- **"Permanently delete"** — the note or file is removed for good.

To restore a trashed note or file, move it out of `.trash` by hand.

## Daily notes

`vault_get_daily_note` uses the folder, date format and template set in
Obsidian's Daily notes options, read from `.obsidian/daily-notes.json` in your
vault, so there is nothing to set up; a change in Obsidian applies on the next
call. When **New file location** is empty, the server uses Obsidian's **Default
location for new notes**. Daily notes kept there or in the vault root are not
protected by default ([Data Integrity](../../README.md#data-integrity) says why).

For any other note made from a [template](../../README.md#templates), the
server reads the date and time formats in Obsidian's Templates options the same
way, from `.obsidian/templates.json`.

If you use the
[Periodic Notes](https://community.obsidian.md/plugins/periodic-notes) plugin,
whose settings `daily-notes.json` doesn't hold, set `DAILY_NOTES_FOLDER`
(`Journal`, `Planner/Daily`, or `/` for the vault root), `DAILY_NOTES_FORMAT`
(Obsidian's date format tokens, such as `YYYY-MM-DD-dddd` or `YYYY/MM/DD`), or
both in `.env`; a set value wins over `daily-notes.json`.

The server writes dates as an English-language Obsidian does: month and weekday
names (`MMMM`, `MMM`, `dddd`, `ddd`) in English, and weeks that start on Sunday
(`ww`, `gggg`). If your Obsidian runs in another language and your daily note
format uses names or week numbers, the server looks for your daily notes under
the wrong names. Change the format in Obsidian to one made of the year, month and
day numbers, such as `YYYY-MM-DD`. If you set `DAILY_NOTES_FORMAT`, change it to
match.

## Configuration

Only `MCP_AUTH_TOKEN` and `VAULT_PATH` are required. The table lists every optional setting, and
[`.env.example`](./.env.example) documents each one. Apply `.env` edits as
the **Changed `.env`?** note under [Restart](#restart) says.

| Setting                     | Default                                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                | `http://localhost:8000`                       | The address OAuth clients sign in through: `https`, or `http://localhost` with your port. When you change `PORT` or put the server behind an `https` address, change it to match, or MCP clients can't sign in                                                                                                                                                                                                                          |
| `PORT`                      | `8000`                                        | Host port the CLI and Compose publish the server on. The `docker run` command sets its own with `-p`                                                                                                                                                                                                                                                                                                                                    |
| `BIND_ADDRESS`              | `127.0.0.1`                                   | Address on this computer the port is published on. `127.0.0.1` keeps the server reachable from this machine only; `0.0.0.0` lets other devices on your network reach it (see [Other computers on your network](#other-computers-on-your-network)). The CLI and Compose read it; the `docker run` command sets its own with `-p`                                                                                                         |
| `INSTANCE_NAME`             | `vault-cortex`                                | Names this install's container, Compose project and search-index volume. Set it before the first start to run another vault on this machine (see [Run more than one vault](#run-more-than-one-vault)). **Valid values:** two or more lowercase letters, digits, hyphens or underscores, starting with a letter or digit. The CLI and Compose read it; the `docker run` command sets its own with `--name` and the volume name           |
| `TZ`                        | `UTC`                                         | Your IANA timezone (e.g. `America/New_York`) — affects daily note dates, timestamps, and the `{{date}}` and `{{time}}` of a note made from a [template](../../README.md#templates)                                                                                                                                                                                                                                                      |
| `MEMBER_SECRETS`            | none                                          | Consent-page secrets for other people who share the vault, as `name:secret` entries separated by commas; each person types their own secret on the consent page (see [Sharing a vault with several people](#sharing-a-vault-with-several-people)). The server refuses to start on a repeated name or secret, a secret equal to `MCP_AUTH_TOKEN`, a secret shorter than 32 characters, or an `MCP_AUTH_TOKEN` shorter than 32 characters |
| `MEMBER_ACCESS`             | none                                          | Limits people or agents that `MEMBER_SECRETS` lists, as `name:access` entries separated by commas (see [Limit what a person or agent can do](#limit-what-a-person-or-agent-can-do)). **Valid values** for the access: `read-only`, `create-only`. Anyone it doesn't name has full access. The server refuses to start on any other access, a comma at the end, a repeated name, or a name `MEMBER_SECRETS` doesn't list                 |
| `AUTHOR_PROPERTY`           | none                                          | Property set to a person's name when they create a note while signed in with their member secret and leave the property out                                                                                                                                                                                                                                                                                                             |
| `CIMD_ENABLED`              | `true`                                        | Lets an MCP client sign in with the details its maker publishes at an `https` address (a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration)) instead of registering. Clients already signed in stay connected whether this is `true` or `false`. Set `false` when the server can't reach the internet, so that new sign-ins register the client instead    |
| `SIGN_INS_PAGE_ENABLED`     | `true`                                        | Serves the page that lists the signed-in apps and signs them out. Set `false` to turn it off (see [Signed-in apps](#signed-in-apps))                                                                                                                                                                                                                                                                                                    |
| `EMBEDDING_ENABLED`         | `true`                                        | Set `false` for keyword-only search: no model download (~59MB), no vector index, and less memory                                                                                                                                                                                                                                                                                                                                        |
| `EMBEDDING_MODEL`           | `Xenova/bge-small-en-v1.5`                    | The embedding model semantic search runs, as a Hugging Face id (`owner/name`, or `owner/name@commit` for one version). The default is trained on English (see [Search in another language](#search-in-another-language)). Changing it embeds the whole vault again                                                                                                                                                                      |
| `EMBEDDING_DIMENSIONS`      | `384`                                         | How many dimensions the model's vectors have, from the model's page. With a wrong number, search falls back to keywords. Changing it embeds the whole vault again                                                                                                                                                                                                                                                                       |
| `EMBEDDING_QUERY_PREFIX`    | none                                          | The words the model expects before a search, such as `query:`. The server adds the space after them                                                                                                                                                                                                                                                                                                                                     |
| `EMBEDDING_PASSAGE_PREFIX`  | none                                          | The words the model expects before the text of a note, such as `passage:`. The server adds the space after them. Changing it embeds the whole vault again                                                                                                                                                                                                                                                                               |
| `RERANK_MODE`               | `blended`                                     | `blended` reranks results with the cross-encoder, adding about 0.2 to 2 seconds per search on a two-core server; `none` skips reranking, for lower latency or for a vault in another language, because the default reranker is trained on English. Only takes effect when `EMBEDDING_ENABLED` is true                                                                                                                                   |
| `RERANKER_MODEL`            | `Xenova/ms-marco-MiniLM-L-6-v2`               | The cross-encoder that reranks results, as a Hugging Face id (`owner/name`, or `owner/name@commit` for one version). The default is trained on English (see [Rerank in another language](#rerank-in-another-language)). Only takes effect when `RERANK_MODE` is `blended`                                                                                                                                                               |
| `RERANKER_DTYPE`            | `q8`                                          | The precision of the reranker's weights, which picks the file in the model's `onnx/` folder: `q8` is `model_quantized.onnx`, `fp32` is `model.onnx`, and the others are `model_<value>.onnx`. Use `fp32` when the model has no `model_quantized.onnx`. **Valid values:** `fp32`, `fp16`, `q8`, `int8`, `uint8`, `q4`, `bnb4`, `q4f16`. An invalid value stops the server at startup                                                     |
| `MEMORY_ENABLED`            | `true`                                        | Set `false` to hide the memory tools and skip creating the memory folder. `MEMORY_DIR` still supplies the defaults for `PROTECTED_PATHS` and `ORPHAN_EXCLUDE_FOLDERS`                                                                                                                                                                                                                                                                   |
| `MEMORY_DIR`                | `About Me`                                    | Vault folder for structured memory files. A memory folder missing at startup is created with starter templates, so rename the existing folder in Obsidian before you change this                                                                                                                                                                                                                                                        |
| `FILE_TOOLS_ENABLED`        | `true`                                        | Set `false` to hide the file tools and leave file content out of search; `DISABLED_TOOLS=vault_write_file,vault_delete_file,vault_move_file` hides only writing, deleting and moving                                                                                                                                                                                                                                                    |
| `UPLOAD_LINKS_ENABLED`      | `false`                                       | Set `true` to add `vault_get_upload_link` and `/upload`, one-time links that save a file without sending it through the conversation (see [Upload links](#upload-links)). Needs the file tools and `vault_write_file`; `READONLY_MODE` hides it                                                                                                                                                                                         |
| `READONLY_MODE`             | `false`                                       | Set `true` to hide every tool that changes the vault and skip memory folder auto-creation — read and search only                                                                                                                                                                                                                                                                                                                        |
| `CREATE_ONLY_MODE`          | `false`                                       | Set `true` to let the agent read and create notes and files, but never change, replace, move or delete one that exists (see [Create-only mode](#create-only-mode)). `READONLY_MODE` wins when both are on                                                                                                                                                                                                                               |
| `DISABLED_TOOLS`            | none hidden                                   | Hide individual tools by name, comma-separated; names match the [README tools table](https://github.com/aliasunder/vault-cortex#tools). It cannot re-enable a tool another setting hides, and an unknown name stops the server at startup                                                                                                                                                                                               |
| `PROTECTED_PATHS`           | `MEMORY_DIR`, daily notes folder              | Comma-separated folders whose notes and files can't be deleted or moved, and that no note or file can be moved into; their notes stay editable. The daily notes folder is read from `DAILY_NOTES_FOLDER` or `daily-notes.json` (see [Daily notes](#daily-notes) for root and empty settings). A value you set replaces both default folders, so list them too to keep them protected                                                    |
| `ORPHAN_EXCLUDE_FOLDERS`    | daily notes folder, `Templates`, `MEMORY_DIR` | Comma-separated folders whose notes orphan results (`vault_find_orphans`) leave out by default; a call can pass its own list. A list you set replaces all defaults; `ORPHAN_EXCLUDE_FOLDERS=,` excludes nothing, and an empty value uses the defaults                                                                                                                                                                                   |
| `DAILY_NOTES_FOLDER`        | from `daily-notes.json`                       | Sets the daily notes folder (see [Daily notes](#daily-notes)); `Daily Notes` when `daily-notes.json` is missing or unreadable                                                                                                                                                                                                                                                                                                           |
| `DAILY_NOTES_FORMAT`        | from `daily-notes.json`                       | Sets the daily note filename format, with the same tokens as Obsidian's date format setting (see [Daily notes](#daily-notes)); `YYYY-MM-DD` when `daily-notes.json` is missing or unreadable                                                                                                                                                                                                                                            |
| `TRASH_RETENTION_DAYS`      | `30`                                          | Days a note or file deleted under Obsidian's default "Move to system trash" setting stays in `.trash` before the server cleans it up; `none` keeps it forever. Only notes and files the server moved there are cleaned up (see [Deleting notes and files](#deleting-notes-and-files))                                                                                                                                                   |
| `WINDOWS_MODE`              | `false`                                       | On Windows, set `true`: the file watcher switches to polling, and creating or moving a file stops using hard links, so a vault on a `C:` drive works through Docker Desktop (see [Windows](#windows-docker-desktop))                                                                                                                                                                                                                    |
| `MAX_FILE_BYTES`            | `52428800` (50 MiB)                           | Largest file `vault_read_file` reads, in bytes; a larger file is refused, and a larger PDF is found in search by its name only. An upload link takes an image or PDF up to this, or up to `PROXY_MAX_BODY_BYTES` when that is set and lower, and a text file up to the lower of this and 5 MiB                                                                                                                                          |
| `MAX_IMAGE_OUTPUT_BYTES`    | `49152` (48 KiB)                              | Byte budget for images `vault_read_file` returns, before base64 encoding; larger images are downscaled and recompressed to fit. Raise it for clients that accept larger responses                                                                                                                                                                                                                                                       |
| `MAX_PDF_RENDER_PAGES`      | `5`                                           | At most this many PDF pages are rendered as images when `raw: true` is set on `vault_read_file`; `MAX_IMAGE_OUTPUT_BYTES` is divided across them, so fewer pages means higher quality each                                                                                                                                                                                                                                              |
| `SERVICE_DOCUMENTATION_URL` | the GitHub repo URL                           | URL returned in OAuth discovery metadata                                                                                                                                                                                                                                                                                                                                                                                                |
| `TRUST_PROXY_HOPS`          | `0`                                           | Set `1` when exactly one proxy that adds the request's address to `X-Forwarded-For` (Caddy, Cloudflare Tunnel; nginx with `$proxy_add_x_forwarded_for`) fronts the server and nothing else can reach its port, so OAuth rate limiting and logs use the visitor's IP from `X-Forwarded-For` rather than the proxy's. With `0`, `X-Forwarded-For` is ignored                                                                              |
| `TRUST_FORWARDED_HOPS`      | `0`                                           | How many trailing `for=` entries in the [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header belong to proxies you control. `0` ignores the header; `1` when the proxy in front writes it (e.g. AWS API Gateway) and is the only way to reach the server; for a CDN in front of AWS API Gateway, see [`.env.example`](./.env.example)                                                                                  |
| `PROXY_MAX_BODY_BYTES`      | none                                          | Largest request body the proxy or tunnel in front of the server passes on, in bytes. Set it when that limit is below `MAX_FILE_BYTES` and can't be raised: upload links then take an image or PDF up to this size (see [Upload links](#upload-links)); a text file's link keeps its 5 MiB limit. `0` or a value that isn't a whole number stops the server at startup                                                                   |
| `LOG_LEVEL`                 | `info`                                        | Logging verbosity: `debug`, `info`, `warn`, `error`                                                                                                                                                                                                                                                                                                                                                                                     |
| `LOG_DIR`                   | `none`                                        | Directory inside the container for log files that survive container re-creation; use a path under `/data`, where the search index volume is mounted (e.g. `/data/logs`). The container's own log (what `docker logs` shows) is always written, but Docker discards it when the container is re-created                                                                                                                                  |
| `LOG_RETENTION_DAYS`        | `90`                                          | Days to keep log files once `LOG_DIR` is a path; cleanup runs at startup and each day. Digits only; `0` keeps today, and invalid values warn and use `90`                                                                                                                                                                                                                                                                               |
| `LOG_MAX_DAILY_MB`          | `25`                                          | Maximum MB per daily log file: whole numbers of at least 1, or `none` for no cap. At the cap, file logging pauses until midnight in `TZ`; the container log continues                                                                                                                                                                                                                                                                   |

## Search in another language

Semantic search uses an embedding model trained on English. For a vault in
another language, you can set one trained on that language or on many:

1. Pick a model from Hugging Face's
   [Transformers.js list](https://huggingface.co/models?library=transformers.js&pipeline_tag=feature-extraction),
   which you can filter by language. It needs an `onnx/model_quantized.onnx`
   file, mean pooling and room for 512 tokens. A larger model needs more memory
   than the default one, which takes about 200 MB.
2. Set these in your `.env`, with the `EMBEDDING_*` values from the model's
   page, or from the original model's page when it links to one. Leave out a
   prefix the model doesn't use:

   ```bash
   EMBEDDING_MODEL=owner/name
   EMBEDDING_DIMENSIONS=384
   EMBEDDING_QUERY_PREFIX=query:
   EMBEDDING_PASSAGE_PREFIX=passage:
   RERANK_MODE=none
   ```

   If your `.env` already has a `RERANK_MODE` line, change that one. `none`
   turns off the default reranker, which is trained on English too. To use one
   that fits your language instead, see
   [Rerank in another language](#rerank-in-another-language).

   The server keeps the embedding model version it first downloads. To choose it,
   set `EMBEDDING_MODEL=owner/name@commit`, with the full commit hash from **Files
   and versions**, then **History**, on the model's page. Changing it later embeds
   the whole vault again.

3. Apply the edit as the **Changed `.env`?** note under [Restart](#restart)
   says. The server embeds the vault again in the background, and search finds
   a note by keyword only until its turn comes.
4. Check the [server logs](#verify): `embedding model loaded` names your model,
   and `embedding pass complete` follows once the notes are done. A line with
   `embedding model failed to load` or `embedding width mismatch` says what to
   fix.

In languages written without spaces between words, such as Japanese, Chinese
and Thai, keyword search finds only whole phrases and semantic search reads
only the start of a long note, whichever model you set.

## Rerank in another language

Once the [embedding model](#search-in-another-language) fits your language, a
reranker that does too moves the notes that answer a search closer to the top.
Prefer a small one: a multilingual reranker can take two to seven times as long
per search as the default, and 300 to 700 MB of memory. To use one:

1. Pick a cross-encoder from Hugging Face's
   [Transformers.js list](https://huggingface.co/models?library=transformers.js&pipeline_tag=text-ranking),
   which you can filter by language. It needs an `onnx/model_quantized.onnx` or
   `onnx/model.onnx` file, room for 512 tokens and a single output score (one
   `id2label` entry in its `config.json`).
2. Set it in your `.env`, with `RERANK_MODE` back at `blended` if you turned
   reranking off:

   ```bash
   RERANK_MODE=blended
   RERANKER_MODEL=owner/name
   ```

   If the model has no `onnx/model_quantized.onnx`, add `RERANKER_DTYPE=fp32`.

   To choose the model's version, set `RERANKER_MODEL=owner/name@commit`. Step 2
   of [Search in another language](#search-in-another-language) says where to
   find the commit. Changing the reranker or its version does not embed the
   vault again.

3. Apply the edit as the **Changed `.env`?** note under [Restart](#restart)
   says.
4. After the [server logs](#verify) show `embedding pass complete`, run a
   search, which loads the reranker. Results come without reranking until the
   logs show `reranker model loaded`. A `reranker` warning other than
   `is still loading` says what to fix.

With another reranker, `vault_memory_recall` can return more or fewer entries,
because its cutoff is fixed for the default one's scores. It scores up to 200
entries, so with a slow model it can take longer than your MCP client waits.

## Signed-in apps

To see which apps are signed in to your server, open
`<PUBLIC_URL>/oauth/sign-ins` (`http://localhost:8000/oauth/sign-ins` unless you
changed it) in a browser and enter your `MCP_AUTH_TOKEN`. The page shows who
approved each app, when it signed in and when it last renewed its sign-in (an
app in use does so about every 6 hours).

- **To sign an app out,** tick it and press **Sign out selected**. It loses
  access at once, and the others stay connected. The connectors in claude.ai,
  Claude Desktop and Claude Mobile share one sign-in, so they sign out together.
- **Lost a device?** Sign its apps out, then follow the **Lost a device?** help
  on the page. A token or secret saved on the device still lets an app in until
  you change it in your `.env` and apply the edit: see **Changed `.env`?** under
  [Restart](#restart).
- **To tell your own devices apart,** give each an entry in `MEMBER_SECRETS`,
  such as `alex-laptop`, and sign in on that device with its secret. The list
  then shows that name, and removing the entry signs out only that device. Claude's
  web, desktop and mobile connectors count as one device, because they share one
  sign-in.
  [Sharing a vault with several people](#sharing-a-vault-with-several-people)
  has the steps.
- **Not on the list:** an app that sends `MCP_AUTH_TOKEN` as a bearer token.
  Only changing the token stops it.
- **To turn the page off,** set `SIGN_INS_PAGE_ENABLED=false` in your `.env` and
  apply the edit. No CLI command lists the signed-in apps or signs one out, so
  turn the page on again if you lose a device.

## Sharing a vault with several people

Give each person their own secret for the consent page, so removing one person
signs out only them. Keep `MCP_AUTH_TOKEN` for yourself, because it can also sign
everyone out on the [Signed-in apps](#signed-in-apps) page.

A person on another computer needs an `https` address. Get one from a
[tunnel or reverse proxy](../remote/#https-access), and set `PUBLIC_URL` in your
`.env` to it. Your own OAuth clients then connect there too. The person can
connect only while this computer is on.

**Set up with the CLI?** Run these from the folder you ran `init` in:

- `npx vault-cortex@latest member add alex` makes alex's secret and shows what to
  send.
- `npx vault-cortex@latest member get-secret alex` shows it again.
- `npx vault-cortex@latest member remove alex` signs alex out.

Adding or removing a person restarts a running server; see
[`member`](../../cli/#member).

**Set up with Docker Compose or `docker run`?**

1. On the [Signed-in apps](#signed-in-apps) page, type a name under **Add a
   person or device** and press **Create secret**. With the page off, make a
   secret the way you made `MCP_AUTH_TOKEN`.
2. List everyone's entry on one line in your `.env`:
   `MEMBER_SECRETS=alex:<secret>,sam:<secret>`.
3. Apply the edit: see **Changed `.env`?** under [Restart](#restart).

To remove a person without the CLI, delete their entry from `MEMBER_SECRETS`, and
from `MEMBER_ACCESS` if you [limited them](#limit-what-a-person-or-agent-can-do),
then apply the edit the same way. With the `MEMBER_ACCESS` entry left in, the server
won't start. Signing their apps out on the [Signed-in apps](#signed-in-apps) page
isn't enough, because their secret still works.

Send each person their secret and `<PUBLIC_URL>/mcp` by copy and paste. They
connect as the remote guide's
[Connect your MCP client](../remote/#connect-your-mcp-client) says and paste
the secret on the consent page.

What the names do and don't do:

- Each person has full access to the vault, unless you
  [limit them](#limit-what-a-person-or-agent-can-do).
- Each person connects from their own AI account. Two people on one account
  share one sign-in under the name of whoever approved it last, so removing the
  other person leaves it signed in.
- With `AUTHOR_PROPERTY=author`, a note a person's agent creates records the
  name of the entry they signed in with. To get a name on your own notes too,
  give yourself an entry and sign your own clients in again with its secret.

## Limit what a person or agent can do

Everyone you [add](#sharing-a-vault-with-several-people) has full access to the
vault until you limit them, and an agent can be one of them. There are two limits:

| Access        | They can                                 | They can't                                                                                  |
| ------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| `read-only`   | Read and search                          | Create, change, move or delete anything                                                     |
| `create-only` | Read, search, and create notes and files | Change, replace, move or delete what exists, which includes adding a task or a memory entry |

To limit an agent, for example `review-bot`:

1. [Add the agent](#sharing-a-vault-with-several-people) as you add a person, so
   that `MEMBER_SECRETS` lists its name.
2. Add its name to `MEMBER_ACCESS` in your `.env`, as
   `MEMBER_ACCESS=review-bot:read-only`. Keep all entries on one line, with a comma
   between them.
3. Apply the edit: see **Changed `.env`?** under [Restart](#restart). The limit
   also holds for apps that were approved with that secret before.
4. If the agent is connected with `MCP_AUTH_TOKEN` already, sign it out on the
   [Signed-in apps](#signed-in-apps) page.
5. Connect the agent, and paste its own secret on the consent page.

**Check the limit:** the [Signed-in apps](#signed-in-apps) page lists the agent's
app under **Approved by review-bot**, below a line that gives its limit, such as
**Can only read and search (`read-only`)**.

- If the app is under **Approved with your MCP token**, it has full access. Do
  steps 4 and 5.
- If that line is missing or says **Same access as your MCP token**, the server is
  older than this setting ([Updating](#updating)), or `.env` never reached it (see
  **Changed `.env`?** under [Restart](#restart)).
- With the page off, find `config loaded` in the [server logs](#verify). Its
  `memberAccess` shows `review-bot` with its limit.

**What a limit does not cover:**

- **A client that sends `MCP_AUTH_TOKEN` as a bearer token:** it needs a second
  install ([Read-only mode](#read-only-mode)), with `READONLY_MODE` or
  `CREATE_ONLY_MODE` on.
- **Apps that share one sign-in:** Claude's web, desktop and mobile connectors on
  one account can't be limited separately. The secret or token used last sets the
  access for all of them.
- **A `create-only` agent's new notes:** they can hold instructions that an agent
  with full access follows.
- **Your files:** an agent that runs on this computer may change them directly, or
  read `MCP_AUTH_TOKEN` in your `.env`.

[Create-only mode](#create-only-mode) says what else can still change a note.

## Troubleshooting

**The server stops, or keeps restarting, after a change in `.env`.** It can't start
with a setting it can't use, such as a `MEMBER_ACCESS` entry for someone you
removed from `MEMBER_SECRETS`:

1. Find `failed to start server` near the end of the [server logs](#verify). That
   line says what is wrong, and usually names the setting.
2. Correct the setting in your `.env`. For someone you removed, delete their entry
   in `MEMBER_ACCESS` too.
3. Apply the edit: see **Changed `.env`?** under [Restart](#restart).

**"This sign-in can't continue", and the page says the server doesn't have the
app's registration.** Your MCP client saved login details the server no longer
has. Deleting the server's volumes (the **Stop and delete all volumes** commands
under [Stop](#stop)) or starting a fresh install under a new name leaves the
server without its record of connected clients, so the client's saved login no
longer matches. The same happens when a sign-in was started more than an hour
ago and never approved. Clear the client's stored authorization for this server
and reconnect so it registers fresh:

- **Claude Code:** `claude mcp remove vault-cortex`, then
  `claude mcp add --scope user --transport http vault-cortex http://localhost:8000/mcp`
  and `claude mcp login vault-cortex` (use your own name and port if you changed
  them).
- **mcp-remote without a `--header`:** delete the `.mcp-auth` folder in your
  home folder (`%USERPROFILE%\.mcp-auth` on Windows) and restart the client.
- **Other clients:** remove and re-add the server.

**"This sign-in can't continue", and the page says the server couldn't load the
app's details.** The server downloads those details from the website of your
MCP client's maker. Try again in a minute. If it keeps failing, the server
probably has no internet access. Clients already signed in stay connected. To
make new sign-ins register the client instead:

1. Set `CIMD_ENABLED=false` in `.env` and re-create the container (see
   **Changed `.env`?** under [Restart](#restart)).
2. Remove the server from the client that can't sign in and add it again, with
   the steps in the entry above.

**"Invalid token or secret" on the consent page even with the correct one.** The
consent form removes every space and line break from what you paste before
checking it, so a token or secret that wrapped across lines in a terminal still
works. A missing or extra character is the usual cause, so copy it again:

- your own sign-in: `MCP_AUTH_TOKEN` from your `.env`, or run
  `npx vault-cortex@latest get-auth-token` if you set up with the CLI;
- a person or device with its own `MEMBER_SECRETS` entry: the part after the
  colon in that entry, or run `npx vault-cortex@latest member get-secret <name>`
  if you set up with the CLI.

A token or entry you changed in `.env` by hand works only after the container is
re-created: see **Changed `.env`?** under [Restart](#restart).

**"VAULT_PATH can't be used", "bind source path does not exist", or the server
isn't running after a reboot.** One of two things stops the server:

- **Docker isn't running.** After a reboot, Docker Desktop starts on its own
  only if you set it to start when you sign in.
- **The vault folder is missing.** The vault was moved or renamed, or its drive
  isn't connected yet.

The steps below start the server only once the folder is back, so your agent
never writes notes into an empty folder where your vault should be.

On a Mac, don't use `docker start` here: it would create that empty folder.

**Set up with the CLI?**

1. From the folder you ran `init` in, run `npx vault-cortex@latest start`.
   It names what stops the server: Docker not running, or
   `VAULT_PATH can't be used` with the path and the `.env` to fix.
2. The vault moved or was renamed? Set `VAULT_PATH` to its new location in the
   `.env` the message names. On a drive that wasn't connected? Reconnect it.
3. Run `start` again; it re-creates the container with the path in `.env`.

**Set up with Docker Compose?**

1. The vault moved or was renamed? Set `VAULT_PATH` to its new location in the
   `.env` beside `docker-compose.yml`. On a drive that wasn't connected?
   Reconnect it.
2. Start Docker if it isn't running.
3. From the folder with `docker-compose.yml`, run
   `docker compose up -d --force-recreate`. Keep the flag: on a Mac, starting
   the old container would create the folder.

**Set up with `docker run` (no Compose)?**

1. The vault's drive wasn't connected? Reconnect it.
2. Start Docker if it isn't running.
3. Remove the old container with `docker rm -f vault-cortex`.
4. The vault moved or was renamed? Put its new location after `source=` in the
   `docker run` command from [Setup](#setup).
5. Run that command again.

**"container name vault-cortex already in use" from `docker compose up` or
`docker run`.** A container from another setup method, such as the CLI, holds
the name. Remove it with `docker rm -f vault-cortex` (your data stays in its
volumes), then run your command again. Setting up a second vault? Give it its
own name instead — see [Run more than one vault](#run-more-than-one-vault).

**On Podman, the server keeps exiting after a start with the CLI or
`docker run`, and the log shows `EACCES: permission denied` on `/vault`.** On
Linux, Podman without root runs
the server as a different user from yours, so it can't write to your vault.

1. Add this line to your shell profile, then open a new terminal. It applies to
   every Podman container you start from there:

   ```bash
   export PODMAN_USERNS=keep-id:uid=1000,gid=1000
   ```

2. If a start has already failed, remove what it left behind. The server never
   ran, so there is no data in it yet:

   ```bash
   docker rm -f vault-cortex
   docker volume rm vault-cortex_mcp_data
   ```

3. Start again: run `npx vault-cortex@latest start` from the folder you ran
   `init` in, or re-run the `docker run` command.

Still `permission denied` on Fedora or RHEL? SELinux keeps containers out of
your folders until you label them. Run
`chcon -Rt container_file_t /path/to/YourVault`
([Podman's manual](https://docs.podman.io/en/latest/markdown/podman-run.1.html)),
then start again.

**Another computer on your network can't connect.**

1. Check that you followed every step in
   [Other computers on your network](#other-computers-on-your-network),
   including step 3, which applies the edit.
2. On the other computer, open `http://<this computer's address>:8000/healthz`
   in a browser. `{"ok":true}` means it reaches the server, so go to item 4 below.
3. No answer? A firewall on this computer may block incoming connections.
   Allow Docker through it, then try item 2 again.
4. The page answers but the client can't connect? It must send your
   `MCP_AUTH_TOKEN` as a bearer header, as in step 4 of
   [Other computers on your network](#other-computers-on-your-network),
   because OAuth sign-in doesn't work over plain `http` to another computer.

## Building from source

If you want to modify Vault Cortex and build from source, clone the repo and
use `docker-compose.local.yml` in the repo root instead. See
[CONTRIBUTING.md](../../CONTRIBUTING.md) for the full development setup.
