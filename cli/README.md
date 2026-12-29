# vault-cortex (CLI)

Set up a [Vault Cortex](https://github.com/aliasunder/vault-cortex) MCP server
for your Obsidian vault in one command:

```bash
npx vault-cortex@latest init
```

Vault Cortex is a standalone, remote-capable MCP server that gives any AI
agent hybrid search, task management, structured memory, and read/write
access to your Obsidian vault, from your laptop or your phone. Its file tools
read the vault's images, PDFs, canvases, web pages, scripts, and data files,
and write the text formats back. They save small images and PDFs from any
client and, once you turn upload links on, large ones from an agent that can
run `curl`. See the
[full feature overview](https://github.com/aliasunder/vault-cortex#what-you-get).

The server runs as a Docker container; this CLI scaffolds the config and
manages the container so you don't have to.

<p align="center"><img src="https://raw.githubusercontent.com/aliasunder/vault-cortex/main/assets/demo-cli-init.gif" width="720" alt="npx vault-cortex@latest init — the interactive setup wizard picks a mode, finds your vault, offers the optional settings, generates the config, and starts the server"></p>

## Commands

- [`init`](#init) — interactive setup: scaffold the config, generate the auth
  token, start the server
- [`configure`](#configure) — change optional settings interactively and
  restart to apply them
- [`member`](#member) — add, remove or list the people who share your vault,
  and get the secret each of them signs in with
- [`upgrade`](#upgrade) — pull the latest image and re-create the container;
  your data stays
- [`start`](#start) — start the server with your saved settings, e.g. after
  `down`
- [`restart`](#restart) — re-create the container so your `.env` edits take
  effect; no image pull
- [`logs`](#logs) — show the server's logs, live or after the fact
- [`down`](#down) — stop and remove the container; your data stays
- [`list`](#list) — show every install on this machine, with its folder
- [`get-auth-token`](#get-auth-token) — put the token your apps ask for on
  your clipboard
- [`get-sync-token`](#get-sync-token) — generate an Obsidian Sync token
  for remote setups

Run `npx vault-cortex@latest <command> --help` for all flags.

**Tokens and secrets:** the CLI copies a secret to your clipboard and never shows
it, unless you add `--show` or say yes when it asks. Each command says whether it
copied something.

An AI agent can run these commands for you without a secret ending up in your
chat, as long as it leaves `--show` out and says no when a command asks to show
one. Run `get-sync-token` and `init --mode remote` yourself, because they ask for
your Obsidian password.

## init

```bash
npx vault-cortex@latest init
```

What it does:

1. Asks how you want to run it:
   - **Local** — Docker on this machine, your vault folder bind-mounted
   - **Remote** — a VPS with [Obsidian Sync](https://obsidian.md/sync),
     reachable from any device
2. Offers the most common optional settings: memory layer and folder, daily
   notes folder and format, file tools, upload links, read-only mode, semantic
   search, port and timezone, plus sync direction for remote. Press enter to
   keep the defaults, or pick the ones you want to change
3. Generates a `.env` file with a securely generated `MCP_AUTH_TOKEN`
4. Optionally starts the container and waits for the health check
5. Prints your connection details — the MCP URL and how to connect your client
6. Copies your auth token to the clipboard once the server is running. Where
   there is no clipboard, such as over SSH, it asks before it shows the token

**Remote setups:** init offers to sign in to your Obsidian account and
generate your [Obsidian Sync token](#get-sync-token) during the flow.

- **After you sign in,** you pick your vault from your account's list, and
  init checks an encrypted vault's password with Obsidian before saving it.
- **If you skip the sign-in,** you type the vault name and, for an encrypted
  vault, its password. Init still offers to start the server, which then shows
  a sign-in page at your `PUBLIC_URL`. Set up HTTPS first: the page sends your
  Obsidian password to the server.

**Re-running init** where a setup already exists:

- Stops when the folder holds an install of the other mode (a remote install
  for a local setup, or the reverse), and points you to [`start`](#start).
- Asks before changing anything. Declining leaves everything unchanged and
  points you to [`configure`](#configure), the command for changing settings
  in place.
- Never overwrites existing files without asking.
- Keeps the install's name, and stops if `--instance-name` gives a different
  one.
- Keeps the install's port, unless you change it with `--port` or in the
  optional settings.
- Keeps the address the install's port is published on (`BIND_ADDRESS`).

**Running a second vault** on the same machine:

1. Start Docker, so init can check which names and ports are in use. Without
   it, init writes the config files but doesn't start the server.
2. Run init again with a new `--dir`:

   ```bash
   npx vault-cortex@latest init --dir ./vault-cortex-work
   ```

3. Give the new install its own name and port when init asks. It asks when
   the machine already has a `vault-cortex` container or data volume, and
   suggests the first port no other container uses. The name is saved as
   `INSTANCE_NAME` in the install's `.env` and names its container and data.
4. Pass that `--dir` to every command for the install, such as `upgrade` or
   `logs`. Each command acts only on that install. [`list`](#list) shows
   each install's folder.
5. Add the install to your MCP client as its own connector.

Flags:

- `--mode local|remote` — skip the mode prompt
- `--vault-path <path>` — absolute path to your vault (local mode)
- `--dir <path>` — directory to write config files into (default
  `./vault-cortex`)
- `--instance-name <name>` — name for this install's container and data
  (default `vault-cortex`); two or more lowercase letters, digits, `-` and `_`,
  starting with a letter or digit. Naming an install that already exists
  reuses its data, so use it only for the same vault set up again
- `--port <port>` — host port for this install (default `8000`); a port
  another container already publishes is refused
- `--yes` — non-interactive local setup with defaults; requires `--vault-path`,
  and `--instance-name` when the name is already in use
- `--show` — show the auth token in the terminal instead of copying it
- `--no-clipboard` — leave your clipboard as it is. The token gives full access
  to the server, and a clipboard history or a clipboard shared between your
  devices can keep a copy of it

Non-interactive example:

```bash
npx vault-cortex@latest init --yes --vault-path /path/to/YourVault
```

## configure

Change optional settings on an existing setup:

```bash
npx vault-cortex@latest configure
```

Shows the same settings chooser as [`init`](#init), pre-filled with your
current values, saves your picks to `.env`, and offers to restart the
container so they take effect.

`configure` refuses a [Compose install](#compose-installs), because Compose
reads some `.env` values differently: edit `.env` by hand. It also refuses
beside a Compose file until [`start`](#start) has run there.

Settings not in the chooser live in `.env` too: edit the value there, then
run [`restart`](#restart). That's also how you clear a daily notes setting
back to your vault's own configuration — comment out or delete its line.

Use `--dir <path>` if your config isn't in `./vault-cortex`.

## member

Give each person who shares your vault their own secret for the consent page;
removing one signs out only them. Every person has full access to the vault.

```bash
npx vault-cortex@latest member add alex
npx vault-cortex@latest member get-secret alex
npx vault-cortex@latest member remove alex
npx vault-cortex@latest member list
```

`member add` and `member remove` restart a running server. `member add` then
copies the new secret to your clipboard, and `member get-secret` copies it again.

Flags:

- `--show` — show the secret in the terminal instead (`add` and `get-secret`)
- `--no-clipboard` — leave your clipboard as it is (`add`)

A person on another computer needs an `https` address. The setup guide's
"Sharing a vault with several people"
([local](https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#sharing-a-vault-with-several-people),
[remote](https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#sharing-a-vault-with-several-people))
shows how to get one and how the person signs in.

To see which apps are signed in, or to sign one out, use the server's Signed-in
apps page
([local](https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#signed-in-apps),
[remote](https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#signed-in-apps)).

On a [Compose install](#compose-installs), `member add <name> --dir .` saves
nothing: it copies the `MEMBER_SECRETS` entry for you to add to your `.env`. To
remove a person there, delete their entry by hand, as the guide shows.

Use `--dir <path>` if your config isn't in `./vault-cortex`.

## upgrade

Pull the latest image, re-create the container, and verify health:

```bash
npx vault-cortex@latest upgrade
```

Run it from the same directory where you ran `init` — it looks for your
config in `./vault-cortex/.env` (pass `--dir <path>` if you scaffolded
somewhere else).

Safe by design:

- Your vault data, search index, and `.env` settings are preserved across
  upgrades — only the server image is replaced.
- Any edits you've made to `.env` are applied on the way up (`docker restart`
  alone does not re-read env files).
- `upgrade` stops for the reasons listed under [`start`](#start), such as
  another program on the install's port. It checks them before it downloads
  anything, and your current server keeps running.

Prefer Docker Compose? The CLI uses `docker run` for simplicity, but the
[deploy guides](https://github.com/aliasunder/vault-cortex/blob/main/deploy/)
include Compose files you can use directly. If you set up with Compose, stick
with Compose for updates too (`docker compose pull && docker compose up -d`):
`upgrade` refuses a [Compose install](#compose-installs).

## start

Start the server with your saved settings and verify health:

```bash
npx vault-cortex@latest start
```

This is the command the CLI's own guidance points to whenever the server
isn't running — after [`down`](#down), or an `init` where the server wasn't
started. It's the same cycle as [`restart`](#restart) under the name you'd
look for: the install's existing container is replaced, and Docker pulls the
server image automatically on a first start.

The first `start` of an install also copies your auth token to the clipboard, so
you can connect an app next. It copies nothing if you have added a
[member](#member), if its output isn't a terminal, or with `--no-clipboard`.
Each successful `start` says whether it copied the token.

`start` stops with an error, and leaves a running server alone, when:

- Docker Compose runs the install (see [Compose installs](#compose-installs))
- the container keeps its data outside the CLI's volumes, as the remote guide's
  single-volume `docker run` does, so a new one would start without it
- a container of another app holds the install's name; the error names it
- another program or container already uses the install's port

Use `--dir <path>` if your config isn't in `./vault-cortex`.

## restart

Re-create the container from your `.env` and verify health:

```bash
npx vault-cortex@latest restart
```

Use it after editing `.env` — settings are only read when the container is
created, so a plain `docker restart` won't pick them up, but this will. Unlike
[`upgrade`](#upgrade), it never updates the server image: you get the same
version back, with your current settings applied. It stops with an error for
the same reasons as [`start`](#start), such as a `PORT` another program uses.

Use `--dir <path>` if your config isn't in `./vault-cortex`.

## logs

Show the server's logs:

```bash
npx vault-cortex@latest logs
```

Flags:

- `--follow` — keep streaming new output until you press ctrl-C
- `--since <time>` — only logs newer than this (e.g. `10m`, `2h`, or a
  timestamp)
- `--dir <path>` — directory containing `.env` (default `./vault-cortex`)

```bash
npx vault-cortex@latest logs --follow --since 10m
```

## down

Stop and remove the container:

```bash
npx vault-cortex@latest down
```

Safe by design: your vault, search index, and `.env` settings all live
outside the container, so nothing is lost. Start again any time with
[`start`](#start). If [Docker Compose](#compose-installs) or your own
`docker run` command started the server, start it again the way `down` prints.
Running `down` when nothing is running is fine — it just tells you there's
nothing to stop.

Use `--dir <path>` if your config isn't in `./vault-cortex`.

## list

Show every Vault Cortex install on this machine, from any folder:

```bash
npx vault-cortex@latest list
```

Each row gives the install's name, mode, state, host port, the tool that
manages it and its folder. Manage an install from its folder: pass the folder
as `--dir` when the `MANAGED BY` column says `cli`, and run `docker compose`
there when it says `compose`.

A `data only` row is a CLI or Compose install's data volumes left without a
container. It can also be another app's volume with a matching name, so check
it with `docker volume inspect` before you remove it.

## get-auth-token

Put the token your apps ask for (`MCP_AUTH_TOKEN`) on your clipboard, ready to
paste on the consent page:

```bash
npx vault-cortex@latest get-auth-token
```

Where there is no clipboard, such as over SSH, it asks before it shows the token,
and `--show` skips that question. A Linux desktop has one when `xclip` or `xsel` is
installed, or on Wayland `wl-copy` (from the `wl-clipboard` package).

Use `--dir <path>` if your config isn't in `./vault-cortex`.

## get-sync-token

Generate an [Obsidian Sync](https://obsidian.md/sync) token — needed for
remote setups — without leaving the CLI:

```bash
npx vault-cortex@latest get-sync-token
```

The command prompts for your Obsidian account email, password, and two-factor code
(if enabled), signs in via the Obsidian API, and copies the token to your
clipboard. Where there is no clipboard, it asks before it shows the token, and
`--show` skips that question. Use `--dir <path>` to write the token straight into
an existing `.env` instead, without showing it:

```bash
npx vault-cortex@latest get-sync-token --dir ./vault-cortex
```

During `init --mode remote`, this flow is offered automatically.

## Compose installs

When Docker Compose runs an install, the CLI leaves it to Compose:

- `start`, `restart`, `upgrade` and `configure` stop before they change
  anything, and print the `docker compose` commands to use instead.
- `logs` and `down` work on the container that the Compose files in the
  [deploy guides](https://github.com/aliasunder/vault-cortex/blob/main/deploy/)
  create. When your project gives its container another name, they stop as well,
  and print the same commands.

To have the CLI run the install instead:

1. Run `docker compose down` with the files and options you start the project
   with, but without `-v`, which deletes your data.
2. If you named the project yourself (`-p` or `COMPOSE_PROJECT_NAME`), set
   `INSTANCE_NAME` in the `.env` to that name, so the CLI finds its data.
3. Run `npx vault-cortex@latest start --dir <path>` with the folder that
   holds the `.env`. It warns about the Compose file, then starts the server.

The CLI uses the volumes the guides' Compose files create, so your search
index, your clients' sign-ins and a remote server's synced vault carry over.

## Requirements

- Node.js >= 22.12 (only for this CLI — the server itself runs in Docker)
- [Docker](https://docs.docker.com/get-docker/) or a Docker-compatible
  runtime (e.g. OrbStack, Colima, Podman) to run the server — the CLI
  manages the container through the `docker` command (on Linux, see
  [Docker Engine](https://docs.docker.com/engine/install/))
- An install folder (`--dir`, `./vault-cortex` by default) that you own
  and that other users on the machine can't change: its `.env` holds your
  server's token. On macOS and Linux, every command refuses a folder
  another user owns, every user can change, or (on macOS) shares with
  others through its access list, and `init` creates the folder
  owner-only.

## Docs

- [Local quickstart](https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md)
- [Remote quickstart (VPS + Obsidian Sync)](https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md)
- [One-click deploy on Render or Railway](https://github.com/aliasunder/vault-cortex#remote-access-from-anywhere)
- [Full project README](https://github.com/aliasunder/vault-cortex)
